// Retrieval seams for the weave/opus phases: semantic chunks from the
// workspace vector store, and concept context from the Neo4j graph.
// The graph context is best-effort. The SEARCH is not (T-080): when it fails, or answers
// the same thing to every question, the run stops. The C5 private book was written blind
// from 39 sources because a failed search used to look like "no evidence".
import { config } from "./config.mjs";

async function bennyGet(path) {
  const res = await fetch(`${config.BENNY_API_BASE}${path}`, {
    headers: { "X-Benny-API-Key": config.BENNY_API_KEY },
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return res.json();
}

export class SearchUnavailable extends Error {
  constructor(why) {
    super(`search is not working: ${why}`);
    this.name = "SearchUnavailable";
    this.code = "SEARCH_UNAVAILABLE";
  }
}

// One dropped call must not end a run (T-073), so a search is tried three times. A 4xx is an
// answer (wrong key, wrong route), so it is not retried.
let retryWaits = [2000, 8000];
/** Tests only. */
export const setRetryWaits = (w) => (retryWaits = w);

export async function ragQuery(query, topK = 5) {
  let why = "";
  for (let attempt = 0; attempt <= retryWaits.length; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, retryWaits[attempt - 1]));
    let res;
    try {
      res = await fetch(`${config.BENNY_API_BASE}/api/rag/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Benny-API-Key": config.BENNY_API_KEY },
        body: JSON.stringify({ workspace: config.WORKSPACE, query, top_k: topK }),
        signal: AbortSignal.timeout(120000)
      });
      if (res.ok) {
        const data = await res.json();
        const all = Array.isArray(data) ? data : data.results || data.documents || [];
        const rows = all
          .map((r) => ({
            text: r.text || r.content || "",
            source: r.source || r.metadata?.source || ""
          }))
          .filter((r) => r.text);
        noteAnswer(query, rows, topK);
        return rows;
      }
      why = `the server answered ${res.status}${await detailOf(res)}`;
    } catch (e) {
      if (e instanceof SearchUnavailable) throw e;
      why = String(e.message || e);
    }
    if (res && res.status >= 400 && res.status < 500) break;
  }
  throw new SearchUnavailable(why);
}

async function detailOf(res) {
  try {
    const d = (await res.json()).detail;
    return typeof d === "string" ? ` (${d.slice(0, 200)})` : "";
  } catch {
    return "";
  }
}

// The blank-search signature: different questions, exactly the same leading results in the same
// order. A server from before T-080 still answers 200 like that when its embedder is down.
const SAME_ANSWER_LIMIT = 3;
const LEAD = 5;
let last = { sig: null, queries: new Set() };
export const resetSearchMemory = () => (last = { sig: null, queries: new Set() });

function noteAnswer(query, rows, topK) {
  // A tiny library can honestly return everything it has every time, so only a full answer counts.
  if (rows.length < LEAD || rows.length < topK) return;
  const sig = JSON.stringify(rows.slice(0, LEAD).map((r) => [r.source, r.text.slice(0, 200)]));
  if (sig !== last.sig) last = { sig, queries: new Set() };
  last.queries.add(query);
  if (last.queries.size >= SAME_ANSWER_LIMIT)
    throw new SearchUnavailable(
      `${last.queries.size} different questions got exactly the same answer (is the embedding model loaded?)`
    );
}

/** Before any writing: three unrelated questions must be answered, and not all the same way. */
export async function assertSearchWorks() {
  resetSearchMemory();
  for (const q of [
    "a failing test and how it was fixed",
    "backup drive folders and photos",
    "design of the user interface"
  ])
    if (!(await ragQuery(q, 10)).length)
      throw new SearchUnavailable(`the search index of '${config.WORKSPACE}' is empty`);
  resetSearchMemory();
}

// Top concepts in the workspace graph — the weave phase samples these to keep
// discovery anchored to what the graph actually contains.
export async function graphCatalog(limit = 30) {
  // NOT /api/graph/catalog: that endpoint lists graph VIEWS ("Neural Nexus
  // (Merged Global view)"), not concepts — weave fed the question generator
  // that single string as its whole corpus grounding, and the model invented
  // "Project A / Technology X" placeholder questions (2026-07-14). The lean
  // knowledge endpoint has the real Concept nodes; merged hubs first — they
  // are the cross-session ideas discovery questions should probe.
  try {
    const data = await bennyGet(
      `/api/graph/knowledge?workspace=${encodeURIComponent(config.WORKSPACE)}&mode=connected`
    );
    return (data.nodes || [])
      .filter((n) => n.node_type === "Concept" && n.name)
      .sort(
        (a, b) =>
          (b.merge_count || 1) - (a.merge_count || 1) || (b.centrality || 0) - (a.centrality || 0)
      )
      .map((n) => n.name)
      .slice(0, limit);
  } catch {
    return [];
  }
}

export async function graphNeighbors(concept, limit = 10) {
  try {
    const data = await bennyGet(
      `/api/graph/neighbors/${encodeURIComponent(concept)}?workspace=${encodeURIComponent(config.WORKSPACE)}`
    );
    const rows = Array.isArray(data) ? data : data.neighbors || data.nodes || [];
    return rows
      .map((n) => (typeof n === "string" ? n : n.name || n.concept || ""))
      .filter(Boolean)
      .slice(0, limit);
  } catch {
    return [];
  }
}

// Compose a compact evidence block for a generation call: chunks first (the
// substance), then graph context (the cross-references), clipped to budget.
export async function evidenceFor(query, opts = {}) {
  return (await evidenceForWithSources(query, opts)).text;
}

// Provenance-aware variant (Benny Record): returns WHICH sources fed the pack —
// the previously-discarded edge that makes output lineage traceable.
export async function evidenceForWithSources(
  query,
  { topK = 5, budget = 4500, seen = null, novelty = 0, scope = null, tag = null } = {}
) {
  // scope(chunks) → { chunks } narrows the pull (the V3 book keeps a section to its own era);
  // tag(chunk) → string labels each piece (its machine). Both optional; absent = V2 behaviour.
  // COVERAGE BIAS. Pure relevance ranking keeps returning the same popular
  // sessions: the first book cited 59 of 261 cards (22.6%) even though every
  // section retrieved its own evidence. When `seen` (a Set of already-cited
  // source keys) is supplied, over-fetch and re-rank so unseen sources win ties,
  // which spreads the book across the corpus instead of deepening the same well.
  const want = (seen && novelty > 0) || scope ? Math.min(topK * 4, 40) : topK;
  let chunks = await ragQuery(query, want);
  if (scope) chunks = scope(chunks).chunks;
  if (!(seen && novelty > 0)) chunks = chunks.slice(0, topK);
  if (seen && novelty > 0) {
    const key = (c) => String(c.source || "").slice(0, 40);
    chunks = chunks
      .map((c, i) => ({ c, i, fresh: seen.has(key(c)) ? 0 : 1 }))
      // rank = relevance order, minus a bonus for never-yet-cited sources
      .sort((a, b) => b.fresh * novelty - a.fresh * novelty || a.i - b.i)
      .slice(0, topK)
      .map((x) => x.c);
  }
  const sources = [];
  let out = "";
  for (const c of chunks) {
    const piece = `\n[${c.source}]${tag ? ` ${tag(c)}` : ""}\n${c.text.slice(0, 900)}\n`;
    if (out.length + piece.length > budget) break;
    out += piece;
    sources.push({ kind: "chunk", source: c.source });
  }
  const firstWords = query.split(/\s+/).slice(0, 3).join(" ");
  const neighbors = await graphNeighbors(firstWords, 8);
  if (neighbors.length && out.length < budget - 200) {
    out += `\n[graph: related concepts] ${neighbors.join(", ")}\n`;
    for (const n of neighbors) sources.push({ kind: "graph", source: n });
  }
  return {
    text: out || "(no retrieved evidence — write only from the chapter brief, conservatively)",
    sources
  };
}
