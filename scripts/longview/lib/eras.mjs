// The AI Vampire V3 (EP-Y Y5 book challenger): the book's PARTS are the estate's five eras.
//
// C0's V2 book planned its own parts with one LLM call and got 4 parts, 0 machine mentions,
// no dual brain, no home setup — although 218 cards mention optimus. V3 takes the parts from
// the owner-curated estate ontology (home_code/manifests/estate-ontology.json `heritage_eras`),
// forces the two chapters C0 missed into the last era, and scopes each section's evidence to
// its era's dates, tagging every retrieved card with its machine. Pure helpers + one guarded
// read; opus.mjs wires them in only when the book runs as the challenger.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

export const BOOK_ERA_METHOD = "ai_vampire_v3";

/** Windows: is this OneDrive file online-only? (attrib flag O). Never read it if so. */
export function isOnlineOnly(p, spawn = spawnSync) {
  if (process.platform !== "win32") return false;
  const r = spawn("attrib", [p], { encoding: "utf8" });
  const line = String(r.stdout || "");
  const flags = line.slice(0, Math.max(0, line.toLowerCase().indexOf(path.parse(p).root.toLowerCase())));
  return /O/.test(flags);
}

export function findOntology(env = process.env, exists = fs.existsSync) {
  const cands = [
    env.HOME_CODE_DIR && path.join(env.HOME_CODE_DIR, "manifests", "estate-ontology.json"),
    path.join(os.homedir(), "OneDrive", "binary16", "home_code", "manifests", "estate-ontology.json")
  ].filter(Boolean);
  return cands.find((p) => exists(p)) || null;
}

/** The five eras, or [] with a reason. Never hydrates an online-only file. */
export function loadEras({ file = findOntology(), onlineOnly = isOnlineOnly, read = (p) => fs.readFileSync(p, "utf8") } = {}) {
  if (!file) return { eras: [], why: "estate-ontology.json not found (set HOME_CODE_DIR)" };
  if (onlineOnly(file)) return { eras: [], why: "estate-ontology.json is online-only (not hydrated)" };
  try {
    const eras = (JSON.parse(read(file)).heritage_eras || []).filter((e) => e && e.era_id && e.date_span);
    return { eras, why: eras.length ? null : "ontology has no heritage_eras" };
  } catch (e) {
    return { eras: [], why: `ontology unreadable (${e.message})` };
  }
}

export function eraSpan(e, today = new Date()) {
  const [a, b] = String(e.date_span).split("..");
  const start = Date.parse(`${a.trim()}T00:00:00Z`);
  const end = !b || /present/i.test(b) ? today.getTime() : Date.parse(`${b.trim()}T23:59:59Z`);
  return { start, end };
}

export function eraOf(ts, eras, today = new Date()) {
  if (!ts) return null;
  for (const e of eras) {
    const { start, end } = eraSpan(e, today);
    if (ts >= start && ts <= end) return e.era_id;
  }
  return null;
}

/** sid8 → { era, host } from the inventory; quarantined sessions are absent (never retrievable). */
export function sessionIndex(inventory, eras, quarantined = new Set(), today = new Date()) {
  const m = new Map();
  for (const it of inventory || []) {
    if (!it?.id || quarantined.has(it.id)) continue;
    m.set(String(it.id).slice(0, 8), { era: eraOf(it.timestamp, eras, today), host: String(it.host || "unknown").toLowerCase() });
  }
  return m;
}

export const sidOfSource = (source) => (/longview_card_([0-9a-f]{8})/i.exec(String(source || "")) || [])[1] || null;

/** Counts only: era → host → n. */
export function eraCounts(index) {
  const out = {};
  for (const { era, host } of index.values()) {
    const k = era || "between";
    out[k] = out[k] || {};
    out[k][host] = (out[k][host] || 0) + 1;
  }
  return out;
}

