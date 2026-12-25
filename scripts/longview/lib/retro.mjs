// EP-Y Y4 (T-023): the retrospective miner — stage 6 "Learn" of the V8 loop.
//
// Learning comes from what the cycle RECORDED, never from chat: run records (phase verdicts,
// gate warnings, auto-resume wedges, durations), the ledger (per-item failures), the scorecards
// (failing metrics and deltas against the previous cycle) and the carry ledger. Deterministic:
// no LLM, every finding carries evidence pointers, and the same inputs give the same output.
//
// Findings say WHAT happened; candidates say WHAT TO TRY, classed prompt | method | data | code
// (plan §6: one change class per promotion). The miner proposes; it never changes a method,
// a rubric or a promotion — those stay owner-signed.
//
// R31: free text never names a private path or a session id. Gate/ledger messages are
// scrubbed (absolute paths -> <path>, hex runs >= 8 -> <id>) and lintFree() is asserted on
// every string the miner emits.

export const RETRO_SCHEMA = "longview.retro/1";

const ABS_PATH = /(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|mnt|f|c)\/)[^\s"'`)]*/g;
// an id = 8+ hex chars with at least one letter and one digit (a byte count is not an id)
const HEX_ID = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi;
export const scrub = (s, max = 160) =>
  String(s ?? "")
    .replace(ABS_PATH, "<path>")
    .replace(HEX_ID, "<id>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** R31 lint: a string the miner emits may not carry a path or an id. */
export function lintFree(s) {
  const t = String(s ?? "");
  const bad = [];
  if (/[A-Za-z]:[\\/]/.test(t) || /\/Users\//.test(t)) bad.push("absolute path");
  if (new RegExp(HEX_ID.source, "i").test(t)) bad.push("hex id");
  return bad;
}

// Which change class and target a failing rubric metric points at (rubric v1 ids).
export const METRIC_CANDIDATES = {
  B1: { class: "method", target: "book outline: one part per era" },
  B2: { class: "data", target: "book retrieval: reach every era that has sessions" },
  B3: { class: "prompt", target: "book sections: name the machine the work ran on" },
  B4: { class: "prompt", target: "book: dual-brain and home-setup chapters" },
  B5: { class: "method", target: "book retrieval breadth / novelty bias (corpus coverage)" },
  B6: { class: "code", target: "book citation gate (cited ids must exist and be shown)" },
  B7: { class: "prompt", target: "book section prompt vs section gate (gate-fail rate)" },
  B8: { class: "prompt", target: "book sections that cite nothing" },
  S1: { class: "code", target: "SAD print path (PDF gate)" },
  S2: { class: "prompt", target: "SAD section prompts vs section gate" },
  S3: { class: "prompt", target: "SAD: name both machines" },
  S4: { class: "method", target: "SAD era sections" },
  S5: { class: "prompt", target: "SAD: dual-brain and home-setup sections" },
  P1: { class: "code", target: "quarantine filter on every output" },
  C1: { class: "code", target: "preflight record + provenance freshness" },
  C2: { class: "data", target: "carry items left open across cycles" },
  C3: { class: "code", target: "phase cost (minutes)" }
};

const PHASE_CANDIDATE = {
  code: "code graph refresh (ingest / scan)",
  enrich: "graph enrich stages",
  sad: "SAD generator",
  opus: "book writer",
  pdf: "book PDF render",
  reduce: "reports reduce",
  map: "session cards",
  graph: "knowledge graph build"
};

const SEV = { hard: 0, fail: 1, warn: 2, info: 3 };

/**
 * Pure. Inputs (all already read from disk by the caller):
 *   cycle        "C1"
 *   runs         [{ file, rec }]  pipeline run records of the cycle
 *   ledger       ledger entries (any span; filtered to the runs' time window)
 *   scores       [{ file, rec }]  this cycle's scorecards (longview.scorecard/1)
 *   prevScores   [{ file, rec }]  the previous cycle's scorecards (for deltas)
 *   carry        foldCarry(...) result: { items: Map|object } — open items are counted
 */
export function mineRetro({
  cycle,
  runs = [],
  ledger = [],
  scores = [],
  prevScores = [],
  carryOpen = []
}) {
  const findings = [];
  const add = (f) =>
    findings.push({ id: `${cycle}-F${String(findings.length + 1).padStart(2, "0")}`, ...f });

  // ── 1. phases: failed attempts, wedges, soft warnings, minutes ──
  const t0 = Math.min(...runs.map((r) => Date.parse(r.rec.startedAt || "") || Infinity));
  const t1 = Math.max(
    ...runs.map((r) => Date.parse(r.rec.finishedAt || r.rec.startedAt || "") || -Infinity),
    t0
  );
  const fails = new Map();
  const warns = new Map();
  const minutes = {};
  for (const { file, rec } of runs) {
    for (const p of rec.phases || []) {
      minutes[p.id] = (minutes[p.id] || 0) + (p.ms || 0) / 60000;
      const v = p.gate?.verdict || (p.ok === false ? "fail" : "pass");
      if (v === "fail") {
        const sig = scrub(p.gate?.problem || p.error || `exit ${p.exit}`, 120);
        const k = `${p.id}|${sig}`;
        const e = fails.get(k) || { phase: p.id, sig, n: 0, evidence: [] };
        e.n++;
        e.evidence.push({ record: file, phase: p.id });
        fails.set(k, e);
      }
      for (const w of p.gate?.warnings || []) {
        const check = scrub(String(w).split(":")[0], 60);
        const k = `${p.id}|${check}`;
        const e = warns.get(k) || { phase: p.id, check, n: 0, sample: scrub(w, 120), evidence: [] };
        e.n++;
        e.evidence.push({ record: file, phase: p.id });
        warns.set(k, e);
      }
    }
    for (const a of rec.auto_resume || [])
      add({
        kind: "infra-wedge",
        severity: "warn",
        phase: a.phase,
        text: `${a.phase} wedged (lm ${a.lm_up ? "up" : "down"}, benny ${a.benny_up ? "up" : "down"}, embed ${a.embed_up ? "up" : "down"}) — auto-resume attempt ${a.attempt}`,
        evidence: [{ record: file, auto_resume: a.attempt }]
      });
  }
  for (const e of fails.values())
    add({
      kind: "phase-fail",
      severity: "fail",
      phase: e.phase,
      text: `${e.phase} failed ${e.n}× — ${e.sig}`,
      evidence: e.evidence
    });
  for (const e of warns.values())
    add({
      kind: "phase-warn",
      severity: "warn",
      phase: e.phase,
      text: `${e.phase}: ${e.sample}${e.n > 1 ? ` (${e.n} runs)` : ""}`,
      evidence: e.evidence
    });

  // ── 2. ledger: per-item failures inside the cycle window, grouped by phase + kind ──
  const inWindow = ledger.filter((x) => {
    const t = Date.parse(x.ts || "");
    return Number.isFinite(t) && t >= t0 - 2000 && t <= t1 + 2000 && x.ok === false;
  });
  const groups = new Map();
  for (const x of inWindow) {
    const kind = String(x.artifact || "item").split(":")[0];
    // group by the KIND of reason: counts inside a message ("only 2 citations") never split a group
    const raw = x.error
      ? x.error
      : x.gate_errors?.length
        ? String(x.gate_errors[0]).split("(")[0]
        : "not ok";
    const why = scrub(raw, 80).replace(/\b\d+\b/g, "N");
    const k = `${x.phase}|${kind}|${why}`;
    const g = groups.get(k) || { phase: x.phase, kind, why, n: 0 };
    g.n++;
    groups.set(k, g);
  }
  for (const g of [...groups.values()].sort((a, b) => b.n - a.n).slice(0, 12))
    add({
      kind: "ledger-fail",
      severity: g.why.startsWith("not ok") ? "info" : "warn",
      phase: g.phase,
      text: `${g.n} ${g.kind} item(s) in ${g.phase}: ${g.why}`,
      evidence: [
        { ledger: "longview/ledger.jsonl", phase: g.phase, artifact_kind: g.kind, count: g.n }
      ]
    });

  // ── 3. scores: failing metrics + deltas against the previous cycle (same edition role) ──
  const prevBy = new Map(prevScores.map((s) => [s.rec.edition?.role || "champion", s]));
  for (const { file, rec } of scores) {
    const role = rec.edition?.role || "champion";
    const prev = prevBy.get(role);
    const prevM = new Map((prev?.rec.metrics || []).map((m) => [m.id, m]));
    for (const m of rec.metrics || []) {
      const was = prevM.get(m.id);
      if (m.verdict === "fail")
        add({
          kind: "score-fail",
          severity: m.hard ? "hard" : "fail",
          metric: m.id,
          role,
          text: `${role} ${m.id}${m.hard ? " (HARD)" : ""} fails: ${scrub(m.value, 40)} — ${scrub(m.detail, 100)}`,
          evidence: [{ scorecard: file, metric: m.id }]
        });
      if (was && was.verdict !== m.verdict && (was.verdict === "pass" || m.verdict === "pass"))
        add({
          kind: m.verdict === "pass" ? "score-gain" : "score-regression",
          severity: m.verdict === "pass" ? "info" : "fail",
          metric: m.id,
          role,
          text: `${role} ${m.id}: ${was.verdict} → ${m.verdict} (${scrub(was.value, 30)} → ${scrub(m.value, 30)})`,
          evidence: [
            { scorecard: file, metric: m.id },
            { scorecard: prev.file, metric: m.id }
          ]
        });
    }
  }

  // ── 4. debt: carry items still open ──
  if (carryOpen.length)
    add({
      kind: "debt",
      severity: "info",
      text: `${carryOpen.length} carry item(s) open at retro time`,
      evidence: carryOpen.map((i) => ({ carry: i }))
    });

  // ── candidates: one per distinct (class, target), strongest evidence first ──
  const cands = new Map();
  const propose = (cls, target, f) => {
    const k = `${cls}|${target}`;
    const c = cands.get(k) || { class: cls, target, from: [], severity: f.severity };
    c.from.push(f.id);
    if (SEV[f.severity] < SEV[c.severity]) c.severity = f.severity;
    cands.set(k, c);
  };
  for (const f of findings) {
    if ((f.kind === "score-fail" || f.kind === "score-regression") && METRIC_CANDIDATES[f.metric])
      propose(METRIC_CANDIDATES[f.metric].class, METRIC_CANDIDATES[f.metric].target, f);
    else if (f.kind === "phase-fail" || f.kind === "infra-wedge")
      propose("code", PHASE_CANDIDATE[f.phase] || `${f.phase} phase`, f);
    else if (f.kind === "phase-warn" && /fence|diagram/i.test(f.text))
      propose("code", "markdown fence / diagram output", f);
  }
  const candidates = [...cands.values()]
    .sort((a, b) => SEV[a.severity] - SEV[b.severity] || b.from.length - a.from.length)
    .map((c, i) => ({ id: `${cycle}-K${String(i + 1).padStart(2, "0")}`, ...c }));

  findings.sort((a, b) => SEV[a.severity] - SEV[b.severity]);
  for (const s of [...findings.map((f) => f.text), ...candidates.map((c) => c.target)]) {
    const bad = lintFree(s);
    if (bad.length) throw new Error(`R31: retro text carries ${bad.join(" + ")}`);
  }
  return {
    schema: RETRO_SCHEMA,
    cycle,
    window: {
      from: Number.isFinite(t0) ? new Date(t0).toISOString() : null,
      to: Number.isFinite(t1) ? new Date(t1).toISOString() : null
    },
    inputs: {
      runs: runs.map((r) => r.file),
      scores: scores.map((s) => s.file),
      prev_scores: prevScores.map((s) => s.file),
      ledger_failures_in_window: inWindow.length
    },
    minutes: Object.fromEntries(Object.entries(minutes).map(([k, v]) => [k, +v.toFixed(1)])),
    summary: Object.fromEntries(
      Object.keys(SEV).map((k) => [k, findings.filter((f) => f.severity === k).length])
    ),
    findings,
    candidates
  };
}
