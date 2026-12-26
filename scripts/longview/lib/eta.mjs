// longview_v2 — live progress + dynamic ETA.
//
// The v1 ETA was a static guess ("~100s/card × N"). v2 measures real per-item time
// and projects from it, so the number you see is earned, not assumed. State lives in
// <workspace>/longview/progress.json — the status dashboard reads it; the runner
// writes it after every item. Trust comes from three things being visible at once:
//   1. done/total and a wall-clock ETA derived from an EMA of REAL recent times,
//   2. good vs blank vs errored counts (a blank card is never hidden),
//   3. per-item graph deltas (N concepts, M edges) so you watch the graph fill.

import fs from "fs";
import path from "path";

const EMA_ALPHA = 0.3; // weight on the most recent sample; smooths reload spikes

function fmtDur(sec) {
  if (!isFinite(sec) || sec < 0) return "—";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h
    ? `${h}h${String(m).padStart(2, "0")}m`
    : m
      ? `${m}m${String(r).padStart(2, "0")}s`
      : `${r}s`;
}

const STATUSES = ["good", "blank", "errored"];

/**
 * T-050 F5: the invariants the gauge must hold, as reasons (empty = consistent).
 * 12-20's progress.json showed good 439 + blank 76 + errored 231 = 746 against done 447 > total
 * 430: counters from every earlier run were folded into this one, so "231 err" was not real.
 */
export function progressProblems(s) {
  const out = [];
  const sum = STATUSES.reduce((n, k) => n + (s[k] || 0), 0) + (s.carried || 0);
  if (sum !== s.done) out.push(`good+blank+errored+carried = ${sum} but done = ${s.done}`);
  if (s.total > 0 && s.done > s.total) out.push(`done ${s.done} > total ${s.total}`);
  return out;
}

export class Progress {
  // carried = items finished by an EARLIER run (e.g. cards already in the graph). They count
  // toward done/total but never toward this run's good/blank/errored.
  constructor(file, { phase = "graph", total = 0, carried = 0 } = {}) {
    this.file = file;
    this.state = {
      phase,
      total,
      carried,
      done: carried,
      good: 0,
      blank: 0,
      errored: 0,
      nodes: 0,
      edges: 0,
      ema_seconds: 0,
      last_seconds: 0,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      eta_iso: null,
      eta_human: "—",
      per_item_human: "—",
      recent: [] // last few { sid, seconds, edges, status }
    };
    // Resume: keep only the TIMING from a prior run (the ETA's per-item estimate). Counters are
    // per run (F5): folding them in is what made 12-20's gauge report errors that never happened.
    try {
      const prior = JSON.parse(fs.readFileSync(file, "utf8"));
      if (prior && prior.phase === phase) this.state.ema_seconds = prior.ema_seconds || 0;
    } catch {
      /* first run */
    }
    this._flush();
  }

  // Record one processed item. status ∈ "good" | "blank" | "errored".
  record({ sid, seconds, status = "good", nodes = 0, edges = 0 } = {}) {
    const s = this.state;
    if (!STATUSES.includes(status)) status = "errored"; // an unknown status must not leak out of the sum
    s.done += 1;
    s[status] = (s[status] || 0) + 1;
    s.nodes += nodes;
    s.edges += edges;
    s.last_seconds = seconds || 0;
    if (seconds > 0) {
      s.ema_seconds = s.ema_seconds
        ? EMA_ALPHA * seconds + (1 - EMA_ALPHA) * s.ema_seconds
        : seconds;
    }
    const remaining = Math.max(0, s.total - s.done);
    const etaSec = s.ema_seconds * remaining;
    s.eta_iso = isFinite(etaSec) ? new Date(Date.now() + etaSec * 1000).toISOString() : null;
    s.eta_human = fmtDur(etaSec);
    s.per_item_human = fmtDur(s.ema_seconds);
    s.updated_at = new Date().toISOString();
    s.recent.unshift({ sid, seconds: Math.round(seconds || 0), edges, status });
    s.recent = s.recent.slice(0, 6);
    this._flush();
    return this.line();
  }

  // One-line human status for the runner log.
  line() {
    const s = this.state;
    const bad = progressProblems(s);
    if (bad.length) return `[${s.phase}] ⚠ progress counters inconsistent: ${bad.join("; ")}`;
    return (
      `[${s.phase}] ${s.done}/${s.total} · ~${s.per_item_human}/card · ETA ${s.eta_human}` +
      ` · ${s.good} good/${s.blank} blank/${s.errored} err · graph +${s.nodes}n/${s.edges}e`
    );
  }

  _flush() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // An inconsistent gauge is published AS inconsistent (readers check .problems), never as numbers.
      const problems = progressProblems(this.state);
      fs.writeFileSync(this.file, JSON.stringify({ ...this.state, problems }, null, 2));
    } catch {
      /* progress is advisory — never let a write failure kill the run */
    }
  }
}

export { fmtDur, STATUSES };
export default Progress;
