// EP-Y Y2: the V8 scorecard. Scores an edition (book + SAD) and its cycle against the frozen,
// owner-signed rubric (delivery/rubrics/longview-rubric-v<k>.json). Deterministic: every number
// comes from files on disk; no LLM judges. Plan §6: the loop improves the GENERATOR, never its
// JUDGE — so an unsigned or edited rubric yields DRAFT scores with no recommendation, and a
// rubric change may not ship in the same cycle as a method change.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { foldCarry } from "./carry.mjs";
import { eraOf, sessionIndex, sidOfSource } from "./eras.mjs";
import { judgeBundleStatus } from "./judge_bundle.mjs";

export const SCORE_SCHEMA = "longview.scorecard/1";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const count = (text, re) => (String(text || "").match(re) || []).length;
const cycleNum = (c) => Number(/^C(\d+)$/.exec(c || "")?.[1] ?? NaN);

// ------------------------------------------------------------------ rubric + signature
/**
 * The signed state of a rubric file. signed = a signature file exists, names the owner, carries
 * the owner's words, and its rubric_sha256 equals the rubric's bytes NOW (an edit unsigns it).
 */
export function rubricStatus(rubricFile, { read = (p) => fs.readFileSync(p), exists = fs.existsSync } = {}) {
  if (!exists(rubricFile)) return { ok: false, signed: false, why: "rubric file missing" };
  const bytes = read(rubricFile);
  const rubric = JSON.parse(bytes.toString("utf8"));
  const sha = sha256(bytes);
  const sigFile = rubricFile.replace(/\.json$/, ".signature.json");
  let sig = null;
  if (exists(sigFile))
    try {
      sig = JSON.parse(read(sigFile).toString("utf8"));
    } catch {
      sig = null;
    }
  const why = !sig
    ? "unsigned (no signature file)"
    : sig.signed_by !== "owner" || !String(sig.signed_quote || "").trim()
      ? "signature does not carry the owner's words"
      : sig.rubric_sha256 !== sha
        ? `rubric changed after signing (sha ${sha.slice(0, 12)} ≠ signed ${String(sig.rubric_sha256).slice(0, 12)})`
        : null;
  return { ok: true, rubric, sha256: sha, signed: !why, why, signature: sig };
}

/** The judge never moves with the judged: refuse a rubric change in a cycle that also changed a method. */
export function judgeStable(prev, cur) {
  if (!prev?.rubric_sha256 || !cur?.rubric_sha256) return { ok: true, why: "no previous rubric to compare" };
  const rubricChanged = prev.rubric_sha256 !== cur.rubric_sha256;
  const methodChanged = JSON.stringify(prev.methods || {}) !== JSON.stringify(cur.methods || {});
  if (rubricChanged && methodChanged)
    return { ok: false, why: "the rubric and a method changed in the same cycle — ship one, score, then the other" };
  return { ok: true, why: rubricChanged ? "rubric changed (methods unchanged)" : "rubric unchanged" };
}

// ------------------------------------------------------------------ metrics (pure)
const M = (id, value, pass, detail, extra = {}) => ({ id, value, verdict: pass === null ? "n/a" : pass ? "pass" : "fail", detail, ...extra });
const both = (text, reA, reB) => [count(text, reA), count(text, reB)];
const RE = {
  t480: /\bt480\b/gi,
  optimus: /\boptimus\b/gi,
  dual: /dual[- ]brain|\bantigravity\b|two brains/gi,
  home: /\bhome_code\b|\bhome[- ]code\b|home repository|home repo\b/gi
};

/**
 * ctx: { eras, inventory, quarantined:Set, book:{text, metas[], coverageText}, sad:{text, pdf:boolean},
 *        sadVerdict, carded, carry:{text, cycle}, provenanceAgeH, runMinutes }
 * Any missing piece makes its metrics n/a (never a pass).
 */
