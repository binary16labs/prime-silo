#!/usr/bin/env node
/**
 * LONGVIEW — long-horizon session synthesis on the local model (ADR-005).
 *
 *   node scripts/longview/longview.mjs run [manifest.json] [--phase X] [--delta]
 *     — manifest mode (default: runtime/manifests/templates/longview_synthesis.json);
 *       also reachable as `benny longview run`. Individual phases:
 *   node scripts/longview/longview.mjs inventory [--no-sync] [--agents a,b]
 *   node scripts/longview/longview.mjs extract   [--limit N] [--force]
 *   node scripts/longview/longview.mjs map       [--limit N] [--force]
 *   node scripts/longview/longview.mjs model     [--no-graph]
 *   node scripts/longview/longview.mjs privacy   [--gate|--enforce|--report] (content-level CV/PII gate; before model/graph)
 *   node scripts/longview/longview.mjs reduce    [--skip-book] [--only report,prd,...]
 *   node scripts/longview/longview.mjs sad       (canonical TOGAF EPIC v7 SAD → runtime/scripts/togaf_epic_v7.py; needs LM host + Neo4j)
 *   node scripts/longview/longview.mjs all       [--limit N] [--no-graph] [--skip-book]
 *   node scripts/longview/longview.mjs delta     [--refresh] [--no-graph]
 *   node scripts/longview/longview.mjs status | report
 *
 * Backlog mode: `all` — resume-safe at card granularity; kill and rerun freely.
 * Delta mode:   `delta` — only sessions new/changed since their card.
 * Heartbeat:    <workspace>/longview/status.json; honest numbers: ledger.jsonl.
 */
import { spawn, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { runOpus } from "./lib/opus.mjs";
import { evidenceFor, graphCatalog, graphNeighbors } from "./lib/retrieve.mjs";
import { mdToHtml, htmlToPdf } from "./lib/book_pdf.mjs";
import {
  config,
  ensureWorkspace,
  workspaceDir,
  stateDir,
  projectRoot,
  envValue,
  subprocessEnv
} from "./lib/config.mjs";
import { taskStalled, reconcileIngested, isStallVerdict } from "./lib/ingest_state.mjs";
import { syncStore, listSessions, readTimeline } from "./lib/store.mjs";
import { planEpisodes, episodeId, episodeSig, inEpisode } from "./lib/episodes.mjs";
import {
  dedupeSessions,
  hostOf,
  loadProvenance,
  promptVersion,
  sessionStart
} from "./lib/provenance.mjs";
import os from "os";
import { buildEvidencePack } from "./lib/evidence.mjs";
import { walkSessionWindows } from "./lib/walk.mjs";
import { chat, lastBalancedJson, repairTruncatedJson } from "./lib/llm.mjs";
import { validateCard } from "./lib/gate.mjs";
import { buildCardTriples } from "./lib/card_triples.mjs";
import { Progress } from "./lib/eta.mjs";
import { runtimePython, runtimeEnv } from "./lib/runtime_py.mjs";
import {
  CODE_PHASE_SKIP_TASKS,
  codeEnrichArgs,
  codePhaseBackstopMs,
  hitBackstop,
  innerTaskCapS
} from "./lib/code_phase.mjs";
import { desiredCodeSrc, ensureJunction } from "./lib/code_src.mjs";
import { cardModelCounts, modelMixVerdict, modelMixMessage } from "./lib/model_lineage.mjs";
import { repairMarkdown, fallbackDiagrams } from "./lib/md_fences.mjs";
import { appendLedger, readLedger, mapVerdicts, writeStatus, readStatus } from "./lib/ledger.mjs";
import { moveStaleSeed, sadGenerator } from "./lib/edition.mjs";
import { mergeInventory } from "./lib/spine.mjs";
import { loadEras } from "./lib/eras.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prompt = (name) => fs.readFileSync(path.join(__dirname, "prompts", `${name}.md`), "utf8");
// Recorded on every card so a later audit can tell "better model" from "different prompts".
const PROMPT_VERSION = promptVersion(path.join(__dirname, "prompts"));

const args = process.argv.slice(2);
const command = args[0] || "status";
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

let interrupted = false;
process.on("SIGINT", () => {
  if (interrupted) process.exit(130);
  interrupted = true;
  console.log("\n[longview] finishing current item, then stopping (Ctrl+C again to force)…");
});

// Single-instance lock — the EXE tray, Bridge button, and CLI can all launch
// the runner; only one may mutate a workspace at a time. Stale locks (dead
// pid) are reclaimed. status/report stay lock-free.
const lockPath = () => stateDir("runner.lock");

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock() {
  try {
    const held = JSON.parse(fs.readFileSync(lockPath(), "utf8"));
    if (held.pid && held.pid !== process.pid && pidAlive(held.pid)) {
      console.error(
        `[longview] already running (pid ${held.pid}, ${held.command || "?"} since ${held.started_at}). ` +
          `Use 'status' to watch it, or stop that run first.`
      );
      process.exit(3);
    }
  } catch {
    /* no lock or unreadable — take it */
  }
  fs.writeFileSync(
    lockPath(),
    JSON.stringify(
      { pid: process.pid, command, args: args.slice(1), started_at: new Date().toISOString() },
      null,
      2
    )
  );
  const release = () => {
    try {
      const held = JSON.parse(fs.readFileSync(lockPath(), "utf8"));
      if (held.pid === process.pid) fs.unlinkSync(lockPath());
    } catch {
      /* already gone */
    }
  };
  process.on("exit", release);
}

const sid8 = (id) => String(id).slice(0, 8);
const inventoryPath = () => stateDir("inventory.json");
const cardPath = (id) => stateDir("cards", `${id}.json`);
const evidencePath = (id) => stateDir("evidence", `${id}.md`);
const evidenceMetaPath = (id) => stateDir("evidence", `${id}.meta.json`);

// ---------------------------------------------------------------- inventory
async function runInventory() {
  if (!flag("no-sync")) {
    process.stdout.write("[inventory] memo-ray sync… ");
    try {
      const { via } = await syncStore();
      console.log(`ok (${via})`);
    } catch (e) {
      console.log(`FAILED (${e.message}) — proceeding with the store as-is`);
    }
  }
  // T-055: OpenCode is an agent too — its four Dec-2025 sessions are ERA-1's only sessions.
  const agents = (opt("agents", "antigravity,claude,opencode") || "")
    .toLowerCase()
    .split(",")
    .filter(Boolean);
  const q = quarantinedSids();
  // One entity per real session: the same session can arrive as two copies (an old
  // satellite pull + the hub's merged satellite folder). Dropped copies' cards are
  // set aside below, never deleted.
  const { keep: sessions, dropped } = dedupeSessions(listSessions({ agents }), q, (id) =>
    fs.existsSync(cardPath(id))
  );
  const prov = loadProvenance();
  const localHost = (process.env.ESTATE_HOST || os.hostname()).toLowerCase();
  const inventory = [];
  let split = 0;
  for (const s of sessions) {
    const base = {
      id: s.id,
      agent: s.agent,
      host: hostOf(s, prov, { localHost, localExists: (p) => fs.existsSync(p) }),
      title: (s.content || "").slice(0, 120),
      project: s.metadata?.project || null,
      timestamp: s.timestamp || 0,
      events: (s.children_ids || []).length
    };
    // Long sessions become episodes (lib/episodes.mjs). Quarantined sessions are
    // never expanded, so their content cannot re-enter under new ids.
    const tl = q.has(s.id) ? [] : readTimeline(s.id, 1_000_000);
    // Real start = earliest dated event (a backup copy re-dated 103 sessions to 05-23).
    const start = sessionStart(s, tl);
    base.timestamp = start.ts;
    base.timestamp_source = start.source;
    if (flag("no-episodes")) {
      inventory.push(base);
      continue;
    }
    const eps = planEpisodes(tl);
    if (!eps.length) {
      inventory.push(base);
      continue;
    }
    split++;
    for (const ep of eps) {
      let first = 0;
      for (const e of tl)
        if (e.timestamp && inEpisode(e.timestamp, ep) && (!first || e.timestamp < first))
          first = e.timestamp;
      inventory.push({
        ...base,
        id: episodeId(s.id, ep.first_day),
        title: `${base.title.slice(0, 90)} — episode ${ep.index + 1}/${eps.length} (${ep.first_day}${ep.last_day !== ep.first_day ? ` to ${ep.last_day}` : ""})`,
        // The episode's REAL start, not the transcript's last-write time.
        timestamp: first || base.timestamp,
        parent: s.id,
        episode: {
          index: ep.index,
          of: eps.length,
          first_day: ep.first_day,
          last_day: ep.last_day,
          from: ep.from,
          to: Number.isFinite(ep.to) ? ep.to : null,
          inputs: ep.inputs,
          sig: episodeSig(ep, tl)
        }
      });
    }
  }
  // T-059c: Takeout spine rows (written by `spine.mjs weave`) ride along on every rebuild —
  // they have cards already (derived, no model) and are never extracted or mapped.
  const takeoutRows = (() => {
    try {
      return JSON.parse(fs.readFileSync(stateDir("takeout", "rows.json"), "utf8")).rows || [];
    } catch {
      return [];
    }
  })();
  if (takeoutRows.length)
    inventory.splice(0, inventory.length, ...mergeInventory(inventory, takeoutRows));
  fs.writeFileSync(inventoryPath(), JSON.stringify(inventory, null, 2));
  const moved = supersedeCards(inventory, new Map(dropped.map((d) => [d.id, d.reason])));
  const byAgent = {};
  const byHost = {};
  for (const s of inventory) {
    byAgent[s.agent] = (byAgent[s.agent] || 0) + 1;
    byHost[`${s.host}/${s.agent}`] = (byHost[`${s.host}/${s.agent}`] || 0) + 1;
  }
  writeStatus({
    phase: "inventory",
    backlog_total: inventory.length,
    by_agent: byAgent,
    by_host: byHost,
    duplicates_dropped: dropped.length,
    provenance_map: prov.missing ? "missing" : "loaded"
  });
  console.log(
    `[inventory] ${inventory.length} items`,
    byAgent,
    split
      ? `(${split} long session(s) split into episodes; ${moved} superseded card(s) set aside)`
      : ""
  );
  console.log(
    `[inventory] by machine/agent`,
    byHost,
    `· ${dropped.length} duplicate copies merged${prov.missing ? " · ⚠ provenance map missing (backup drive not attached?)" : ""}`
  );
  return inventory;
}

// A split session's whole-session card, and any episode card whose episode no
// longer exists, would otherwise keep feeding every phase that reads cards/ (arcs,
// graph, privacy, opus coverage). Move them, never delete: longview/superseded/
// plus a journal line each, so the move is reversible.
function supersedeCards(inventory, droppedCopies = new Map()) {
  const live = new Set(inventory.map((i) => i.id));
  const parents = new Set(inventory.filter((i) => i.parent).map((i) => i.parent));
  const dir = stateDir("cards");
  if (!fs.existsSync(dir)) return 0;
  const out = stateDir("superseded");
  let moved = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json") || f.endsWith(".meta.json")) continue;
    const id = f.replace(/\.json$/, "");
    if (live.has(id)) continue;
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, `${id}.meta.json`), "utf8"));
    } catch {
      /* no meta */
    }
    const why = parents.has(id)
      ? "split_into_episodes"
      : meta.parent
        ? "episode_replaced"
        : droppedCopies.get(id) || null;
    if (!why) continue;
    fs.mkdirSync(out, { recursive: true });
    for (const name of [`${id}.json`, `${id}.meta.json`]) {
      const from = path.join(dir, name);
      if (fs.existsSync(from)) fs.renameSync(from, path.join(out, name));
    }
    fs.appendFileSync(
      path.join(out, "journal.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), id, why, parent: meta.parent || id }) + "\n"
    );
    moved++;
  }
  return moved;
}

// Quarantine (memory.mjs teleport): sids moved to a private workspace are
// filtered out of EVERY inventory read — otherwise the next run would re-card
// the teleported sessions straight back into this workspace.
const quarantinedSids = () => {
  try {
    return new Set(JSON.parse(fs.readFileSync(stateDir("quarantine.json"), "utf8")).sids || []);
  } catch {
    return new Set();
  }
};
const loadInventory = () => {
  const inv = JSON.parse(fs.readFileSync(inventoryPath(), "utf8"));
  const q = quarantinedSids();
  if (!q.size) return inv;
  const kept = inv.filter((s) => !q.has(s.id) && !(s.parent && q.has(s.parent)));
  if (kept.length !== inv.length)
    console.log(
      `[inventory] ${inv.length - kept.length} quarantined session(s) excluded (longview/quarantine.json)`
    );
  return kept;
};

// ------------------------------------------------------------------ extract
function runExtract() {
  const inventory = loadInventory();
  const limit = Number(opt("limit", 0)) || Infinity;
  const sessionById = new Map(listSessions().map((s) => [s.id, s]));
  let done = 0,
    skipped = 0;
  const parentTl = new Map(); // parent sid → full timeline (episodes share it)
  for (const item of inventory) {
    if (done >= limit || interrupted) break;
    if (item.agent === "takeout") continue; // T-059c: a Takeout card is not a session transcript
    if (fs.existsSync(evidencePath(item.id)) && !flag("force")) {
      // An episode whose content moved on (its sig changed) gets a fresh pack.
      let stale = false;
      if (item.episode) {
        try {
          stale =
            JSON.parse(fs.readFileSync(evidenceMetaPath(item.id), "utf8")).episode_sig !==
            item.episode.sig;
        } catch {
          stale = true;
        }
      }
      if (!stale) {
        skipped++;
        continue;
      }
    }
    let ev;
    if (item.episode) {
      const parent = sessionById.get(item.parent);
      if (!parent) continue;
      if (!parentTl.has(item.parent))
        parentTl.set(item.parent, readTimeline(item.parent, 1_000_000));
      const ep = { from: item.episode.from, to: item.episode.to ?? Infinity };
      const slice = parentTl
        .get(item.parent)
        .filter((e) => e.id !== item.parent && inEpisode(e.timestamp, ep));
      ev = buildEvidencePack(
        { ...parent, id: item.id, content: item.title, timestamp: item.timestamp },
        { timeline: slice }
      );
    } else {
      const session = sessionById.get(item.id);
      if (!session) continue;
      ev = buildEvidencePack(session);
    }
    fs.writeFileSync(evidencePath(item.id), ev.pack);
    fs.writeFileSync(
      evidenceMetaPath(item.id),
      JSON.stringify(
        {
          signal_chars: ev.signalChars,
          artifact_names: ev.artifactNames,
          project: ev.project,
          first_ts: ev.firstTs,
          last_ts: ev.lastTs,
          ...(item.episode ? { parent: item.parent, episode_sig: item.episode.sig } : {})
        },
        null,
        2
      )
    );
    done++;
    if (done % 20 === 0) console.log(`[extract] ${done} packs…`);
  }
  console.log(`[extract] built ${done}, kept ${skipped} existing`);
}