export const FORCED_LAST_ERA_CHAPTERS = [
  {
    title: "Two Machines, One Estate",
    brief:
      "How the work split across the machines — the t480 hub (eGPU, local models, backups) and the optimus desktop — and how every session reaches the hub: close-out receipts, the satellite merge, provenance. Name both machines and what each did.",
    query: "t480 optimus hub satellite close-out provenance backup machine eGPU",
    forced: "machines"
  },
  {
    title: "The Dual Brain and the Home Repository",
    brief:
      "Claude on the t480 and Antigravity on optimus building and verifying each other's work through home_code: the ticket board where the author never verifies, the owner gates, the shared sync files, and what broke and was fixed along the way.",
    query: "dual brain home_code antigravity claude ticket verifier author optimus t480 sync",
    forced: "dual_brain"
  }
];

/** Deterministic outline: one part per era (always all five), forced chapters on the last. */
export function eraOutline(eras, counts) {
  if (!eras.length) throw new Error("no eras: the V3 book needs home_code/manifests/estate-ontology.json");
  return {
    title: "The AI Vampire",
    subtitle: `${eras.length} eras of building an estate with a stochastic partner`,
    metaphor:
      "The AI vampire: a brilliant collaborator that drains attention, trust and time unless it is bound by contracts, gates and memory.",
    arc: eras.map((e) => `${e.era_id} ${e.title}`).join(" → "),
    method: BOOK_ERA_METHOD,
    parts: eras.map((e, i) => {
      const c = counts[e.era_id] || {};
      const machines = Object.entries(c)
        .filter(([h]) => h !== "unknown")
        .map(([h, n]) => `${h} ${n}`)
        .join(", ");
      return {
        n: i + 1,
        title: `${e.era_id.replace("ERA-", "Era ")}: ${e.title}`,
        theme: `${e.date_span} · built: ${(e.signature_organs || []).slice(0, 6).join(", ")} · sessions: ${machines || "none in the corpus — memory lives in " + (e.memory_substrates || []).slice(0, 2).join("; ")}`,
        era: e.era_id,
        date_span: e.date_span,
        ...(i === eras.length - 1 ? { forced_chapters: FORCED_LAST_ERA_CHAPTERS } : {})
      };
    })
  };
}

/**
 * Keep retrieved chunks from the section's era (when that era has enough cards to stand on),
 * tag each with machine + era. Falls back to all chunks, labelled, so a thin era is honest
 * rather than empty.
 */
export function scopeChunks(chunks, era, index, { minInEra = 2 } = {}) {
  const tagged = chunks.map((c) => {
    const info = index.get(sidOfSource(c.source)) || null;
    return { ...c, era: info?.era || null, host: info?.host || "unknown" };
  });
  const inEra = tagged.filter((c) => c.era === era);
  const scoped = era && inEra.length >= minInEra;
  return { chunks: scoped ? inEra : tagged, scoped, inEra: inEra.length };
}

export const chunkTag = (c) => `[machine: ${c.host}${c.era ? ` · ${c.era}` : ""}]`;

// ---------------------------------------------------------------------------------------------
// T-056 (2026-12-24, owner: "the SAD should be v8.1 I wanted with the AI vampire with all the
// genesis and lineage of the eras"): book challenger V3.2 = V3 + ONE change class, "genesis +
// era record". It reads the estate record the V8.1 SAD harvests (<ws>/longview/lineage/
// estate-record.json: git genesis, the repo line, commits/sessions/other chats/audit/lineage per
// era — counts and dates only), opens with a prologue part on what came before the first
// session, and puts each era's record under its part heading. The era prose itself is V3's: the
// challenger seeds from the champion's sections, so the comparison isolates this one change.
export const BOOK_GENESIS_METHOD = "ai_vampire_v3_2";
// T-058: V3.3 = V3.2 + era recaps + interludes (media.mjs owns that change).
export const ERA_BOOK_METHODS = new Set([BOOK_ERA_METHOD, BOOK_GENESIS_METHOD, "ai_vampire_v3_3"]);
export const GENESIS_BOOK_METHODS = new Set([BOOK_GENESIS_METHOD, "ai_vampire_v3_3"]);