export function scoreMetrics(ctx) {
  const out = [];
  const eras = ctx.eras || [];
  const idx = sessionIndex(ctx.inventory || [], eras, ctx.quarantined || new Set());
  // valid = in the inventory, or a real session whose card was set aside as a duplicate copy
  const allSid8 = new Set([...(ctx.inventory || []).map((i) => String(i.id).slice(0, 8)), ...(ctx.supersededSid8 || [])]);
  const q8 = new Set([...(ctx.quarantined || [])].map((s) => String(s).slice(0, 8)));
  const book = ctx.book;
  const sad = ctx.sad;

  if (book) {
    const heads = (book.text.match(/^# Part \d+:.*$/gm) || []).map((h) => h.toLowerCase());
    const inParts = eras.filter((e) => heads.some((h) => h.includes(e.title.toLowerCase().slice(0, 18)) || h.includes(e.era_id.toLowerCase().replace("era-", "era "))));
    out.push(M("B1", `${inParts.length}/${eras.length}`, eras.length ? inParts.length === eras.length : null, `${heads.length} parts`));

    const cited = [...new Set(book.metas.flatMap((m) => (m.cited_sids || []).map((s) => String(s).slice(0, 8))))];
    const erasWithSessions = eras.filter((e) => [...idx.values()].some((v) => v.era === e.era_id)).map((e) => e.era_id);
    const erasCited = new Set(cited.map((s) => idx.get(s)?.era).filter(Boolean));
    const hit = erasWithSessions.filter((e) => erasCited.has(e));
    out.push(M("B2", `${hit.length}/${erasWithSessions.length}`, erasWithSessions.length ? hit.length === erasWithSessions.length : null, `cited eras: ${[...erasCited].sort().join(", ") || "none"}`));

    const [t, o] = both(book.text, RE.t480, RE.optimus);
    out.push(M("B3", `t480 ${t} · optimus ${o}`, t >= 3 && o >= 3, "mentions in book text"));
    const [d, h] = both(book.text, RE.dual, RE.home);
    out.push(M("B4", `dual ${d} · home ${h}`, d >= 3 && h >= 3, "mentions in book text"));

    const valid = cited.filter((s) => allSid8.has(s));
    out.push(M("B5", ctx.carded ? +(valid.length / ctx.carded).toFixed(3) : null, ctx.carded ? valid.length / ctx.carded >= 0.35 : null, `${valid.length} of ${ctx.carded ?? "?"} carded sessions cited`));
    out.push(M("B6", cited.length ? `${valid.length}/${cited.length}` : "0 cited", cited.length ? valid.length === cited.length : false, cited.length ? `${cited.length - valid.length} cited ids exist nowhere in the estate (invented or malformed)` : "no citations at all (0 of 0 is not validity)", { hard: true }));

    const cov = /sections:\s*(\d+)\s*pass gate,\s*(\d+)\s*gate-fail/.exec(book.coverageText || "");
    const gp = cov ? Number(cov[1]) : book.metas.filter((m) => m.gate?.ok !== false).length;
    const gf = cov ? Number(cov[2]) : book.metas.filter((m) => m.gate?.ok === false).length;
    out.push(M("B7", gp + gf ? +(gp / (gp + gf)).toFixed(3) : null, gp + gf ? gp / (gp + gf) >= 0.85 : null, `${gp} pass · ${gf} gate-fail`));
    const zero = book.metas.filter((m) => !(m.cited_sids || []).length).length;
    out.push(M("B8", book.metas.length ? +(zero / book.metas.length).toFixed(3) : null, book.metas.length ? zero / book.metas.length <= 0.03 : null, `${zero} of ${book.metas.length} sections cite nothing`));
  } else for (const id of ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8"]) out.push(M(id, null, null, "no book in this edition", id === "B6" ? { hard: true } : {}));

  if (sad) {
    const v = ctx.sadVerdict || null;
    out.push(M("S1", `${sad.pdf ? "pdf" : "no pdf"} · gate ${v || "?"}`, v ? sad.pdf && (v === "pass" || v === "warn") : null, v ? "sad phase gate from the run record" : "no run record: gate verdict unknown", { hard: true }));
    const q = sad.text.split(/^## Quality gates/m)[1] || "";
    const rows = (q.match(/^\|.*\|\s*$/gm) || []).filter((r) => /\|\s*(OK|BELOW GATE|OK \(retried\))\s*\|\s*$/.test(r));
    const below = rows.filter((r) => /BELOW GATE/.test(r)).length;
    out.push(M("S2", rows.length ? +(below / rows.length).toFixed(3) : null, rows.length ? below / rows.length <= 0.05 : null, `${below} of ${rows.length} written sections below gate`));
    const [t, o] = both(sad.text, RE.t480, RE.optimus);
    out.push(M("S3", `t480 ${t} · optimus ${o}`, t >= 3 && o >= 3, "mentions in SAD text"));
    const eraHeads = new Set((sad.text.match(/^#{2,4} ERA-\d\b/gm) || []).map((h) => h.replace(/^#+ /, "")));
    out.push(M("S4", `${eraHeads.size}/${eras.length}`, eras.length ? eraHeads.size === eras.length : null, "era section headings"));
    const [d, h] = both(sad.text, RE.dual, RE.home);
    out.push(M("S5", `dual ${d} · home ${h}`, d >= 3 && h >= 3, "mentions in SAD text"));
  } else for (const id of ["S1", "S2", "S3", "S4", "S5"]) out.push(M(id, null, null, "no SAD in this edition", id === "S1" ? { hard: true } : {}));

  // P1 — privacy: quarantined ids anywhere in the outputs or citations
  const texts = [book?.text || "", sad?.text || ""].join("\n");
  const citedAll = (book?.metas || []).flatMap((m) => (m.cited_sids || []).map((s) => String(s).slice(0, 8)));
  const leaks = [...q8].filter((s) => new RegExp(`\\b${s}`, "i").test(texts) || citedAll.includes(s));
  out.push(M("P1", leaks.length, book || sad ? leaks.length === 0 : null, leaks.length ? `${leaks.length} quarantined id(s) present (counted, never named)` : "none", { hard: true }));

  // cycle metrics
  out.push(M("C1", ctx.provenanceAgeH ?? null, ctx.provenanceAgeH == null ? null : ctx.provenanceAgeH <= 72, ctx.provenanceAgeH == null ? "no preflight record" : "provenance age at preflight (h)"));
  if (ctx.carry?.cycle) {
    const n = cycleNum(ctx.carry.cycle);
    const { items } = foldCarry(ctx.carry.text || "");
    const rotting = [...items.values()].filter((i) => (i.state === "open" || i.state === "carried") && cycleNum(i.first_cycle) <= n - 2).length;
    out.push(M("C2", rotting, rotting === 0, `${rotting} item(s) open since ${n - 2 >= 0 ? `C${n - 2}` : "—"} or earlier`));
  } else out.push(M("C2", null, null, "no cycle given"));
  out.push(M("C3", ctx.runMinutes ?? null, ctx.runMinutes == null ? null : ctx.runMinutes <= 1440, ctx.runMinutes == null ? "no run record" : "total phase minutes"));

  // eras of cited sessions, for the report (counts only)
  return out;
}

/** The recommendation rule from the rubric. Never a decision: the owner signs promotions. */
export function recommend(champion, challenger, { signed }) {
  // T-047 CTQ-5: a judge edited after the owner signed it scores nothing, so it recommends nothing.
  const tampered = [champion, challenger].find((x) => x?.judge?.verdict === "INVALID_JUDGE_TAMPER");
  if (tampered) return { recommend: false, why: `INVALID_JUDGE_TAMPER: ${tampered.judge.why}` };
  if (!signed) return { recommend: false, why: "DRAFT: the rubric is not signed (or changed since signing) — no recommendation" };
  const byId = (s) => new Map(s.metrics.map((m) => [m.id, m]));
  const a = byId(champion), b = byId(challenger);
  const hardFail = challenger.metrics.filter((m) => m.hard && m.verdict !== "pass").map((m) => m.id);
  if (hardFail.length) return { recommend: false, why: `challenger fails or cannot measure HARD metric(s): ${hardFail.join(", ")}` };
  const rank = { pass: 2, "n/a": 1, fail: 0 };
  const worse = [], better = [];
  for (const [id, mb] of b) {
    const ma = a.get(id);
    if (!ma) continue;
    if (rank[mb.verdict] < rank[ma.verdict]) worse.push(id);
    if (rank[mb.verdict] > rank[ma.verdict]) better.push(id);
  }
  if (worse.length) return { recommend: false, why: `challenger is worse on ${worse.join(", ")}`, better, worse };
  if (!better.length) return { recommend: false, why: "challenger is no better on any metric", better, worse };
  return { recommend: true, why: `better on ${better.join(", ")}, worse on none, all HARD metrics pass — the owner signs the promotion`, better, worse };
}

/** Same inputs or refuse (T-021). */
export function sameInputs(ma, mb) {
  const a = JSON.stringify(ma?.inputs || null), b = JSON.stringify(mb?.inputs || null);
  return a === b ? { ok: true } : { ok: false, why: "the two editions were built from different inputs — not comparable" };
}

// ------------------------------------------------------------------ IO
const readIf = (p, enc = "utf8") => {
  try {
    return fs.readFileSync(p, enc);
  } catch {
    return null;
  }
};
const readJson = (p, d = null) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};

/** Load everything one edition needs to be scored. */
export function loadEdition({ workspace, editionDir, runFiles = [], cycle = null, eras }) {
  const lv = path.join(workspace, "longview");
  const manifest = readJson(path.join(editionDir, "MANIFEST.json"));
  const bookText = readIf(path.join(editionDir, "THE-AI-VAMPIRE.md"));
  const secDir = path.join(editionDir, "sections");
  const metas = fs.existsSync(secDir)
    ? fs.readdirSync(secDir).filter((f) => f.endsWith(".meta.json")).map((f) => readJson(path.join(secDir, f), {}))
    : [];
  const sadMd = fs.existsSync(editionDir) ? fs.readdirSync(editionDir).find((f) => /^TOGAF_EPIC_V\d+_SAD_binary16\.md$/.test(f)) : null;
  const sadText = sadMd ? readIf(path.join(editionDir, sadMd)) : null;
  const runs = runFiles.map((f) => readJson(f)).filter(Boolean);
  const sadPhase = runs.flatMap((r) => r.phases || []).filter((p) => p.id === "sad").pop();
  let provenanceAgeH = null;
  for (const r of runs) {
    const pre = r.preflight?.record ? readJson(r.preflight.record) : null;
    const det = pre?.checks?.find((c) => c.id === "provenance")?.detail || "";
    const m = /([\d.]+) h old/.exec(det);
    if (m) provenanceAgeH = Number(m[1]);
  }
  return {
    manifest,
    ctx: {
      eras,
      inventory: readJson(path.join(lv, "inventory.json"), []),
      supersededSid8: fs.existsSync(path.join(lv, "superseded")) ? fs.readdirSync(path.join(lv, "superseded")).map((f) => f.slice(0, 8)) : [],
      quarantined: new Set((readJson(path.join(lv, "quarantine.json"), {}) || {}).sids || []),
      book: bookText ? { text: bookText, metas, coverageText: readIf(path.join(editionDir, "COVERAGE.md")) } : null,
      sad: sadText ? { text: sadText, pdf: fs.existsSync(path.join(editionDir, sadMd.replace(/\.md$/, ".pdf"))), file: sadMd } : null,
      sadVerdict: sadPhase ? sadPhase.gate?.verdict || (sadPhase.ok ? "pass" : "fail") : null,
      carded: manifest?.inputs?.carded ?? null,
      carry: cycle ? { cycle, text: readIf(path.join(lv, "cycles", "CARRY.jsonl")) || "" } : null,
      provenanceAgeH,
      runMinutes: runs.length ? Math.round(runs.flatMap((r) => r.phases || []).reduce((a, p) => a + (p.ms || 0), 0) / 60000) : null
    }
  };
}

export function scoreEdition({ rubricFile, workspace, editionDir, runFiles = [], cycle = null, eras, now = new Date() }) {
  const rs = rubricStatus(rubricFile);
  if (!rs.ok) throw new Error(rs.why);
  const js = judgeBundleStatus(rubricFile);
  const { manifest, ctx } = loadEdition({ workspace, editionDir, runFiles, cycle, eras });
  const metrics = scoreMetrics(ctx).map((m) => ({ ...m, hard: !!rs.rubric.metrics.find((r) => r.id === m.id)?.hard }));
  return {
    schema: SCORE_SCHEMA,
    at: now.toISOString(),
    status: js.verdict === "INVALID_JUDGE_TAMPER" ? "INVALID_JUDGE_TAMPER" : rs.signed ? "SCORED" : "DRAFT",
    rubric: { file: path.basename(rubricFile), version: rs.rubric.version, sha256: rs.sha256, signed: rs.signed, why: rs.why },
    judge: { judge_bundle_sha256: js.sha256, verdict: js.verdict, signed: js.signed, why: js.why, changed: js.changed || [] },
    edition: { dir: path.relative(workspace, editionDir), name: path.basename(editionDir), role: manifest?.role || "champion", methods: manifest?.methods || null },
    cycle,
    tally: { pass: metrics.filter((m) => m.verdict === "pass").length, fail: metrics.filter((m) => m.verdict === "fail").length, na: metrics.filter((m) => m.verdict === "n/a").length },
    metrics,
    _manifest: manifest
  };
}

export { sha256 as sha256Bytes, sidOfSource, eraOf };