// Graph-walk extraction helpers (ADR-005). Each window yields a tiny fragment;
// the card is assembled from all fragments in code (lossless) so the model never
// has to emit a large 12-field object (which it truncates at ~415 tokens).
// Fragment cache is keyed by window size: changing LONGVIEW_WINDOW_CHARS (e.g.
// after raising the FLM ctx_size) re-windows a session, so old fragments must
// not be mixed with the new layout.
const windowFragPath = (id, n) =>
  stateDir("windows", id, `w${config.WINDOW_INPUT_CHARS}_${n}.json`);
// Windows for one inventory item. A plain session walks itself. An episode walks
// its PARENT (whole timeline, cached for its sibling episodes) and keeps the
// windows that start inside its range. Fragments already extracted for the
// parent (windows/<parent>/w<N>_<i>.json) are reused only when the old parent
// manifest proves window i covers the same steps and length; anything else gets
// a content-addressed cache file, so a fragment can never be credited to text
// it was not extracted from.
let parentWalk = { id: null, windows: null, stepCount: 0 };
function episodeWindows(item) {
  const inputChars = config.WINDOW_INPUT_CHARS;
  if (!item.episode) return walkSessionWindows(item, { inputChars });
  if (parentWalk.id !== item.parent) {
    const { windows, stepCount } = walkSessionWindows({ id: item.parent }, { inputChars });
    let old = null;
    try {
      old = JSON.parse(fs.readFileSync(stateDir("windows", item.parent, "manifest.json"), "utf8"));
    } catch {
      /* never mapped whole */
    }
    const oldBy = new Map(
      old && old.window_chars === inputChars ? old.windows.map((w) => [w.index, w]) : []
    );
    for (const w of windows) {
      const o = oldBy.get(w.index);
      const same =
        o &&
        o.chars === w.text.length &&
        o.steps[0] === (w.steps[0] ?? 0) &&
        o.steps[1] === (w.steps[w.steps.length - 1] ?? 0);
      const legacy = windowFragPath(item.parent, w.index);
      w.fragPath =
        same && fs.existsSync(legacy)
          ? legacy
          : stateDir(
              "windows",
              item.parent,
              `w${inputChars}_h${crypto.createHash("sha1").update(w.text).digest("hex").slice(0, 16)}.json`
            );
    }
    parentWalk = { id: item.parent, windows, stepCount };
  }
  const ep = { from: item.episode.from, to: item.episode.to ?? Infinity };
  const mine = parentWalk.windows.filter((w) => inEpisode(w.firstTs, ep));
  return { windows: mine, stepCount: mine.reduce((n, w) => n + w.steps.length, 0) };
}

const FRAG_LISTS = [
  "decisions",
  "outcomes",
  "failures",
  "capabilities",
  "applications",
  "artifacts",
  "concepts",
  "skills_observed",
  "operator_traits",
  "open_threads",
  "proposed_next",
  "evidence"
];

function uniqCap(arr, cap) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const s = String(x == null ? "" : x).trim();
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

function mergeFragments(fragments) {
  const m = {};
  for (const key of FRAG_LISTS) m[key] = [];
  let project = "";
  for (const f of fragments) {
    if (!f || typeof f !== "object") continue;
    if (!project && typeof f.project === "string" && f.project.trim()) project = f.project.trim();
    for (const key of FRAG_LISTS) {
      const v = f[key];
      if (Array.isArray(v)) for (const x of v) if (typeof x === "string") m[key].push(x);
    }
  }
  return { project, ...m };
}

// Deterministic, lossless assembly of the 12-field card from window fragments,
// plus ONE tiny LLM call for the human-readable intent line.
async function assembleCard(item, fragments) {
  const m = mergeFragments(fragments);
  const project = m.project || item.metadata?.project || item.project || "unknown";
  const period = new Date(item.timestamp || Date.now()).toISOString().slice(0, 7); // YYYY-MM
  const decisions = uniqCap(m.decisions, 6);
  const outcomes = uniqCap(m.outcomes, 6);
  const failures = uniqCap(m.failures, 6);
  const capabilities = uniqCap(m.capabilities, 6);
  const applications = uniqCap([...m.applications, project], 6);
  let evidence = uniqCap([...m.evidence, ...m.artifacts], 6);
  if (!evidence.length) evidence = [project];

  let intent = "";
  const intentTokens = { prompt: 0, completion: 0 };
  // The intent sentence is a nice-to-have (card body summary) and falls back to a
  // deterministic template below. On slow reasoning models it doubles per-session
  // latency, so LONGVIEW_INTENT_MAX_TOKENS=0 skips the call entirely.
  if (config.INTENT_MAX_TOKENS > 0)
    try {
      const highlights = [
        `project: ${project}`,
        decisions.length ? `decisions: ${decisions.join("; ")}` : "",
        outcomes.length ? `outcomes: ${outcomes.join("; ")}` : "",
        failures.length ? `failures: ${failures.join("; ")}` : ""
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 2000);
      const res = await chat({
        system:
          "You summarise one working session's intent in 1-3 plain-language sentences (what the operator was trying to achieve). Output the sentences only — no JSON, no preamble.",
        user: highlights,
        maxTokens: config.INTENT_MAX_TOKENS,
        json: false,
        temperature: 0.3
      });
      intent = (res.content || "").replace(/\s+/g, " ").trim();
      intentTokens.prompt = res.prompt_tokens;
      intentTokens.completion = res.completion_tokens;
    } catch {
      /* fall back below */
    }
  if (intent.length < 20) {
    intent = `Work on ${project}: ${outcomes[0] || decisions[0] || "session activity"}`.slice(
      0,
      300
    );
    if (intent.length < 20) intent = `Working session on ${project} (${period}).`;
  }

  const card = {
    project,
    period,
    intent,
    applications,
    capabilities,
    decisions,
    outcomes,
    failures,
    skills_observed: uniqCap(m.skills_observed, 6),
    operator_traits: uniqCap(m.operator_traits, 6),
    open_threads: uniqCap(m.open_threads, 6),
    proposed_next: uniqCap(m.proposed_next, 6),
    evidence,
    concepts: uniqCap(m.concepts, 12)
  };
  return { card, intentTokens };
}

// An LM-engine wedge (LM Studio: the inference subprocess crashed) 400s / drops
// every predict until the model is reloaded on the host — distinct from a per-call
// timeout or a bad-JSON parse. Match its signatures so the map can stop instead of
// burning the rest of the queue against a dead engine.
function isEngineWedge(msg) {
  return /predict request failed|engine protocol|fetch failed|econnrefused|socket hang up|connection (refused|reset)/i.test(
    String(msg || "")
  );
}

// ---------------------------------------------------------------------- map
async function runMap({ deltaMode = false, limitOverride = null } = {}) {
  const inventory = loadInventory();
  const limit = limitOverride ?? (Number(opt("limit", 0)) || Infinity);
  const verdicts = mapVerdicts();
  const fragmentSystem = prompt("window_fragment");

  // T-050 F1b: one card set = one model's conclusions (owner rule 2026-12-21).
  const byModel = cardModelCounts(stateDir("cards"));
  const mix = modelMixVerdict(byModel, config.LONGVIEW_MODEL, flag("allow-model-mix"));
  if (!mix.ok) {
    console.error(modelMixMessage(byModel, config.LONGVIEW_MODEL, config.WORKSPACE));
    appendLedger({ phase: "map", event: "error", error: "model_mix_refused", by_model: byModel });
    process.exitCode = 2;
    return;
  }
  if (mix.other > 0) {
    appendLedger({
      phase: "map",
      event: "model_mix_allowed",
      by_model: byModel,
      model: config.LONGVIEW_MODEL
    });
  }

  const queue = inventory.filter((item) => {
    if (item.agent === "takeout") return false; // T-059c: derived card, never re-mapped by the model
    if (!fs.existsSync(evidencePath(item.id))) return false;
    const v = verdicts.get(item.id);
    if (flag("force")) return true;
    if (!v) return true;
    if (v.status === "ok" && fs.existsSync(cardPath(item.id))) {
      // An episode whose content moved on is re-assembled (cached windows make
      // this cheap: only its new windows reach the model).
      if (item.episode) {
        try {
          const m = JSON.parse(fs.readFileSync(stateDir("cards", `${item.id}.meta.json`), "utf8"));
          if (m.episode_sig !== item.episode.sig) return true;
        } catch {
          return true;
        }
        return false;
      }
      // Delta: a session that gained activity after its card was made is stale.
      return deltaMode && item.timestamp > Date.parse(v.ts || 0);
    }
    if (v.status === "skipped_thin") return false;
    return true; // previous failure → retry
  });

  console.log(
    `[map] queue ${Math.min(queue.length, limit)} of ${inventory.length} sessions (model ${config.LONGVIEW_MODEL})`
  );
  let ok = 0,
    failed = 0,
    thin = 0,
    processed = 0;
  // A LM-engine wedge (LM Studio: "Engine protocol predict request failed") is an
  // infra failure, not a content failure: it 400s every subsequent call until the
  // model is reloaded on the host. Without this guard the loop wrote an _error
  // fragment, cached it (so resume never retried the window), and marched on
  // corrupting every remaining session. On a wedge we now stop the phase cleanly —
  // the operator reloads the model and reruns; resume re-maps the unwritten sessions.
  let wedged = null;

  for (const item of queue) {
    if (wedged) break;
    if (processed >= limit || interrupted) break;
    processed++;
    const meta = JSON.parse(fs.readFileSync(evidenceMetaPath(item.id), "utf8"));
    if (meta.signal_chars < config.THIN_SESSION_CHARS) {
      appendLedger({
        phase: "map",
        session_id: item.id,
        status: "skipped_thin",
        signal_chars: meta.signal_chars
      });
      thin++;
      continue;
    }
    const started = Date.now();
    let card = null,
      gateErrors = [],
      retries = 0,
      tokens = { prompt: 0, completion: 0, estimated: false };

    try {
      // Walk the FULL session timeline in short windows; extract a tiny fragment
      // per window (cached under windows/<sid>/<n>.json — resume-safe, so a restart
      // never re-runs completed windows even for 1000+ step sessions), then assemble
      // the card losslessly in code so the model never emits a large (truncating) object.
      const { windows, stepCount } = episodeWindows(item);
      // Benny Record provenance: which timeline steps each window covered.
      fs.mkdirSync(stateDir("windows", item.id), { recursive: true });
      fs.writeFileSync(
        stateDir("windows", item.id, "manifest.json"),
        JSON.stringify({
          session_id: item.id,
          agent: item.agent,
          step_count: stepCount,
          window_chars: config.WINDOW_INPUT_CHARS,
          windows: windows.map((w) => ({
            index: w.index,
            steps: [w.steps[0] ?? 0, w.steps[w.steps.length - 1] ?? 0],
            chars: w.text.length
          }))
        })
      );
      const fragments = [];
      for (const w of windows) {
        if (interrupted || wedged) break;
        const fp = w.fragPath || windowFragPath(item.id, w.index);
        if (fs.existsSync(fp)) {
          fragments.push(JSON.parse(fs.readFileSync(fp, "utf8")));
          continue;
        }
        let frag = {};
        try {
          const res = await chat({
            system: fragmentSystem,
            user: w.text,
            maxTokens: config.FRAGMENT_MAX_TOKENS,
            json: true
          });
          tokens.prompt += res.prompt_tokens;
          tokens.completion += res.completion_tokens;
          tokens.estimated = res.usage_estimated;
          frag = lastBalancedJson(res.content) || repairTruncatedJson(res.content) || {};
        } catch (e) {
          const emsg = String(e.message);
          // Infra wedge → do NOT cache (so resume retries this window) and stop the
          // phase after this session so the swash of remaining sessions isn't ruined.
          if (isEngineWedge(emsg)) {
            wedged = emsg;
            break;
          }
          frag = { _error: emsg };
        }
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, JSON.stringify(frag));
        fragments.push(frag);
        // Cadence cooldown: brief idle between calls so a marginal GPU/eGPU link can
        // settle before the next request (mitigates driver "channel error" wedges).
        if (config.WINDOW_PAUSE_MS > 0) {
          await new Promise((r) => setTimeout(r, config.WINDOW_PAUSE_MS));
        }
      }
      // A wedge mid-session leaves partial fragments — do not assemble or write a
      // degraded card; leave the session unmapped so resume redoes it cleanly.
      if (wedged) break;
      const { card: assembled, intentTokens } = await assembleCard(item, fragments);
      tokens.prompt += intentTokens.prompt;
      tokens.completion += intentTokens.completion;
      gateErrors = validateCard(assembled, { sessionId: item.id, agent: item.agent });
      if (gateErrors.length === 0) card = assembled;
    } catch (e) {
      gateErrors = [`walk error: ${e.message}`];
    }

    const ms = Date.now() - started;
    if (card) {
      fs.writeFileSync(cardPath(item.id), JSON.stringify(card, null, 2));
      fs.writeFileSync(
        stateDir("cards", `${item.id}.meta.json`),
        JSON.stringify({
          session_id: item.id,
          window_chars: config.WINDOW_INPUT_CHARS,
          tokens,
          ms,
          model: config.LONGVIEW_MODEL,
          prompt_version: PROMPT_VERSION,
          host: item.host || null,
          agent: item.agent || null,
          ts: new Date().toISOString(),
          ...(item.episode
            ? { parent: item.parent, episode: item.episode, episode_sig: item.episode.sig }
            : {})
        })
      );
      appendLedger({
        phase: "map",
        session_id: item.id,
        status: "ok",
        ms,
        retries,
        prompt_tokens: tokens.prompt,
        completion_tokens: tokens.completion,
        usage_estimated: tokens.estimated,
        project: card.project
      });
      ok++;
      console.log(
        `[map] ok  ${sid8(item.id)} ${card.project.padEnd(20).slice(0, 20)} ${(ms / 1000).toFixed(0)}s`
      );
    } else {
      appendLedger({
        phase: "map",
        session_id: item.id,
        status: "failed",
        ms,
        retries,
        gate_errors: gateErrors
      });
      failed++;
      console.log(
        `[map] FAIL ${sid8(item.id)} ${(ms / 1000).toFixed(0)}s — ${gateErrors.join("; ").slice(0, 120)}`
      );
    }

    const allVerdicts = mapVerdicts();
    const doneCount = [...allVerdicts.values()].filter((v) => v.status === "ok").length;
    const okLedger = readLedger().filter((e) => e.phase === "map" && e.status === "ok" && e.ms);
    const avgMs = okLedger.length ? okLedger.reduce((a, e) => a + e.ms, 0) / okLedger.length : 0;
    const remaining = inventory.length - allVerdicts.size;
    writeStatus({
      phase: "map",
      backlog_total: inventory.length,
      cards_ok: doneCount,
      map_failed: [...allVerdicts.values()].filter((v) => v.status === "failed").length,
      map_thin: [...allVerdicts.values()].filter((v) => v.status === "skipped_thin").length,
      current_session: sid8(item.id),
      cards_per_hour: avgMs ? +(3600000 / avgMs).toFixed(1) : null,
      eta_hours_remaining: avgMs ? +((remaining * avgMs) / 3600000).toFixed(1) : null
    });
  }
  if (wedged) {
    appendLedger({
      phase: "map",
      action: "phase_error",
      ok: false,
      error: `LM engine wedge — halted map to avoid corrupting the queue: ${wedged.slice(0, 160)}`
    });
    console.error(
      `\n[map] STOPPED: the LM host's engine wedged ("${wedged.slice(0, 80)}"). ` +
        `Reload the model on the LM host (eject + reload), then rerun the same command — ` +
        `resume re-maps the unwritten sessions. ok=${ok} thin=${thin} before the wedge.`
    );
    // Non-zero exit so the phase runner / build_v2.sh stops here instead of running
    // graph+enrich over a half-mapped corpus. Set (not process.exit) so locks and
    // status files still flush cleanly on the way out.
    process.exitCode = 3;
    return;
  }
  console.log(
    `[map] done: ok=${ok} failed=${failed} thin=${thin}${interrupted ? " (interrupted — resume with the same command)" : ""}`
  );
}