/** The estate record written by the V8 SAD harvest, or null with a reason. */
export function loadEstateRecord(file, read = (p) => fs.readFileSync(p, "utf8")) {
  try {
    const r = JSON.parse(read(file));
    if (r?.schema !== "longview.estate-record/1") return { rec: null, why: `unexpected schema ${r?.schema}` };
    return { rec: r, why: null };
  } catch (e) {
    return { rec: null, why: `estate record unreadable (${e.code || e.message}) — run the V8.1 SAD first` };
  }
}

const n0 = (x) => Number(x || 0);
const cell = (s) => String(s ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();

/** Facts of the genesis, one per line (for the writer and the prologue header). */
export function genesisFacts(rec) {
  const g = rec?.genesis || {};
  const ge = g.genesis || {};
  const fc = ge.first_commit;
  const fs1 = ge.first_session;
  const oc = g.other_chats || {};
  const ec = oc.earliest_chat;
  const out = [];
  if (fc) out.push(`First commit in the estate's own code: ${fc.date} (repository ${fc.repo}).`);
  if (n0((g.commits_by_era || {})["BEFORE-ERA-1"])) out.push(`${g.commits_by_era["BEFORE-ERA-1"]} commits were made before Era 1 began.`);
  if (ec) out.push(`Earliest AI chat found anywhere: ${ec.date} ${ec.time_utc || ""}Z in ${ec.tool} on ${ec.machine}${ec.note ? ` (${ec.note})` : ""}.`);
  if (fs1) out.push(`First session in the memo-ray store: ${fs1.date} ${fs1.time_utc || ""}Z, ${fs1.agent || "agent"} on ${fs1.machine || "unknown machine"}.`);
  if (ge.genesis_event) out.push(`The genesis event is the first ${ge.genesis_event} (the earlier of first commit and first session).`);
  if (n0(oc.total)) out.push(`${oc.total} AI chats live in tools memo-ray cannot read yet (${n0(oc.before)} before Era 1, ${n0(oc.between)} between eras) — counted, not read.`);
  const spine = g.spine || [];
  if (spine.length) out.push(`The line from genesis to now runs through ${spine.length} repositories, oldest first: ${spine.map((s) => s.key).join(" → ")}.`);
  return out;
}

/** Markdown: the repo line, genesis to now (names, dates, counts — no paths). */
export function lineageTable(rec) {
  const spine = rec?.genesis?.spine || [];
  if (!spine.length) return "";
  const rows = ["| Repository | First commit | Last commit | Commits | Grew from (shared files) |", "|---|---|---|---|---|"];
  for (const s of spine)
    rows.push(`| ${cell(s.key)} | ${cell(s.first)} | ${cell(s.last)} | ${n0(s.commits)} | ${s.parent ? `${cell(s.parent)} (${n0(s.parent_shared_files)})` : "— (next by date)"} |`);
  return rows.join("\n");
}

/** Markdown block printed under the prologue heading. */
export function genesisBlock(rec) {
  const facts = genesisFacts(rec);
  if (!facts.length) return "";
  const ce = rec?.genesis?.commits_by_era || {};
  const order = ["BEFORE-ERA-1", ...(rec?.eras || []).map((e) => e.era_id)];
  const commits = order.filter((k) => k in ce).map((k) => `${k} ${ce[k]}`).join(" · ");
  return [
    "**Genesis record** — from git history and the chat-source manifest (counts and dates only)\n",
    ...facts.map((f) => `- ${f}`),
    commits ? `\n**Commits by era:** ${commits}\n` : "",
    lineageTable(rec)
  ].filter(Boolean).join("\n");
}

/** Markdown block printed under an era part heading: every evidence class, counted, gaps named. */
export function eraRecordBlock(eraId, rec) {
  const r = rec?.records?.[eraId];
  if (!r) return "";
  const tools = Object.entries(r.other_chats_by_tool || {}).map(([k, v]) => `${k} ${v}`).join(", ");
  return [
    `**Era record** — every evidence class, counted (gaps are named, never hidden)\n`,
    `| Sessions | Other AI chats | Cards | Commits | Audit executions | Ledger events | Lineage runs |`,
    `|---|---|---|---|---|---|---|`,
    `| ${n0(r.sessions)} | ${n0(r.other_chats)} | ${n0(r.cards)} | ${n0(r.code_commits)} | ${n0(r.audit_executions)} | ${n0(r.audit_ledger_events)} | ${n0(r.lineage_runs)} |`,
    tools ? `\nOther AI chats by tool: ${tools}.` : "",
    (r.gaps || []).length ? `\nGaps: ${(r.gaps || []).join("; ")}.` : ""
  ].filter(Boolean).join("\n");
}

/** Writer evidence for an era section in V3.2 (facts only; the citations still come from cards). */
export function eraRecordFacts(eraId, rec) {
  const r = rec?.records?.[eraId];
  if (!r) return "";
  return `## Era record (${eraId}, counts only — weave in where it serves the story; do not cite these as sessions)\n` +
    `sessions ${n0(r.sessions)}, other AI chats ${n0(r.other_chats)}, cards ${n0(r.cards)}, commits ${n0(r.code_commits)}, ` +
    `audit executions ${n0(r.audit_executions)}, ledger events ${n0(r.audit_ledger_events)}, lineage runs ${n0(r.lineage_runs)}` +
    ((r.gaps || []).length ? `; gaps: ${r.gaps.join("; ")}` : "");
}

export const PROLOGUE_TITLE = "Prologue: Origins and Lineage";

/** The prologue part: fixed chapter + sections (deterministic — never planned by the model). */
export function genesisPart(rec) {
  const facts = genesisFacts(rec);
  const first = rec?.genesis?.genesis?.first_commit?.date || "?";
  const e1 = (rec?.eras || [])[0];
  const until = e1 ? String(e1.date_span).split("..")[0] : "Era 1";
  const sec = (i, title, brief, query) => ({ id: `p0c0s${i}`, title, brief, query, genesis: true });
  return {
    n: 0,
    title: PROLOGUE_TITLE,
    theme: `${first}..${until} · what came before the first session, and the line that runs from it to now`,
    genesis: true,
    chapters: [
      {
        n: 0,
        title: "Before the First Session",
        forced: "genesis",
        brief: "Where the estate began: the code that came before any recorded AI session, the first conversations, and how one line of repositories runs from that genesis to the estate of today.",
        sections: [
          sec(1, "The Code That Came First", "The first commits and the repositories that predate Era 1 — what was being built, by hand, before an AI partner was in the room. Use the genesis record; cite the earliest sessions that look back on that work.", "first repository origins earliest code benny opencode genesis history"),
          sec(2, "The First Conversations", "The earliest AI chats — the tools and the machine they ran on — and the first session the memory store holds. Name what was still outside memory (counted, not read).", "first session opencode open webui optimus earliest chat local model"),
          sec(3, "One Line, Genesis to Now", "Walk the line of repositories from the first commit to the estate of today, era by era: which repository grew from which, and what the commit counts say about where the work went.", "lineage repository grew from prime-silo benny home_code estate history")
        ]
      }
    ],
    facts
  };
}

/** Outline with the prologue in front (idempotent). Era parts are left exactly as they were. */
export function withGenesis(outline, rec) {
  const parts = (outline.parts || []).filter((p) => !p.genesis);
  return {
    ...outline,
    subtitle: `Genesis and ${parts.length} eras of building an estate with a stochastic partner`,
    method: BOOK_GENESIS_METHOD,
    arc: `Prologue → ${parts.map((p) => p.era || p.title).join(" → ")}`,
    parts: [genesisPart(rec), ...parts]
  };
}
