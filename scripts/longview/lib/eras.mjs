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