// -------------------------------------------------------------------- model
function loadCards() {
  // Deterministic order (enterprise reproducibility): never depend on fs
  // enumeration order — sort by (period, session_id) so every downstream
  // deliverable sees the corpus identically on every run.
  const dir = stateDir("cards");
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    .sort(
      (a, b) =>
        (a.period || "").localeCompare(b.period || "") ||
        String(a.session_id).localeCompare(String(b.session_id))
    );
}

// Deterministic chronological spine (no LLM): cards → data_out/TIMELINE.md,
// grouped by month with (sid) citations. Feeds the dossier/theme calls and the
// opus outline so the book follows the actual arc of the journey.
function buildTimelineMd(cards) {
  const byMonth = new Map();
  for (const c of cards) {
    const m = c.period || "unknown";
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(c);
  }
  const months = [...byMonth.keys()].sort();
  const lines = ["# Timeline — the journey month by month", ""];
  for (const m of months) {
    lines.push(`## ${m}`);
    for (const c of byMonth.get(m)) {
      const top = (c.outcomes || [])[0] || (c.decisions || [])[0] || "";
      lines.push(
        `- **${c.project}** — ${String(c.intent || "").slice(0, 160)}${top ? ` Key: ${String(top).slice(0, 120)}.` : ""} (sid: ${sid8(c.session_id)})`
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function renderCardMd(card) {
  const list = (k, label) =>
    card[k] && card[k].length ? `**${label}:**\n${card[k].map((x) => `- ${x}`).join("\n")}` : "";
  // Three H2 sections, not ten: deep synthesis extracts per H2 section (capped
  // at 10/doc), so section count IS the per-document LLM cost. Ten sections
  // cost ~10 min/doc and caused the 30-min batch timeouts; three cost ~3 min.
  const overview = [
    card.intent,
    list("applications", "Applications"),
    list("capabilities", "Capabilities")
  ]
    .filter(Boolean)
    .join("\n\n");
  const happened = [
    list("decisions", "Decisions"),
    list("outcomes", "Outcomes"),
    list("failures", "Failures")
  ]
    .filter(Boolean)
    .join("\n\n");
  const threads = [
    list("skills_observed", "Skills observed"),
    list("operator_traits", "Operator traits"),
    list("open_threads", "Open threads"),
    list("proposed_next", "Proposed next")
  ]
    .filter(Boolean)
    .join("\n\n");
  // 4th section: the walk-extracted concepts + evidence, so deep synthesis
  // anchors its triples on the already-distilled entities instead of
  // re-deriving them from prose (a second lossy LLM pass). Still 4 H2s —
  // inside the 10-section/doc synthesis cap.
  const grounding = [list("concepts", "Concepts"), list("evidence", "Evidence")]
    .filter(Boolean)
    .join("\n\n");
  return [
    `# Session card: ${card.project} (${card.period})`,
    `Session ${card.session_id} · agent ${card.agent}`,
    `\n## Overview\n${overview || "(none)"}`,
    `\n## What happened\n${happened || "(none)"}`,
    `\n## Threads and signals\n${threads || "(none)"}`,
    `\n## Concepts and evidence\n${grounding || "(none)"}`
  ].join("\n");
}

// Fire-and-poll ingest. A deep-synthesis ingest holds the HTTP response open
// for many minutes; Node's undici kills idle connections at ~5 min regardless
// of AbortSignal (seen live: "fetch failed" while the server kept working and
// the graph kept filling). So: POST with a client-generated run_id, tolerate
// the connection dying, and poll the runtime's task record until it settles.
// This also serializes batches — the next POST waits for this task to finish.
async function ingestBatch(batch, { deepSynthesis = config.DEEP_SYNTHESIS } = {}) {
  const runId = crypto.randomUUID();
  const post = fetch(`${config.BENNY_API_BASE}/api/rag/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Benny-API-Key": config.BENNY_API_KEY },
    body: JSON.stringify({
      workspace: config.WORKSPACE,
      files: batch,
      run_id: runId,
      deep_synthesis: deepSynthesis,
      model: config.INGEST_MODEL,
      background: true // T-050 F3: 202 at once; the task record below is the only truth
    })
  }).catch(() => null); // connection death ≠ ingest death — the task record decides

  const started = Date.now();
  const deadline = started + config.INGEST_TIMEOUT_MS;
  let seen = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10000));
    let task = null;
    try {
      const res = await fetch(`${config.BENNY_API_BASE}/api/tasks`, {
        headers: { "X-Benny-API-Key": config.BENNY_API_KEY },
        signal: AbortSignal.timeout(15000)
      });
      const tasks = await res.json();
      task = Array.isArray(tasks) ? tasks.find((t) => t.task_id === runId) : null;
    } catch {
      continue; // transient — keep polling
    }
    if (!task) {
      // The handler registers the task before any work, so a task that never
      // appears means the POST was rejected — surface its status if the
      // response is available, without hanging on a still-open connection.
      if (!seen && Date.now() - started > 60000) {
        const r = await Promise.race([
          post,
          new Promise((res) => setTimeout(() => res(undefined), 5000))
        ]);
        return {
          ok: false,
          runId,
          error: r ? `submit rejected (${r.status})` : "no task registered after 60s"
        };
      }
      continue;
    }
    seen = true;
    // A8: a task whose own record stops advancing is wedged, whatever the
    // batch deadline says — fail fast with the evidence.
    if (taskStalled(task, Date.now(), config.INGEST_STALL_MS)) {
      return {
        ok: false,
        runId,
        error: `stalled: no task progress for ${Math.round(config.INGEST_STALL_MS / 60000)} min (task updated_at ${task.updated_at})`
      };
    }
    if (task.status === "completed" || task.status === "completed_with_errors") {
      return { ok: true, runId, partial: task.status === "completed_with_errors" };
    }
    if (task.status === "failed") return { ok: false, runId, error: task.message || "task failed" };
    if (interrupted)
      return { ok: false, runId, error: "interrupted while waiting (server task continues)" };
  }
  return {
    ok: false,
    runId,
    error: `timeout after ${config.INGEST_TIMEOUT_MS}ms (server task may still be running)`
  };
}

async function runModel() {
  const cards = loadCards();
  if (cards.length === 0) {
    console.log("[model] no cards yet — run map first");
    return;
  }

  // Rollups — deterministic aggregation, recomputed from scratch every time.
  const projects = {},
    capabilities = {},
    timeline = {},
    operator = { traits: {}, skills: {} },
    openThreads = [],
    proposedNext = [],
    sids = {};
  for (const c of cards) {
    sids[sid8(c.session_id)] = c.session_id;
    const p = (projects[c.project] ||= {
      sessions: [],
      months: new Set(),
      applications: new Set(),
      capabilities: new Set(),
      outcomes: 0,
      open_threads: [],
      proposed_next: []
    });
    p.sessions.push(sid8(c.session_id));
    p.months.add(c.period);
    for (const a of c.applications || []) p.applications.add(a);
    for (const k of c.capabilities || []) {
      p.capabilities.add(k);
      (capabilities[k] ||= new Set()).add(c.project);
    }
    p.outcomes += (c.outcomes || []).length;
    for (const t of c.open_threads || []) {
      p.open_threads.push(t);
      openThreads.push({ project: c.project, sid: sid8(c.session_id), thread: t });
    }
    for (const n of c.proposed_next || []) {
      p.proposed_next.push(n);
      proposedNext.push({ project: c.project, sid: sid8(c.session_id), next: n });
    }
    const m = (timeline[c.period] ||= { projects: new Set(), sessions: 0 });
    m.projects.add(c.project);
    m.sessions++;
    for (const t of c.operator_traits || []) (operator.traits[t] ||= []).push(sid8(c.session_id));
    for (const s of c.skills_observed || []) (operator.skills[s] ||= []).push(sid8(c.session_id));
  }
  const dehydrate = (o) => JSON.parse(JSON.stringify(o, (k, v) => (v instanceof Set ? [...v] : v)));
  fs.writeFileSync(
    stateDir("rollups", "projects.json"),
    JSON.stringify(dehydrate(projects), null, 2)
  );
  fs.writeFileSync(
    stateDir("rollups", "capabilities.json"),
    JSON.stringify(dehydrate(capabilities), null, 2)
  );
  fs.writeFileSync(
    stateDir("rollups", "timeline.json"),
    JSON.stringify(dehydrate(timeline), null, 2)
  );
  fs.writeFileSync(stateDir("rollups", "operator.json"), JSON.stringify(operator, null, 2));
  fs.writeFileSync(
    stateDir("rollups", "threads.json"),
    JSON.stringify({ open_threads: openThreads, proposed_next: proposedNext }, null, 2)
  );
  fs.writeFileSync(stateDir("rollups", "sids.json"), JSON.stringify(sids, null, 2));
  console.log(
    `[model] rollups: ${Object.keys(projects).length} projects, ${Object.keys(capabilities).length} capabilities, ${Object.keys(timeline).length} months`
  );

  // Cards → workspace data_in as markdown, then into the knowledge graph.
  // Ingestion state is tracked explicitly (a render is not an ingest — the
  // pilot hit exactly that: rendered files, failed ingest, nothing to retry).
  for (const c of cards) {
    const p = workspaceDir("data_in", `longview_card_${sid8(c.session_id)}.md`);
    if (!fs.existsSync(p)) fs.writeFileSync(p, renderCardMd(c));
  }
  const ingestedPath = stateDir("rollups", "ingested.json");
  let ingested = [];
  try {
    ingested = JSON.parse(fs.readFileSync(ingestedPath, "utf8"));
  } catch {
    /* first run */
  }
  const ingestedSet = new Set(ingested);
  // A8.1 (startup reconcile): a run killed mid-batch — or one that failed
  // before the reconcile logic existed — never marked its completed files, so
  // a FRESH process recomputed "pending" from a stale/absent ingested.json and
  // re-ingested finished cards (observed 2026-07-06: relaunch saw 164 pending
  // instead of 124 and re-ran the 40-card batch 1). Wiki evidence is ground
  // truth regardless of which process produced it — reconcile BEFORE deciding
  // what is pending, not only after an in-run failure.
  if (config.DEEP_SYNTHESIS) {
    const allNames = cards.map((c) => `longview_card_${sid8(c.session_id)}.md`);
    const recovered = reconcileIngested(allNames, workspaceDir(".benny", "wiki"), fs, ingestedSet);
    if (recovered.length) {
      fs.writeFileSync(ingestedPath, JSON.stringify([...ingestedSet], null, 2));
      console.log(
        `[model] startup reconcile: ${recovered.length} cards already synthesized (wiki evidence) — skipping`
      );
      appendLedger({ phase: "model", action: "ingest_reconcile_startup", files: recovered.length });
    }
  }
  const pending = cards
    .map((c) => `longview_card_${sid8(c.session_id)}.md`)
    .filter((n) => !ingestedSet.has(n));
  console.log(`[model] ${pending.length} card docs pending graph ingestion`);

  if (!flag("no-graph") && pending.length) {
    const step = config.DEEP_SYNTHESIS ? config.INGEST_BATCH : 25;
    console.log(
      `[model] deep_synthesis=${config.DEEP_SYNTHESIS} (${config.DEEP_SYNTHESIS ? "cards become graph Documents/Concepts — LLM per doc, slow" : "vectors only — the graph stays EMPTY"})`
    );
    for (let i = 0; i < pending.length; i += step) {
      const batch = pending.slice(i, i + step);
      process.stdout.write(
        `[model] /rag/ingest batch ${Math.floor(i / step) + 1} (${batch.length} files)… `
      );
      const verdict = await ingestBatch(batch);
      console.log(verdict.ok ? `ok (run ${verdict.runId})` : `FAILED (${verdict.error})`);
      appendLedger({
        phase: "model",
        action: "ingest",
        files: batch.length,
        deep_synthesis: config.DEEP_SYNTHESIS,
        ok: verdict.ok,
        run_id: verdict.runId,
        ...(verdict.error ? { error: verdict.error } : {})
      });
      if (verdict.ok) {
        for (const n of batch) ingestedSet.add(n);
        fs.writeFileSync(ingestedPath, JSON.stringify([...ingestedSet], null, 2));
      } else if (config.DEEP_SYNTHESIS) {
        // A8: the server writes .benny/wiki/<name>.md per synthesized doc —
        // ground truth for what a dead batch actually finished. Without this,
        // a batch that died at file 39/40 re-ingested all 40 on retry.
        const recovered = reconcileIngested(batch, workspaceDir(".benny", "wiki"), fs, ingestedSet);
        if (recovered.length) {
          fs.writeFileSync(ingestedPath, JSON.stringify([...ingestedSet], null, 2));
          console.log(
            `[model] reconciled ${recovered.length}/${batch.length} files already synthesized (wiki evidence) — retry will skip them`
          );
          appendLedger({
            phase: "model",
            action: "ingest_reconcile",
            files: recovered.length,
            run_id: verdict.runId
          });
        }
      }
      if (isStallVerdict(verdict)) {
        // A8.2: a stalled server task is still ALIVE in unknown state —
        // firing the next batch at it stacks synthesis tasks on a sick
        // server (2026-07-02 embedder overload). Stop the phase honestly;
        // the operator restarts the runtime to clear the hung task, then
        // reruns — startup reconcile (A8.1) resumes at the right card.
        appendLedger({
          phase: "model",
          action: "phase_error",
          error:
            "ingest stalled — stopping model phase (restart the benny runtime to clear the hung server task, then rerun; resume is automatic)"
        });
        console.error(
          "[model] STOPPED: server ingest task stalled. Restart the benny runtime (clears the hung synthesis task), then rerun `longview run` — startup reconcile resumes at the first unfinished card."
        );
        break;
      }
      if (interrupted) break;
    }
  }
  writeStatus({ phase: "model", cards_ok: cards.length, projects: Object.keys(projects).length });
}

// -------------------------------------------------------------------- graph
// longview_v2: build the knowledge graph DETERMINISTICALLY from the cards' own
// structured fragments instead of re-extracting triples with the LLM
// (deep_synthesis). The map phase already distilled each session into concepts/
// applications/capabilities/skills — this phase turns those arrays into the exact
// Source/Concept/RELATES_TO shape the graph already uses, then enrich() merges
// duplicate concepts across cards into the shared hubs. No model call per card, so
// what took hours takes seconds; a live progress.json gives an earned ETA.
async function graphUpsert(sourceFile, triples) {
  try {
    const res = await fetch(`${config.BENNY_API_BASE}/api/rag/graph-upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Benny-API-Key": config.BENNY_API_KEY },
      body: JSON.stringify({ workspace: config.WORKSPACE, source_file: sourceFile, triples }),
      signal: AbortSignal.timeout(60000)
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, ...(await res.json()) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function runGraph() {
  const cards = loadCards();
  console.log(
    `[graph] v2 deterministic graph build over ${cards.length} cards (no deep_synthesis)`
  );

  // Render card markdown so vectors (semantic_search) stay available, same as model.
  for (const c of cards) {
    const p = workspaceDir("data_in", `longview_card_${sid8(c.session_id)}.md`);
    if (!fs.existsSync(p)) fs.writeFileSync(p, renderCardMd(c));
  }

  // Resume state: which cards already have their triples in the graph.
  const donePath = stateDir("rollups", "graph_upserted.json");
  let done = [];
  try {
    done = JSON.parse(fs.readFileSync(donePath, "utf8"));
  } catch {
    /* first run */
  }
  const doneSet = new Set(done);
  const pending = cards.filter((c) => !doneSet.has(sid8(c.session_id)));
  console.log(`[graph] ${pending.length}/${cards.length} cards pending graph upsert`);

  // Cards already in the graph are CARRIED: they count toward done/total, never toward this
  // run's good/blank/errored (T-050 F5).
  const prog = new Progress(stateDir("progress.json"), {
    phase: "graph",
    total: cards.length,
    carried: doneSet.size
  });

  for (const c of pending) {
    if (interrupted) break;
    const sid = sid8(c.session_id);
    const src = `longview_card_${sid}.md`;
    const started = Date.now();
    const { triples, stats } = buildCardTriples(c, { sid });

    if (stats.empty || !triples.length) {
      prog.record({ sid, seconds: (Date.now() - started) / 1000, status: "blank" });
      appendLedger({
        phase: "graph",
        action: "upsert",
        sid,
        ok: false,
        error: "blank card (no entities)"
      });
      console.log(`[graph] ${sid}: BLANK (no concepts/apps/caps/skills) — skipped`);
      continue;
    }

    const verdict = await graphUpsert(src, triples);
    const seconds = (Date.now() - started) / 1000;
    if (verdict.ok) {
      doneSet.add(sid);
      fs.writeFileSync(donePath, JSON.stringify([...doneSet], null, 2));
      const ln = prog.record({
        sid,
        seconds,
        status: "good",
        nodes: verdict.nodes,
        edges: verdict.edges
      });
      appendLedger({
        phase: "graph",
        action: "upsert",
        sid,
        ok: true,
        nodes: verdict.nodes,
        edges: verdict.edges
      });
      console.log(`[graph] ${sid}: +${verdict.nodes} nodes / ${verdict.edges} edges  ·  ${ln}`);
    } else {
      prog.record({ sid, seconds, status: "errored" });
      appendLedger({ phase: "graph", action: "upsert", sid, ok: false, error: verdict.error });
      console.log(`[graph] ${sid}: FAILED (${verdict.error})`);
    }
  }

  // Vectors for retrieval: ingest card markdown WITHOUT deep_synthesis (fast, no LLM).
  if (!flag("no-vectors")) {
    const names = cards.map((c) => `longview_card_${sid8(c.session_id)}.md`);
    const vPath = stateDir("rollups", "vectors_ingested.json");
    let vDone = [];
    try {
      vDone = JSON.parse(fs.readFileSync(vPath, "utf8"));
    } catch {
      /* first run */
    }
    const vSet = new Set(vDone);
    const vPending = names.filter((n) => !vSet.has(n));
    if (vPending.length) {
      console.log(`[graph] ingesting ${vPending.length} card vectors (no deep_synthesis)…`);
      for (let i = 0; i < vPending.length; i += 25) {
        if (interrupted) break;
        const batch = vPending.slice(i, i + 25);
        const verdict = await ingestBatch(batch, { deepSynthesis: false });
        if (verdict.ok) {
          for (const n of batch) vSet.add(n);
          fs.writeFileSync(vPath, JSON.stringify([...vSet], null, 2));
        }
        appendLedger({
          phase: "graph",
          action: "ingest_vectors",
          files: batch.length,
          ok: verdict.ok,
          ...(verdict.error ? { error: verdict.error } : {})
        });
        console.log(
          `[graph] vectors batch ${Math.floor(i / 25) + 1}: ${verdict.ok ? "ok" : "FAILED (" + verdict.error + ")"}`
        );
      }
    }
  }

  console.log(`[graph] done — ${prog.line()}`);
  console.log(
    `[graph] next: run 'enrich' to merge duplicate concepts across cards into shared hubs`
  );
  writeStatus({ phase: "graph", cards_ok: cards.length, graph_done: doneSet.size });
}

// ------------------------------------------------------------------- reduce
async function reduceCall(name, system, user, outPath) {
  const started = Date.now();
  // Per-part slices control composition; this cap guarantees the total fits
  // the model's context window regardless of corpus size (see config note).
  user = user.slice(0, config.REDUCE_INPUT_BUDGET);
  // A wedged model answers 200 with an empty body; written as-is that became a
  // 0-byte prime-silo dossier that fed every downstream deliverable including
  // the book (2026-07-03 run). Retry once; never replace a real file with
  // nothing, and ledger the failure honestly.
  let res = await chat({ system, user, maxTokens: config.REDUCE_MAX_TOKENS, temperature: 0.4 });
  if (res.content.trim().length < 80) {
    res = await chat({ system, user, maxTokens: config.REDUCE_MAX_TOKENS, temperature: 0.4 });
  }
  const ok = res.content.trim().length >= 80;
  if (ok) {
    fs.writeFileSync(outPath, res.content);
    // Benny Record provenance: what fed this deliverable + what it cost.
    fs.writeFileSync(
      outPath + ".meta.json",
      JSON.stringify({
        artifact: name,
        input_chars: user.length,
        input_head: user.slice(0, 400),
        prompt_tokens: res.prompt_tokens,
        completion_tokens: res.completion_tokens,
        model: config.LONGVIEW_MODEL,
        ts: new Date().toISOString()
      })
    );
  }
  appendLedger({
    phase: "reduce",
    artifact: name,
    ms: Date.now() - started,
    ok,
    prompt_tokens: res.prompt_tokens,
    completion_tokens: res.completion_tokens,
    usage_estimated: res.usage_estimated
  });
  console.log(
    ok
      ? `[reduce] ${name} → ${path.relative(config.BENNY_HOME, outPath)} (${((Date.now() - started) / 1000).toFixed(0)}s)`
      : `[reduce] ${name} FAILED — empty response twice (kept any existing file)`
  );
  if (ok) return res.content;
  return fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "";
}

const cardDigest = (c) =>
  JSON.stringify({
    sid: sid8(c.session_id),
    period: c.period,
    intent: c.intent,
    capabilities: c.capabilities,
    decisions: c.decisions,
    outcomes: c.outcomes,
    failures: c.failures,
    open_threads: c.open_threads,
    proposed_next: c.proposed_next
  });

async function runReduce({ onlyOverride = null, skipBookOverride = null } = {}) {
  const cards = loadCards();
  if (!cards.length) return console.log("[reduce] no cards — run map first");
  const only = onlyOverride ?? (opt("only", "") || "").split(",").filter(Boolean);
  const skipBook = skipBookOverride ?? flag("skip-book");
  const want = (n) => only.length === 0 || only.includes(n);
  const rollup = (n) => fs.readFileSync(stateDir("rollups", `${n}.json`), "utf8");
  const outDir = (...p) => workspaceDir("data_out", ...p);
  writeStatus({ phase: "reduce" });

  // Chronological spine — deterministic, byte-identical for the same cards.
  const timelineMd = buildTimelineMd(cards);
  fs.writeFileSync(outDir("TIMELINE.md"), timelineMd);

  // 1. Project dossiers — one bounded call per project. Card project names
  // vary in case ("benny"/"Benny", "prime-silo"/"Prime-Silo"); the Windows fs
  // is case-insensitive, so their dossier files collide and the last write
  // wins. Merge case-variants under the first-seen spelling instead.
  const byProject = {};
  const canonical = new Map();
  for (const c of cards) {
    const lower = String(c.project).toLowerCase();
    if (!canonical.has(lower)) canonical.set(lower, c.project);
    (byProject[canonical.get(lower)] ||= []).push(c);
  }
  const dossiers = {};
  if (want("dossiers")) {
    for (const [project, pcards] of Object.entries(byProject)) {
      if (interrupted) break;
      pcards.sort((a, b) => (a.period || "").localeCompare(b.period || ""));
      const user = `Project: ${project}\nSession cards (chronological, one JSON per line):\n${pcards
        .map(cardDigest)
        .join("\n")
        .slice(0, 24000)}`;
      const safe = project.replace(/[^a-z0-9-_]+/gi, "_").slice(0, 60);
      dossiers[project] = await reduceCall(
        `dossier:${project}`,
        prompt("project_dossier"),
        user,
        outDir("dossiers", `${safe}.md`)
      );
    }
  } else {
    for (const f of fs.readdirSync(outDir("dossiers"))) {
      if (f.endsWith(".md"))
        dossiers[f.replace(/\.md$/, "")] = fs.readFileSync(outDir("dossiers", f), "utf8");
    }
  }

  const dossierSummaries = Object.entries(dossiers)
    .map(([p, d]) => `--- ${p} ---\n${d.slice(0, 2200)}`)
    .join("\n\n")
    .slice(0, 26000);

  // 2. Cross-project themes — the greater-than-the-sum pass.
  let themes = "";
  // Discovery notes (weave phase) — when they exist, every synthesis input
  // stands on them too: the loop's findings compound into the deliverables.
  let discoveryDigest = "";
  try {
    const dDir = outDir("discovery");
    discoveryDigest = fs
      .readdirSync(dDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => fs.readFileSync(path.join(dDir, f), "utf8").slice(0, 1200))
      .join("\n\n---\n\n")
      .slice(0, 8000);
  } catch {
    /* no weave yet */
  }

  // Review notes (post-graph collation pass) — when they exist, themes stand on
  // the cross-session "greater than the sum" material too. Sorted read: determinism.
  let reviewDigest = "";
  try {
    const rDir = outDir("reviews");
    reviewDigest = fs
      .readdirSync(rDir)
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => fs.readFileSync(path.join(rDir, f), "utf8").slice(0, 1000))
      .join("\n\n---\n\n")
      .slice(0, 8000);
  } catch {
    /* no review phase yet */
  }

  if (want("themes") && !interrupted) {
    themes = await reduceCall(
      "themes",
      prompt("themes"),
      `${dossierSummaries}\n\n## Timeline (chronological spine)\n${timelineMd.slice(0, 6000)}\n\n## Operator rollup\n${rollup("operator").slice(0, 6000)}${discoveryDigest ? `\n\n## Discovery notes (cross-reference findings)\n${discoveryDigest}` : ""}${reviewDigest ? `\n\n## Session reviews (post-graph collation)\n${reviewDigest}` : ""}`,
      outDir("THEMES.md")
    );
  } else if (fs.existsSync(outDir("THEMES.md"))) {
    themes = fs.readFileSync(outDir("THEMES.md"), "utf8");
  }

  // 3-5. Deliverables.
  if (want("report") && !interrupted) {
    await reduceCall(
      "report",
      prompt("report"),
      `## Themes\n${themes.slice(0, 8000)}\n\n## Dossiers\n${dossierSummaries.slice(0, 16000)}\n\n## Capability rollup\n${rollup("capabilities").slice(0, 4000)}`,
      outDir("PORTFOLIO-REPORT.md")
    );
  }
  if (want("prd") && !interrupted) {
    await reduceCall(
      "prd",
      prompt("prd"),
      `## Themes\n${themes.slice(0, 8000)}\n\n## Open threads & proposed next\n${rollup("threads").slice(0, 14000)}\n\n## Dossier summaries\n${dossierSummaries.slice(0, 8000)}`,
      outDir("PRD-WHAT-COMES-NEXT.md")
    );
  }
  if (want("skill") && !interrupted) {
    await reduceCall(
      "skill",
      prompt("skill"),
      `## Operator evidence (trait/skill → session ids)\n${rollup("operator").slice(0, 12000)}\n\n## Themes (operating style)\n${themes.slice(0, 6000)}`,
      outDir("skills", "working-with-this-operator.SKILL.md")
    );
  }

  // 6. Book — outline (JSON), then bounded chapter calls.
  if (want("book") && !skipBook && !interrupted) {
    const outlineRaw = await reduceCall(
      "book:outline",
      prompt("book_outline"),
      `## Themes\n${themes.slice(0, 6000)}\n\n## Dossier summaries\n${dossierSummaries.slice(0, 14000)}\n\n## Timeline\n${rollup("timeline")}`,
      outDir("book", "outline.json")
    );
    let outline = lastBalancedJson(outlineRaw);
    // Early-stop truncation loses the closing braces and lastBalancedJson
    // then returns an inner object — salvage the complete chapters instead
    // (yesterday's outline.json on disk ended exactly this way).
    if (!outline?.chapters?.length) outline = repairTruncatedJson(outlineRaw);
    if (outline?.chapters?.length) {
      const parts = [`# ${outline.title}\n\n_${outline.subtitle || ""}_\n\n${outline.arc || ""}\n`];
      for (const ch of outline.chapters) {
        if (interrupted) break;
        const relevant = Object.entries(dossiers)
          .filter(([p]) =>
            (ch.projects || []).some((x) => p.toLowerCase().includes(String(x).toLowerCase()))
          )
          .map(([, d]) => d.slice(0, 5000))
          .join("\n\n");
        const text = await reduceCall(
          `book:ch${ch.n}`,
          prompt("book_chapter"),
          `## Outline\n${JSON.stringify(outline).slice(0, 3000)}\n\n## This chapter\n${JSON.stringify(ch)}\n\n## Source dossiers\n${relevant || dossierSummaries.slice(0, 10000)}`,
          outDir("book", `chapter-${String(ch.n).padStart(2, "0")}.md`)
        );
        parts.push(text);
      }
      fs.writeFileSync(outDir("book", "BOOK.md"), parts.join("\n\n---\n\n"));
      console.log(`[reduce] book assembled (${outline.chapters.length} chapters)`);
    } else {
      console.log(
        "[reduce] book outline did not parse — chapters skipped (rerun with --only book)"
      );
    }
  }

  // 7. TOGAF SAD — prepared for a human-launched swarm run (ADR-001).
  if (want("togaf")) {
    fs.writeFileSync(
      outDir("TOGAF-RUN.md"),
      [
        "# TOGAF SAD over the LONGVIEW graph",
        "",
        "The knowledge graph in this workspace now contains the session-card corpus.",
        "Run the existing 6-task SAD swarm against it (human-launched per ADR-001):",
        "",
        "```powershell",
        "cd " + path.join("runtime"),
        `python benny_cli.py run manifests/templates/togaf_sad_report_swarm.json --json ^`,
        `  --var workspace=${config.WORKSPACE} ^`,
        `  --var topic="The binary16 application estate (LONGVIEW synthesis)" ^`,
        `  --var model=${config.LONGVIEW_MODEL} ^`,
        `  --var output_file=data_out/TOGAF_SAD_binary16.md`,
        "```",
        "",
        "The swarm's baseline_extraction step queries this workspace's graph, so the",
        "SAD baseline is the synthesized estate, not a single repo. Run appears in",
        "Mission Control / activity feed like any other runtime run."
      ].join("\n")
    );
    console.log("[reduce] togaf → data_out/TOGAF-RUN.md (human-launched)");
  }
  writeStatus({ phase: "reduce_done", deliverables_at: workspaceDir("data_out") });
}

// --------------------------------------------------------------------- code
// AST/code-graph feed (ADR-005 horizontal mechanism, code half): junction the
// repo into the workspace src/, then run the existing declarative enrichment
// manifest (Tree-Sitter scan → code graph → CORRELATES_WITH links to the
// knowledge concepts). Reuses benny enrich end to end.
async function runCode() {
  const srcRoot = workspaceDir("src");
  const target = path.join(srcRoot, "prime-silo");
  fs.mkdirSync(srcRoot, { recursive: true });
  // T-050 F6g: scan the code this run is about (LONGVIEW_CODE_SRC, else this repo), and
  // re-point a link left by an earlier run — it pointed at the OneDrive tree since 11-17.
  const codeSrc = desiredCodeSrc(process.env, projectRoot);
  const link = ensureJunction(target, codeSrc);
  if (!link.ok) {
    console.log(
      `[code] code source link failed (${link.reason || link.action}) — ${target} → ${codeSrc}`
    );
    appendLedger({
      phase: "code",
      ok: false,
      error: `code source link: ${link.reason || link.action}`
    });
    process.exitCode = 1; // the pipeline's stage gate must see this as a failure
    return;
  }
  console.log(
    `[code] code source: ${target} → ${codeSrc} (${link.action}${link.previous ? `, was ${link.previous}` : ""})`
  );
  appendLedger({
    phase: "code",
    event: "code_source",
    target: codeSrc,
    action: link.action,
    previous: link.previous || null
  });
  // T-059b: the Takeout spine tree joins the SAME scan (one snapshot) through <ws>/src/takeout.
  // Opt-in: LONGVIEW_TAKEOUT_SPINE = an audience root (spine\<export>\private|public). A private
  // tree never links into a public workspace.
  const spineRoot = process.env.LONGVIEW_TAKEOUT_SPINE;
  if (spineRoot) {
    let l0 = null;
    try {
      l0 = JSON.parse(fs.readFileSync(path.join(spineRoot, "MANIFEST.json"), "utf8"));
    } catch {
      /* checked below */
    }
    const bad =
      !l0 || l0.schema !== "takeout.spine/1"
        ? "not a takeout.spine/1 root"
        : l0.audience === "private" && /public/i.test(config.WORKSPACE)
          ? "a private tree cannot join a public workspace"
          : null;
    const tl = bad
      ? { ok: false, reason: bad }
      : ensureJunction(path.join(srcRoot, "takeout"), path.resolve(spineRoot));
    if (!tl.ok) {
      console.log(`[code] takeout spine link failed (${tl.reason || tl.action})`);
      appendLedger({
        phase: "code",
        ok: false,
        error: `takeout spine link: ${tl.reason || tl.action}`
      });
      process.exitCode = 1;
      return;
    }
    console.log(
      `[code] takeout spine: src/takeout → ${l0.audience} tree ${l0.export_id} (${tl.action})`
    );
    appendLedger({
      phase: "code",
      event: "takeout_spine",
      audience: l0.audience,
      export_id: l0.export_id,
      action: tl.action
    });
  }
  writeStatus({ phase: "code" });
  const started = Date.now();
  console.log("[code] benny enrich (Tree-Sitter scan → code graph → correlate)…");
  // The bundled runtime python (same one the SAD uses) — the PATH python has
  // no benny deps (C0: died on "No module named 'pydantic'" in 0.0 min).
  // runtimeEnv forces UTF-8 stdio (braille spinners crash cp1252) and puts the
  // bundle's site-packages on PYTHONPATH; subprocessEnv adds the repo .env.
  const runtimeDir = path.join(projectRoot, "runtime");
  const rp = runtimePython();
  // T-050: code tasks only (F1), and one time owner (F2): benny_cli's progress-aware waits
  // decide "stuck"; the backstop below is always later than their cap (C2 was killed at a
  // fixed 60 min while the CLI was correctly following a server task with a 6 h cap).
  const childEnv = runtimeEnv(runtimeDir, rp, subprocessEnv());
  const backstopMs = codePhaseBackstopMs(childEnv);
  console.log(
    `[code] skipping ${CODE_PHASE_SKIP_TASKS.join(", ")} (graph phase indexed the cards); backstop ${(backstopMs / 3600000).toFixed(1)} h, after the inner cap of ${(innerTaskCapS(childEnv) / 3600).toFixed(1)} h`
  );
  const r = spawnSync(rp.py, codeEnrichArgs(config.WORKSPACE), {
    cwd: runtimeDir,
    encoding: "utf8",
    timeout: backstopMs,
    maxBuffer: 64 * 1024 * 1024, // hours of CLI output must not hit the 1 MB default (ENOBUFS)
    env: childEnv
  });
  if (hitBackstop(r)) {
    console.log(
      `[code] BACKSTOP hit after ${((Date.now() - started) / 3600000).toFixed(2)} h: the inner time owner (BENNY_TASK_CAP_S) should have ended this first. This is a bug, not a slow run (T-050).`
    );
    appendLedger({ phase: "code", ok: false, error: "backstop", backstop_ms: backstopMs });
  }
  const ok = r.status === 0;
  const tail = ((r.stdout || "") + (r.stderr || ""))
    .split("\n")
    .filter(Boolean)
    .slice(-4)
    .join(" | ");
  console.log(
    `[code] ${ok ? "ok" : "FAILED"} (${((Date.now() - started) / 1000 / 60).toFixed(1)} min) ${tail.slice(0, 300)}`
  );
  appendLedger({
    phase: "code",
    ok,
    ms: Date.now() - started,
    python: rp.source,
    tail: tail.slice(0, 500)
  });
  if (!ok) process.exitCode = 1;
}

// Graph enrichment (ADR-005 horizontal mechanism, knowledge half): after the
// corpus is ingested + woven, connect the per-document concept islands into a
// cross-session web — persist embeddings, canonical-merge near-duplicate concepts
// (so a recurring idea becomes one node sized by merge_count), add cross-document
// similarity links, promote typed relations, and re-cluster into named themes.
// Reuses `benny enrich-graph` end to end (fast: reuses persisted embeddings).
async function runEnrichGraph() {
  writeStatus({ phase: "enrich" });
  const started = Date.now();
  console.log("[enrich] benny enrich-graph (merge → cross-doc links → rel_class → themes)…");
  console.log(`[enrich] live stage detail: ${workspaceDir("longview", "enrich_progress.json")}`);
  // Streamed (not spawnSync-buffered) so stage progress reaches the console —
  // and the dashboard — while the run is live instead of one blob at the end.
  const runtimeDir = path.join(projectRoot, "runtime");
  const rp = runtimePython(); // same python as code + sad (see runCode)
  // LONGVIEW_ENRICH_STAGES (comma list) narrows enrich-graph to a subset of its stages.
  // C1 (2026-11-23): the aggressive code↔docs correlation would embed ~500k code symbols
  // with no progress ticks (days; the stall watchdog kills it), so a cycle can pin the
  // feasible stages and carry correlation explicitly instead of failing the phase.
  const stages = String(envValue("LONGVIEW_ENRICH_STAGES") || "").trim();
  if (stages) console.log(`[enrich] stages pinned by LONGVIEW_ENRICH_STAGES: ${stages}`);
  const { ok, tail } = await new Promise((resolve) => {
    const child = spawn(
      rp.py,
      [
        "benny_cli.py",
        "enrich-graph",
        "--workspace",
        config.WORKSPACE,
        "--apply",
        "--model",
        config.INGEST_MODEL,
        ...(stages ? ["--stages", stages] : [])
      ],
      {
        cwd: runtimeDir,
        // Same cp1252 guard + bundle site-packages as runCode. subprocessEnv
        // layers the repo .env under the real environment — the python side
        // needs BENNY_LMSTUDIO_ENDPOINTS / BENNY_EMBED_MODEL for its LLM calls.
        env: runtimeEnv(runtimeDir, rp, subprocessEnv())
      }
    );
    const lines = [];
    const onData = (buf) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        lines.push(line);
        console.log(`[enrich] | ${line.slice(0, 300)}`);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    // STALL watchdog, not a wall clock: a healthy first run legitimately takes
    // 50+ min (fresh embeddings + up to 60 named themes), while a wedged LLM
    // host produces silence. The python side now enforces per-call deadlines
    // (BENNY_EMBED_TIMEOUT_S / BENNY_COMMUNITY_NAME_TIMEOUT_S), so "no progress
    // written for stallMs" is the real death signal. An absolute cap remains as
    // a backstop against pathological loops.
    const stallMs = Number(envValue("LONGVIEW_ENRICH_STALL_MS")) || 900000; // 15 min
    const capMs = Number(envValue("LONGVIEW_ENRICH_TIMEOUT_MS")) || 21600000; // 6 h
    const progressPath = workspaceDir("longview", "enrich_progress.json");
    const startedAt = Date.now();
    const watchdog = setInterval(() => {
      let lastWrite = startedAt;
      try {
        lastWrite = fs.statSync(progressPath).mtimeMs;
      } catch {
        /* not written yet — measure from spawn */
      }
      const stalled = Date.now() - Math.max(lastWrite, startedAt) > stallMs;
      const capped = Date.now() - startedAt > capMs;
      if (stalled || capped) {
        console.log(
          stalled
            ? `[enrich] STALLED — no progress written for ${Math.round(stallMs / 60000)} min, killing subprocess`
            : `[enrich] CAP — exceeded ${Math.round(capMs / 3600000)}h absolute backstop, killing subprocess`
        );
        child.kill();
      }
    }, 60000);
    child.on("close", (code) => {
      clearInterval(watchdog);
      resolve({ ok: code === 0, tail: lines.slice(-4).join(" | ") });
    });
    child.on("error", (e) => {
      clearInterval(watchdog);
      resolve({ ok: false, tail: String(e) });
    });
  });
  console.log(
    `[enrich] ${ok ? "ok" : "FAILED"} (${((Date.now() - started) / 1000 / 60).toFixed(1)} min) ${tail.slice(0, 300)}`
  );
  appendLedger({
    phase: "enrich",
    ok,
    ms: Date.now() - started,
    python: rp.source,
    tail: tail.slice(0, 500)
  });
  if (!ok) process.exitCode = 1;
}

// -------------------------------------------------------------------- review
// Post-graph session review (the "greater than the sum" pass, ADR-005). Runs
// after enrich, so the concept graph + cross-document links + themes exist. For
// each session card it pulls the session's concepts and their graph neighbours
// (concepts from OTHER sessions that connect to it) and writes a graph-grounded
// review note collating the session's contribution in the context of the corpus.
async function runReview({ limitOverride = null } = {}) {
  const reviewsDir = workspaceDir("data_out", "reviews");
  fs.mkdirSync(reviewsDir, { recursive: true });
  const system = prompt("session_review");
  const cardsDir = stateDir("cards");
  let cardFiles = [];
  try {
    cardFiles = fs
      .readdirSync(cardsDir)
      .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"))
      .sort();
  } catch {
    cardFiles = [];
  }
  const limit = limitOverride ?? (Number(opt("limit", 0)) || Infinity);
  let done = 0,
    skipped = 0,
    processed = 0;

  for (const cf of cardFiles) {
    if (processed >= limit || interrupted) break;
    const sid = cf.replace(/\.json$/, "");
    const notePath = path.join(reviewsDir, `${sid}.md`);
    if (!flag("force") && fs.existsSync(notePath)) {
      skipped++;
      continue;
    }
    let card;
    try {
      card = JSON.parse(fs.readFileSync(path.join(cardsDir, cf), "utf8"));
    } catch {
      continue;
    }
    processed++;
    const anchors = uniqCap([...(card.concepts || []), ...(card.capabilities || [])], 6);
    const related = [];
    for (const a of anchors.slice(0, 4)) {
      if (interrupted) break;
      for (const n of await graphNeighbors(a, 6)) if (!anchors.includes(n)) related.push(n);
    }
    const relatedUniq = uniqCap(related, 20);
    const user = [
      `## Session card`,
      `project: ${card.project}`,
      `intent: ${card.intent}`,
      card.decisions?.length ? `decisions: ${card.decisions.join("; ")}` : "",
      card.outcomes?.length ? `outcomes: ${card.outcomes.join("; ")}` : "",
      card.failures?.length ? `failures: ${card.failures.join("; ")}` : "",
      `\n## This session's concepts`,
      anchors.join(", ") || "(none)",
      `\n## Related concepts from other sessions (graph)`,
      relatedUniq.join(", ") || "(none found)"
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, config.REVIEW_INPUT_CHARS);

    const started = Date.now();
    let note = "";
    try {
      const res = await chat({
        system,
        user,
        maxTokens: config.REVIEW_MAX_TOKENS,
        json: false,
        temperature: 0.35
      });
      note = (res.content || "").trim();
    } catch (e) {
      note = "";
    }
    if (note.length > 40) {
      fs.writeFileSync(notePath, `# Review: ${card.project} — ${sid8(sid)}\n\n${note}\n`);
      appendLedger({
        phase: "review",
        session_id: sid,
        status: "ok",
        ms: Date.now() - started,
        anchors,
        related_concepts: relatedUniq.slice(0, 12)
      });
      done++;
      console.log(`[review] ok  ${sid8(sid)} ${card.project}`);
    } else {
      appendLedger({
        phase: "review",
        session_id: sid,
        status: "failed",
        ms: Date.now() - started
      });
      console.log(`[review] FAIL ${sid8(sid)}`);
    }
    writeStatus({ phase: "review", reviews_done: done });
  }
  console.log(`[review] done: ok=${done} skipped=${skipped}`);

  // Make the review notes retrievable: stage into data_in and ingest as vectors
  // (no deep synthesis — the collation prose doesn't need re-conceptualising).
  // opus sections and weave loops then surface them via evidenceFor()/ragQuery.
  try {
    const ingestedPath = stateDir("rollups", "reviews_ingested.json");
    let ingested = [];
    try {
      ingested = JSON.parse(fs.readFileSync(ingestedPath, "utf8"));
    } catch {
      /* first run */
    }
    const ingestedSet = new Set(ingested);
    const pending = [];
    for (const f of fs
      .readdirSync(reviewsDir)
      .filter((x) => x.endsWith(".md"))
      .sort()) {
      const name = `longview_review_${sid8(f.replace(/\.md$/, ""))}.md`;
      if (ingestedSet.has(name)) continue;
      fs.writeFileSync(
        workspaceDir("data_in", name),
        fs.readFileSync(path.join(reviewsDir, f), "utf8")
      );
      pending.push(name);
    }
    if (pending.length && !interrupted) {
      console.log(`[review] ingesting ${pending.length} review notes (vectors)…`);
      const verdict = await ingestBatch(pending, { deepSynthesis: false });
      if (verdict.ok) {
        for (const n of pending) ingestedSet.add(n);
        fs.writeFileSync(ingestedPath, JSON.stringify([...ingestedSet], null, 2));
      }
      appendLedger({
        phase: "review",
        action: "ingest_reviews",
        ok: verdict.ok,
        files: pending.length
      });
    }
  } catch (e) {
    appendLedger({
      phase: "review",
      action: "ingest_reviews",
      ok: false,
      error: String(e.message)
    });
  }
}

// -------------------------------------------------------------------- weave
// Discovery loops (the request: "loops of discovery… cross reference and
// discovery through the graph and the text"). Each loop: ask the model what
// is under-explored → answer each question from retrieval (chunks + graph
// concepts) → write a cited discovery note → ingest the note back, so the
// next loop (and every deliverable) stands on a richer corpus.
async function runWeave({ loops = null, questionsPerLoop = null } = {}) {
  const nLoops = loops ?? Number(opt("loops", 2));
  const nQuestions = questionsPerLoop ?? Number(opt("questions", 4));
  const discoveryDir = workspaceDir("data_out", "discovery");
  fs.mkdirSync(discoveryDir, { recursive: true });
  const outDir = workspaceDir("data_out");
  const themes = fs.existsSync(path.join(outDir, "THEMES.md"))
    ? fs.readFileSync(path.join(outDir, "THEMES.md"), "utf8")
    : "";

  for (let loop = 1; loop <= nLoops; loop++) {
    if (interrupted) break;
    const existingNotes = fs
      .readdirSync(discoveryDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => "- " + f.replace(/\.md$/, "").replace(/_/g, " "));
    const concepts = await graphCatalog(25);
    // Capability rollup as extra grounding — on a first full pass THEMES.md
    // doesn't exist yet (reduce writes it), so without this the question
    // generator has only the concept list to anchor on.
    const capsPath = stateDir("rollups", "capabilities.json");
    const capsSlice = fs.existsSync(capsPath)
      ? fs.readFileSync(capsPath, "utf8").slice(0, 2500)
      : "";
    writeStatus({ phase: "weave", weave_loop: loop, weave_loops_total: nLoops });
    console.log(`[weave] loop ${loop}/${nLoops}: generating ${nQuestions} discovery questions…`);
    // Two attempts — local JSON mode sometimes wraps in prose or truncates.
    let qs = [];
    for (let attempt = 0; attempt < 2 && qs.length === 0; attempt++) {
      const started = Date.now();
      const res = await chat({
        system: prompt("discovery_questions"),
        user: [
          `Generate exactly ${nQuestions} questions. Ground every question in the concrete concepts/capabilities below — never invent placeholder names like "Project A" or "Technology X".`,
          themes ? `## Current themes\n${themes.slice(0, 4000)}` : "",
          concepts.length ? `## Top graph concepts\n${concepts.join(", ")}` : "",
          capsSlice ? `## Capability rollup (JSON)\n${capsSlice}` : "",
          existingNotes.length
            ? `## Notes already written\n${existingNotes.join("\n").slice(0, 1500)}`
            : "",
          attempt > 0 ? "Your previous answer was not valid JSON. Return ONLY the JSON object." : ""
        ]
          .filter(Boolean)
          .join("\n\n"),
        maxTokens: 900,
        json: true,
        temperature: attempt === 0 ? 0.6 : 0.3
      });
      qs = lastBalancedJson(res.content)?.questions || [];
      appendLedger({
        phase: "weave",
        artifact: `loop${loop}:questions`,
        ms: Date.now() - started,
        attempt,
        count: qs.length
      });
      if (!qs.length)
        console.log(
          `[weave] loop ${loop} attempt ${attempt + 1}: no questions parsed — head: ${res.content.slice(0, 100).replace(/\s+/g, " ")}`
        );
    }
    if (!qs.length) {
      console.log(`[weave] loop ${loop}: questions failed twice — stopping weave`);
      break;
    }

    const noteFiles = [];
    for (const [i, q] of qs.entries()) {
      if (interrupted) break;
      const noteName = `loop${loop}_q${i + 1}.md`;
      const notePath = path.join(discoveryDir, noteName);
      if (fs.existsSync(notePath)) continue;
      const t0 = Date.now();
      const evidence = await evidenceFor(q.question, { topK: 6, budget: 4200 });
      const note = await chat({
        system: prompt("discovery_note"),
        user: `## Question\n${q.question}\n\n## Why it matters\n${q.why || ""}\n\n## Retrieved evidence\n${evidence}`,
        maxTokens: 1100,
        temperature: 0.4
      });
      const noteText = (note.content || "").trim();
      if (noteText.length < 40) {
        // An empty/near-empty reply must NOT hit disk: the existsSync resume
        // check above would then block the retry forever (four 0-byte notes
        // shipped this way on 2026-07-14).
        appendLedger({
          phase: "weave",
          artifact: `loop${loop}:note${i + 1}`,
          ok: false,
          error: `empty note (${noteText.length} chars)`
        });
        console.log(
          `[weave] loop ${loop} note ${i + 1}/${qs.length}: EMPTY reply — skipped (will retry on re-run)`
        );
        continue;
      }
      fs.writeFileSync(notePath, noteText);
      noteFiles.push(noteName);
      appendLedger({
        phase: "weave",
        artifact: `loop${loop}:note${i + 1}`,
        ms: Date.now() - t0,
        prompt_tokens: note.prompt_tokens,
        completion_tokens: note.completion_tokens
      });
      console.log(`[weave] loop ${loop} note ${i + 1}/${qs.length}: ${q.question.slice(0, 70)}…`);
    }

    // Feed the notes back into the corpus so the NEXT loop (and opus retrieval)
    // can stand on them. Vectors are what retrieval needs; graph synthesis of
    // notes rides the same ingestBatch discipline.
    for (const name of noteFiles) {
      const stagedName = `longview_note_${name}`;
      fs.copyFileSync(path.join(discoveryDir, name), workspaceDir("data_in", stagedName));
      // Vectors only: notes exist for retrieval, and a deep-synthesis ingest
      // pays the full ~40-min clustering pass PER NOTE at this graph size.
      const verdict = await ingestBatch([stagedName], { deepSynthesis: false });
      appendLedger({
        phase: "weave",
        action: "ingest",
        file: stagedName,
        ok: verdict.ok,
        run_id: verdict.runId
      });
      console.log(
        `[weave] ingest ${stagedName}: ${verdict.ok ? "ok" : "FAILED (" + verdict.error + ")"}`
      );
      if (interrupted) break;
    }
  }
  writeStatus({ phase: "weave_done" });
}

// ---------------------------------------------------------------------- pdf
function runPdfPhase() {
  // Same configurable output subdir as opus (config.OPUS_DIR).
  const opusSeg = config.OPUS_DIR.split("/");
  const bookMd = workspaceDir("data_out", ...opusSeg, "THE-AI-VAMPIRE.md");
  if (!fs.existsSync(bookMd)) {
    console.log(
      `[pdf] no assembled book at data_out/${config.OPUS_DIR}/THE-AI-VAMPIRE.md — run the opus phase first`
    );
    appendLedger({ phase: "pdf", ok: false, error: "no assembled book" });
    process.exitCode = 1;
    return;
  }
  // Same fence defects as the SAD (C0 book: 4 sections wrapped in ```markdown
  // printed as code). Repair at the print seam; raw kept in .raw.md.
  const rep = repairFileInPlace(bookMd);
  if (rep.fixes.length) {
    console.log(
      `[pdf] fence repair: ${fmtKinds(rep.byKind)} (raw kept: ${path.basename(rep.rawPath)})`
    );
    appendLedger({ phase: "pdf", artifact: "md_repair", ok: true, fixes: rep.byKind });
  }
  const md = rep.md;
  const htmlPath = workspaceDir("data_out", ...opusSeg, "THE-AI-VAMPIRE.html");
  fs.writeFileSync(htmlPath, mdToHtml(md, { title: "The AI Vampire" }));
  const pdfPath = workspaceDir("data_out", ...opusSeg, "THE-AI-VAMPIRE.pdf");
  const r = htmlToPdf(htmlPath, pdfPath);
  appendLedger({ phase: "pdf", ok: r.ok, bytes: r.bytes, error: r.error });
  console.log(
    r.ok
      ? `[pdf] ${pdfPath} (${(r.bytes / 1024 / 1024).toFixed(1)} MB via ${r.browser})`
      : `[pdf] FAILED — ${r.error} (HTML is at ${htmlPath})`
  );
  writeStatus({ phase: "pdf_done", pdf: r.ok ? pdfPath : null });
  if (!r.ok) process.exitCode = 1;
}

// -------------------------------------------------------------------- sad
// The CANONICAL TOGAF SAD flow for the flywheel is TOGAF EPIC v7:
// runtime/scripts/togaf_epic_v7.py — recursive index-planned, reference-grounded
// (deterministic diagrams-as-code from the code+knowledge graph + ICONIX
// robustness + an evidence-cited recursive narrative → TOGAF_EPIC_V7_SAD_binary16.
// It needs the LM host (gemma via BENNY_LMSTUDIO_ENDPOINTS) + Neo4j up. This phase
// shells out to it so `longview sad` / `longview all` always drive that ONE flow —
// do NOT reintroduce a parallel SAD generator (that was the confusion we removed).
function runSad() {
  const runtimeDir = path.join(projectRoot, "runtime");
  const gen = sadGenerator(); // the ROLE picks the method (lib/edition.mjs); champion V8.1 runs a V7 base first (T-068)
  const script = path.join("scripts", gen.script);
  if (!fs.existsSync(path.join(runtimeDir, script))) {
    console.log(`[sad] canonical flow missing: runtime/${script}`);
    appendLedger({ phase: "sad", flow: gen.flow, exit: null, error: "canonical flow missing" });
    process.exitCode = 1;
    return;
  }
  // Bundled runtime python carries the benny deps (fastapi/neo4j/litellm) with no
  // dev install; override via PRIME_SILO_RUNTIME_PY / PRIME_SILO_RUNTIME_BUNDLE.
  // One resolver for code/enrich/sad (lib/runtime_py.mjs).
  const rp = runtimePython();
  const py = rp.py;
  const env = runtimeEnv(runtimeDir, rp, process.env, {
    BENNY_LMSTUDIO_ENDPOINTS: process.env.BENNY_LMSTUDIO_ENDPOINTS || "http://127.0.0.1:1234/v1"
  });
  // Prereq: refresh the CODE graph (CodeEntity+CODE_REL) so the ICONIX robustness
  // section grounds on real code, not an empty graph. Pure Tree-sitter (CPU), and
  // idempotent (clears the prior snapshot first → no duplicate-symbol poison).
  // Skip with --no-code-scan (e.g. a --resume rebuild that only re-weaves prose).
  if (!flag("no-code-scan")) {
    const scan = path.join("scripts", "code_graph_scan.py");
    if (fs.existsSync(path.join(runtimeDir, scan))) {
      console.log(`[sad] refreshing code graph → runtime/${scan} --workspace ${config.WORKSPACE}`);
      const cs = spawnSync(py, [scan, "--workspace", config.WORKSPACE], {
        cwd: runtimeDir,
        env,
        stdio: "inherit"
      });
      appendLedger({
        phase: "sad",
        artifact: "code_scan",
        ok: cs.status === 0,
        exit: cs.status ?? null
      });
      if (cs.status !== 0)
        console.log(
          `[sad] WARN code_graph_scan exit=${cs.status} — robustness may be thin (Neo4j up? src present?)`
        );
    } else {
      console.log(`[sad] WARN ${scan} missing — robustness will be thin without a code graph`);
    }
  }
  // T-068: the champion V8.1 reads THIS run's inputs — rebuild the V7 base, then seed V8 from it.
  if (gen.chain && !runSadChain(gen.chain, py, runtimeDir, env)) {
    writeStatus({ phase: "sad_failed", flow: gen.flow, exit: 1 });
    process.exitCode = 1;
    return;
  }
  console.log(
    `[sad] ${gen.label} (${gen.role}) → runtime/${script} --workspace ${config.WORKSPACE}`
  );
  const args = ["--workspace", config.WORKSPACE, ...gen.args];
  if (flag("resume")) args.push("--resume");
  const sadStart = Date.now();
  const r = spawnSync(py, [script, ...args], { cwd: runtimeDir, env, stdio: "inherit" });
  appendLedger({
    phase: "sad",
    artifact: "v7",
    exit: r.status ?? null,
    error: r.error ? String(r.error) : null
  });
  // Feedback loop at the seam where model prose became the document: if v7 got
  // as far as assembling the SAD in THIS run, repair its fences, re-print, fall
  // back on diagrams that still fail, re-check. Only then is the phase judged.
  const { mdPath, pdfPath } = sadPaths();
  const assembled = fs.existsSync(mdPath) && fs.statSync(mdPath).mtimeMs >= sadStart - 2000;
  const repair = assembled
    ? repairAndPrintSad(mdPath, pdfPath, runtimeDir, r.status ?? null)
    : null;
  if (repair?.ran ? repair.ok : r.status === 0) runSadShort();
  const finalExit = repair?.ran ? (repair.ok ? 0 : 1) : (r.status ?? null);
  appendLedger({
    phase: "sad",
    flow: gen.flow,
    exit: finalExit,
    v7_exit: r.status ?? null,
    repaired: repair?.fixes?.length || 0,
    fallback: repair?.fallback?.length || 0,
    error: r.error ? String(r.error) : repair?.ran && !repair.ok ? repair.problem : null
  });
  if (finalExit === 0) {
    console.log(
      `[sad] ${gen.base} written to data_out${repair?.ran ? " (after fence repair: see the ledger md_repair entry)" : ""}`
    );
    writeStatus({
      phase: "sad_done",
      flow: gen.flow,
      sad: `data_out/${gen.base}.pdf`
    });
  } else {
    console.log(
      `[sad] ${gen.flow} exit=${finalExit} — ${repair?.ran ? repair.problem : "see the FAILED line above (LM host, Neo4j, or the PDF diagram gate)"}; re-run 'longview sad' when the eGPU is free, or 'longview sad-pdf' to repair + re-print without the LLM.`
    );
    writeStatus({ phase: "sad_failed", flow: gen.flow, exit: finalExit });
    process.exitCode = 1; // was swallowed: the pipeline printed ✓ on a failed SAD (C0)
  }
}

// T-068: the champion SAD's base step + fresh seed. Returns false (phase fails) when the V7 base
// does not finish; never deletes — a stale V8 state is MOVED into the evidence history.
function runSadChain(chain, py, runtimeDir, env) {
  const { pre, freshSeed } = chain;
  const preArgs = ["--workspace", config.WORKSPACE, ...pre.args];
  if (flag("resume")) preArgs.push("--resume");
  console.log(`[sad] champion base: runtime/scripts/${pre.script} ${preArgs.join(" ")}`);
  const r = spawnSync(py, [path.join("scripts", pre.script), ...preArgs], {
    cwd: runtimeDir,
    env,
    stdio: "inherit"
  });
  appendLedger({
    phase: "sad",
    artifact: "champion_base",
    script: pre.script,
    exit: r.status ?? null
  });
  if (r.status !== 0) {
    console.log(`[sad] champion base ${pre.script} exit=${r.status} — the V8.1 SAD is not started`);
    return false;
  }
  const mv = moveStaleSeed(workspaceDir("data_out"), { pre, freshSeed });
  if (mv.moved) {
    console.log(`[sad] older V8 state moved aside → ${mv.to}; V8 seeds from the fresh V7`);
    appendLedger({ phase: "sad", artifact: "v8_state_moved", to: mv.to });
  } else {
    console.log("[sad] V8 state kept (none, or already seeded from this V7)");
  }
  return true;
}

const sadPaths = () => {
  const mdPath = workspaceDir("data_out", `${sadGenerator().base}.md`);
  return { mdPath, pdfPath: mdPath.replace(/\.md$/, ".pdf") };
};

// One print through the SAD's own PDF gate; returns its JSON verdict.
function printSad(mdPath, pdfPath, runtimeDir) {
  const p = spawnSync(
    process.execPath,
    [path.join(runtimeDir, "scripts", "togaf_epic_pdf.mjs"), mdPath, pdfPath],
    { encoding: "utf8", timeout: 1800000, maxBuffer: 16 * 1024 * 1024 }
  );
  try {
    return JSON.parse((p.stdout || "").trim().split(/\r?\n/).pop());
  } catch {
    return {
      ok: false,
      error: ((p.stderr || "") + (p.stdout || "")).slice(-300) || `exit ${p.status}`
    };
  }
}

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const fmtKinds = (byKind) =>
  Object.entries(byKind)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");

// Fence repair of a deliverable in place, for documents with no render gate of
// their own (the book). Keeps the model's text in <name>.raw.md and records the
// repair in <name>.repair.json; recognises its own earlier output by hash, so a
// re-run repairs the raw text again instead of mistaking repaired text for raw.
function repairFileInPlace(mdPath) {
  const current = fs.readFileSync(mdPath, "utf8");
  const rawPath = mdPath.replace(/\.md$/, ".raw.md");
  const markPath = mdPath.replace(/\.md$/, ".repair.json");
  let mark = null;
  try {
    mark = JSON.parse(fs.readFileSync(markPath, "utf8"));
  } catch {
    /* first repair of this document */
  }
  const ours = mark && mark.repaired_sha1 === sha1(current) && fs.existsSync(rawPath);
  const raw = ours ? fs.readFileSync(rawPath, "utf8") : current;
  const { md, fixes } = repairMarkdown(raw);
  const byKind = {};
  for (const f of fixes) byKind[f.kind] = (byKind[f.kind] || 0) + 1;
  if (fixes.length) {
    if (!ours) fs.writeFileSync(rawPath, raw);
    fs.writeFileSync(mdPath, md);
    fs.writeFileSync(
      markPath,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          raw_sha1: sha1(raw),
          repaired_sha1: sha1(md),
          fixes: byKind,
          fixes_detail: fixes.slice(0, 200)
        },
        null,
        2
      )
    );
  }
  return { md, fixes, byKind, rawPath };
}

// Repair → print → fallback → re-print. The model's text is kept untouched in
// <name>.raw.md; <name>.repair.json records what changed, so a repair can be
// inspected or undone and a second run never mistakes repaired text for raw.
function repairAndPrintSad(mdPath, pdfPath, runtimeDir, v7Exit) {
  const current = fs.readFileSync(mdPath, "utf8");
  const rawPath = mdPath.replace(/\.md$/, ".raw.md");
  const markPath = mdPath.replace(/\.md$/, ".repair.json");
  let mark = null;
  try {
    mark = JSON.parse(fs.readFileSync(markPath, "utf8"));
  } catch {
    /* first repair of this document */
  }
  const ours = mark && mark.repaired_sha1 === sha1(current) && fs.existsSync(rawPath);
  const raw = ours ? fs.readFileSync(rawPath, "utf8") : current;
  const { md: fixed, fixes } = repairMarkdown(raw);
  if (!fixes.length && v7Exit === 0) return { ran: false, ok: true, fixes, fallback: [] };
  if (!ours) fs.writeFileSync(rawPath, raw);
  fs.writeFileSync(mdPath, fixed);
  const byKind = {};
  for (const f of fixes) byKind[f.kind] = (byKind[f.kind] || 0) + 1;
  console.log(
    `[sad] fence repair: ${
      fixes.length
        ? Object.entries(byKind)
            .map(([k, n]) => `${n} ${k}`)
            .join(", ")
        : "none needed"
    } (raw kept: ${path.basename(rawPath)})`
  );
  let res = printSad(mdPath, pdfPath, runtimeDir);
  let fallback = [];
  if (!res.ok && res.svg_error_blocks?.length && res.fence_parity?.ok !== false) {
    fallback = res.svg_error_blocks;
    console.log(
      `[sad] ${fallback.length} diagram(s) still fail to render → printed as labelled source: ${fallback.map((b) => `#${b.index} ${String(b.source_head).slice(0, 40)}`).join("; ")}`
    );
    fs.writeFileSync(
      mdPath,
      fallbackDiagrams(
        fixed,
        fallback.map((b) => b.index)
      )
    );
    res = printSad(mdPath, pdfPath, runtimeDir);
  }
  const finalMd = fs.readFileSync(mdPath, "utf8");
  fs.writeFileSync(
    markPath,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        raw_sha1: sha1(raw),
        repaired_sha1: sha1(finalMd),
        fixes: byKind,
        fixes_detail: fixes.slice(0, 200),
        fallback
      },
      null,
      2
    )
  );
  const problem = res.ok
    ? null
    : res.error ||
      [
        res.fence_parity &&
          !res.fence_parity.ok &&
          `fence parity ${res.fence_parity.html_mermaid_blocks}/${res.fence_parity.md_mermaid_blocks}`,
        res.svg_errors && `${res.svg_errors} diagram error(s)`,
        res.svg_over_tall && `${res.svg_over_tall} over-tall diagram(s)`,
        !res.printed && "PDF not printed"
      ]
        .filter(Boolean)
        .join(", ");
  appendLedger({
    phase: "sad",
    artifact: "md_repair",
    ok: !!res.ok,
    fixes: byKind,
    fallback: fallback.map((b) => b.index),
    pdf_bytes: res.pdf_bytes ?? 0,
    svg_errors: res.svg_errors ?? null,
    fence_parity: res.fence_parity ?? null,
    error: problem
  });
  console.log(
    `[sad] PDF gate after repair: ${res.ok ? "PASS" : `FAIL — ${problem}`} (${((res.pdf_bytes || 0) / 1048576).toFixed(1)} MB)`
  );
  return { ran: true, ok: !!res.ok, fixes, fallback, res, problem };
}

// T-098: facts, spine, tissue, then names, relations and new skill suggestions, from the latest cards.
// No model. A workspace's name says which cards it holds (layers.mjs refuses a mix-up).
function runLayers() {
  const audience = /public/i.test(config.WORKSPACE) ? "public" : "private";
  const step = (script, ...more) => {
    const r = spawnSync(
      process.execPath,
      [
        path.join(projectRoot, "scripts", "longview", script),
        "build",
        "--audience",
        audience,
        ...more
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true }
    );
    try {
      if (r.status === 0) return { ok: true, v: JSON.parse(r.stdout) };
    } catch {
      /* no result line: reported below */
    }
    return { ok: false, error: (r.stderr || "").trim().slice(-300) || `exit ${r.status}` };
  };
  const { eras, why } = loadEras();
  const ids = eras.map((e) => e.era_id).join(",");
  const a = eras.length
    ? step("layers.mjs", "--tissue", ids)
    : { ok: false, error: `no eras: ${why}` };
  appendLedger({
    phase: "layers",
    ok: a.ok,
    facts: a.v?.facts ?? null,
    not_placed: a.v?.not_placed ?? null,
    error: a.error ?? null
  });
  if (!a.ok) {
    console.log(`[layers] FAILED — ${a.error}`);
    return false;
  }
  const b = step("names.mjs", "--era", ids);
  appendLedger({
    phase: "layers",
    artifact: "names",
    ok: b.ok,
    skills: b.v?.skills ?? null,
    concepts: b.v?.concepts ?? null,
    relations: b.v?.relations ?? null,
    suggestions: b.v?.suggestions ?? null,
    error: b.error ?? null
  });
  console.log(
    `[layers] ${a.v.facts} facts` +
      (b.ok
        ? `, ${b.v.relations} relations; ${b.v.suggestions} new skill(s) to look at`
        : `; names FAILED — ${b.error}`)
  );
  return true;
}

// T-094: the short SAD, made from the full one that was just finished (or `longview sad-short`).
function runSadShort() {
  const r = spawnSync(
    process.execPath,
    [path.join(projectRoot, "scripts", "longview", "sad_short.mjs")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024 }
  );
  let v = null;
  try {
    v = JSON.parse(r.stdout.slice(r.stdout.indexOf("\n{") + 1));
  } catch {
    /* it stopped before its result line */
  }
  const ok = r.status === 0 && !!v?.ok;
  const error = ok
    ? null
    : [...(v?.problems || []), v?.pdf && !v.pdf.ok && "PDF not printed"]
        .filter(Boolean)
        .join("; ") || `exit ${r.status}`;
  appendLedger({
    phase: "sad",
    artifact: "short",
    ok,
    texts: v?.texts ?? null,
    written: v?.written ?? null,
    dropped: v?.dropped ?? null,
    pages: v?.pdf?.pages ?? null,
    minutes: v?.minutes ?? null,
    error
  });
  console.log(
    `[sad] short SAD: ${ok ? `${v.pdf?.pages ?? "?"} pages, ${v.written} texts written, ${v.texts - v.written} reused` : `FAILED — ${error}`}`
  );
  return ok;
}

// `longview sad-pdf`: repair + re-print an already-assembled SAD, no LLM, no v7
// re-run. Same loop and ledger entries as the sad phase's tail.
function runSadPdf() {
  const runtimeDir = path.join(projectRoot, "runtime");
  const { mdPath, pdfPath } = sadPaths();
  if (!fs.existsSync(mdPath)) {
    console.log(`[sad-pdf] no assembled SAD at ${mdPath}; run 'longview sad' first`);
    appendLedger({
      phase: "sad",
      flow: sadGenerator().flow,
      exit: null,
      error: "no assembled SAD"
    });
    process.exitCode = 1;
    return;
  }
  const repair = repairAndPrintSad(mdPath, pdfPath, runtimeDir, null);
  appendLedger({
    phase: "sad",
    flow: sadGenerator().flow,
    exit: repair.ok ? 0 : 1,
    v7_exit: null,
    mode: "sad-pdf",
    repaired: repair.fixes.length,
    fallback: repair.fallback.length,
    error: repair.ok ? null : repair.problem
  });
  if (!repair.ok) process.exitCode = 1;
}

// ------------------------------------------------------------ status/report
function runStatus() {
  const s = readStatus();
  if (!s) return console.log("no status yet — run inventory first");
  console.log(JSON.stringify(s, null, 2));
}

function runReport() {
  const ledger = readLedger();
  const maps = [...mapVerdicts().values()];
  const ok = maps.filter((e) => e.status === "ok");
  const failed = maps.filter((e) => e.status === "failed");
  const thin = maps.filter((e) => e.status === "skipped_thin");
  const msArr = ok
    .map((e) => e.ms)
    .filter(Boolean)
    .sort((a, b) => a - b);
  const median = msArr.length ? msArr[Math.floor(msArr.length / 2)] : 0;
  const mean = msArr.length ? msArr.reduce((a, b) => a + b, 0) / msArr.length : 0;
  const tok = (k) => ok.reduce((a, e) => a + (e[k] || 0), 0);
  const estimated = ok.some((e) => e.usage_estimated);
  let total = 0;
  try {
    total = loadInventory().length;
  } catch {
    /* no inventory */
  }
  const remaining = Math.max(0, total - maps.length);
  const reduces = ledger.filter((e) => e.phase === "reduce");
  console.log(
    [
      "LONGVIEW ledger report (every number below comes from the ledger)",
      `  inventory total : ${total || "unknown"}`,
      `  cards ok        : ${ok.length}`,
      `  map failed      : ${failed.length}`,
      `  skipped thin    : ${thin.length}`,
      `  remaining       : ${remaining}`,
      `  per-card median : ${(median / 1000).toFixed(1)}s   mean: ${(mean / 1000).toFixed(1)}s`,
      `  throughput      : ${mean ? (3600000 / mean).toFixed(1) : "?"} cards/hour`,
      `  est. remaining  : ${mean ? ((remaining * mean) / 3600000).toFixed(1) : "?"} hours`,
      `  tokens (map)    : prompt ${tok("prompt_tokens")}, completion ${tok("completion_tokens")}${estimated ? " (some ESTIMATED — server omitted usage)" : ""}`,
      `  reduce artifacts: ${reduces.length}`,
      failed.length ? `  failed sids     : ${failed.map((e) => sid8(e.session_id)).join(", ")}` : ""
    ]
      .filter(Boolean)
      .join("\n")
  );
}

// -------------------------------------------------------------------- delta
async function runDelta() {
  await runInventory();
  runExtractForce(); // extract only missing/changed packs
  const before = [...mapVerdicts().values()].filter((v) => v.status === "ok").length;
  await runMap({ deltaMode: true });
  const after = [...mapVerdicts().values()].filter((v) => v.status === "ok").length;
  const newCards = after - before;
  await runModel();
  if (flag("refresh") || newCards >= config.DELTA_REDUCE_THRESHOLD) {
    console.log(`[delta] ${newCards} new cards → re-running reduce`);
    await runReduce();
  } else {
    console.log(
      `[delta] ${newCards} new cards (< ${config.DELTA_REDUCE_THRESHOLD}) — reduce skipped; use --refresh to force`
    );
  }
}

// Delta extract: rebuild packs for sessions newer than their existing pack.
function runExtractForce() {
  const inventory = loadInventory();
  const sessionById = new Map(listSessions().map((s) => [s.id, s]));
  let done = 0;
  for (const item of inventory) {
    if (interrupted) break;
    const p = evidencePath(item.id);
    if (fs.existsSync(p) && fs.statSync(p).mtimeMs >= (item.timestamp || 0)) continue;
    const session = sessionById.get(item.id);
    if (!session) continue;
    const ev = buildEvidencePack(session);
    fs.writeFileSync(p, ev.pack);
    fs.writeFileSync(
      evidenceMetaPath(item.id),
      JSON.stringify(
        {
          signal_chars: ev.signalChars,
          artifact_names: ev.artifactNames,
          project: ev.project,
          first_ts: ev.firstTs,
          last_ts: ev.lastTs
        },
        null,
        2
      )
    );
    done++;
  }
  console.log(`[extract:delta] rebuilt ${done} packs`);
}

// ----------------------------------------------------------------- manifest
// Declarative mode: the manifest (runtime/manifests/templates/
// longview_synthesis.json) is the definition of record — variables map onto
// config, plan.phases decide what runs. Per ADR-005 §4 the phases are the
// manifest's tasks; the per-session fan-out stays inside the map phase.
function loadManifest() {
  const defaultPath = path.join(
    projectRoot,
    "runtime",
    "manifests",
    "templates",
    "longview_synthesis.json"
  );
  const p = opt("manifest", args[1] && !args[1].startsWith("--") ? args[1] : defaultPath);
  // Packaged installs ship scripts/ but not runtime/ (the runtime is a fetched
  // asset) — fall back to the built-in defaults, which mirror the template.
  let manifest;
  if (fs.existsSync(p)) {
    manifest = JSON.parse(fs.readFileSync(p, "utf8"));
  } else {
    console.log(`[run] manifest not found at ${p} — using built-in defaults (all phases)`);
    manifest = {
      id: "longview_synthesis(builtin-defaults)",
      workspace: config.WORKSPACE,
      variables: {},
      plan: {
        phases: ["inventory", "extract", "map", "model", "reduce"].map((id) => ({
          id,
          enabled: true
        }))
      }
    };
  }
  const v = manifest.variables || {};
  // Precedence: an explicitly-set LONGVIEW_WORKSPACE env wins over the manifest
  // default. Found live: `LONGVIEW_WORKSPACE=longview_v2 … run` silently ran
  // against 'longview' because the manifest hardcodes its workspace — an
  // operator's explicit target must never be overridden by a template default.
  if (manifest.workspace && !process.env.LONGVIEW_WORKSPACE) {
    config.WORKSPACE = manifest.workspace;
  }
  // Same precedence for the model: an explicit LONGVIEW_MODEL / BENNY_DEFAULT_MODEL
  // profile (or the ingest equivalents) wins over the manifest's preconfigured
  // default, so provider/model profiles and eval sweeps drive the run dynamically
  // without editing the template. Manifest value applies only when no profile is set.
  if (v.model && !envValue("LONGVIEW_MODEL") && !envValue("BENNY_DEFAULT_MODEL")) {
    config.LONGVIEW_MODEL = v.model;
  }
  if (v.ingest_model && !envValue("LONGVIEW_INGEST_MODEL") && !envValue("BENNY_DEFAULT_MODEL")) {
    config.INGEST_MODEL = v.ingest_model;
  }
  if (v.evidence_budget_chars) config.EVIDENCE_BUDGET_CHARS = Number(v.evidence_budget_chars);
  if (v.reduce_input_chars) config.REDUCE_INPUT_BUDGET = Number(v.reduce_input_chars);
  if (v.card_max_tokens) config.CARD_MAX_TOKENS = Number(v.card_max_tokens);
  if (v.reduce_max_tokens) config.REDUCE_MAX_TOKENS = Number(v.reduce_max_tokens);
  if (v.thin_session_chars) config.THIN_SESSION_CHARS = Number(v.thin_session_chars);
  if (v.delta_reduce_threshold) config.DELTA_REDUCE_THRESHOLD = Number(v.delta_reduce_threshold);
  if (v.ingest_batch_size) config.INGEST_BATCH = Number(v.ingest_batch_size);
  if (typeof v.deep_synthesis === "boolean") config.DEEP_SYNTHESIS = v.deep_synthesis;
  return { path: p, manifest };
}

async function runManifest() {
  const { path: manifestPath, manifest } = loadManifest();
  ensureWorkspace(); // the manifest may have switched the workspace
  acquireLock();
  console.log(
    `[run] manifest ${manifest.id} (${path.basename(manifestPath)}) → workspace '${config.WORKSPACE}', model ${config.LONGVIEW_MODEL}`
  );
  if (flag("delta")) {
    await runDelta();
    return;
  }
  const onlyPhase = opt("phase", null);
  const phases = (manifest.plan?.phases || []).filter((ph) =>
    onlyPhase ? ph.id === onlyPhase : ph.enabled !== false
  );
  if (onlyPhase && phases.length === 0) {
    console.error(`[run] phase '${onlyPhase}' not found in manifest`);
    process.exit(2);
  }
  // Enterprise reproducibility: pin this run to an exact configuration. Every
  // deliverable (incl. the book) is then attributable to a commit + model + ctx
  // + budgets via the ledger.
  try {
    let gitCommit = "unknown";
    try {
      gitCommit = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: projectRoot,
        encoding: "utf8"
      }).stdout.trim();
    } catch {
      /* not a checkout */
    }
    let ctx = null;
    try {
      const ro = JSON.parse(
        fs.readFileSync(
          path.join(process.env.USERPROFILE || "", ".cache", "lemonade", "recipe_options.json"),
          "utf8"
        )
      );
      ctx = ro[config.LONGVIEW_MODEL]?.ctx_size ?? null;
    } catch {
      /* lemonade config not readable */
    }
    appendLedger({
      phase: "run",
      action: "run_config",
      git_commit: gitCommit,
      model: config.LONGVIEW_MODEL,
      ingest_model: config.INGEST_MODEL,
      ctx_size: ctx,
      window_chars: config.WINDOW_INPUT_CHARS,
      fragment_max_tokens: config.FRAGMENT_MAX_TOKENS,
      evidence_budget: config.EVIDENCE_BUDGET_CHARS,
      reduce_input: config.REDUCE_INPUT_BUDGET,
      workspace: config.WORKSPACE,
      phases: phases.map((p) => p.id)
    });
  } catch {
    /* the snapshot is best-effort — never blocks the run */
  }
  for (const ph of phases) {
    if (interrupted) break;
    console.log(`[run] phase: ${ph.id}`);
    // Phase isolation: a throwing phase is ledgered and skipped, never fatal —
    // the opus outline throw on the 2026-07-03 run killed the process and took
    // the pdf phase (and the whole book) down with it.
    try {
      if (ph.id === "inventory") await runInventory();
      else if (ph.id === "extract") runExtract();
      else if (ph.id === "map") await runMap({ limitOverride: Number(ph.limit) || Infinity });
      else if (ph.id === "model") await runModel();
      else if (ph.id === "graph") await runGraph();
      else if (ph.id === "code") await runCode();
      else if (ph.id === "enrich") await runEnrichGraph();
      else if (ph.id === "review") await runReview({ limitOverride: Number(ph.limit) || null });
      else if (ph.id === "weave")
        await runWeave({
          loops: Number(ph.loops) || null,
          questionsPerLoop: Number(ph.questions) || null
        });
      else if (ph.id === "reduce")
        await runReduce({
          onlyOverride: Array.isArray(ph.only) && ph.only.length ? ph.only : null,
          skipBookOverride: ph.skip_book === true ? true : null
        });
      else if (ph.id === "opus") await runOpus({ interrupted: () => interrupted });
      else if (ph.id === "pdf") runPdfPhase();
      else console.log(`[run] unknown phase '${ph.id}' — skipped`);
    } catch (e) {
      const error = String((e && e.message) || e);
      appendLedger({ phase: ph.id, action: "phase_error", ok: false, error });
      if (e?.code === "SEARCH_UNAVAILABLE") throw e; // T-080: later phases would print a blind book
      console.log(`[run] phase ${ph.id} FAILED — ${error} (continuing with remaining phases)`);
    }
  }
}

// --------------------------------------------------------------------- main
// "run" locks inside runManifest — after the manifest has set the workspace,
// so the lock lands in the workspace it actually guards.
const MUTATING_COMMANDS = new Set([
  "all",
  "delta",
  "inventory",
  "extract",
  "map",
  "model",
  "graph",
  "code",
  "weave",
  "reduce",
  "opus",
  "pdf",
  "sad",
  "layers"
]);

async function main() {
  ensureWorkspace();
  if (MUTATING_COMMANDS.has(command)) acquireLock();
  switch (command) {
    case "run":
      await runManifest();
      break;
    case "inventory":
      await runInventory();
      break;
    case "extract":
      runExtract();
      break;
    case "map":
      await runMap();
      break;
    case "privacy": {
      // Content-level privacy pre-validation (privacy_gate.mjs) — runs between
      // map and model/graph so personal/CV/PII cards never reach the graph, the
      // vectors, the SAD or the book. Forward mode flags (--gate/--enforce/--report).
      const gate = path.join(__dirname, "privacy_gate.mjs");
      const r = spawnSync(process.execPath, [gate, ...args.slice(1)], { stdio: "inherit" });
      process.exitCode = r.status ?? 0;
      break;
    }
    case "model":
      await runModel();
      break;
    case "graph":
      await runGraph();
      break;
    case "code":
      await runCode();
      break;
    case "enrich":
      await runEnrichGraph();
      break;
    case "review":
      await runReview();
      break;
    case "record": {
      // Benny Record: ordered action timeline + lineage breadcrumbs for a scope
      // (run | card:<sid8> | section:<id> | dossier:<name> | book).
      const { recordFor, lineageFor } = await import("./lib/record.mjs");
      const scope = args[1] && !args[1].startsWith("--") ? args[1] : "run";
      const rec = recordFor(scope);
      const lin = lineageFor(scope);
      if (flag("json")) {
        console.log(JSON.stringify({ record: rec, lineage: lin }, null, 2));
      } else {
        console.log(`[record] ${scope} — ${rec.actions.length} actions`);
        for (const a of rec.actions.slice(-40)) {
          console.log(`  ${a.ts || ""} ${a.caption}${a.tokens ? ` [${a.tokens} tok]` : ""}`);
        }
        console.log(`[lineage] ${lin.nodes.length} nodes:`);
        for (const n of lin.nodes.slice(0, 40)) {
          console.log(
            `  ${"  ".repeat(n.depth)}${n.type}: ${n.label}${n.meta?.log_path ? ` → ${n.meta.log_path}` : ""}`
          );
        }
      }
      break;
    }
    case "weave":
      await runWeave();
      break;
    case "reduce":
      await runReduce();
      break;
    case "opus":
      await runOpus({ interrupted: () => interrupted });
      break;
    case "pdf":
      runPdfPhase();
      break;
    case "sad":
      runSad();
      break;
    case "layers":
      if (!runLayers()) process.exitCode = 1;
      break;
    case "sad-short":
      if (!runSadShort()) process.exitCode = 1;
      break;
    case "sad-pdf":
      runSadPdf();
      break;
    case "all":
      await runInventory();
      runExtract();
      await runMap();
      if (!interrupted) await runModel();
      if (!interrupted) await runReduce();
      if (!interrupted) runSad(); // grounded TOGAF SAD (deterministic, after dossiers)
      break;
    case "delta":
      await runDelta();
      break;
    case "status":
      runStatus();
      break;
    case "report":
      runReport();
      break;
    default:
      console.error(`unknown command '${command}' — see header of this file`);
      process.exit(2);
  }
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
