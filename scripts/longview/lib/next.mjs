// EP-Y Y6 (T-025): NEXT.json — stage 7 "Queue" of the V8 loop: the next cycle, planned.
//
// Signed plan choices (§10, owner 2026-11-21): trigger = weekly OR >= 25 new sessions, whichever
// comes first; manual "go" for the first 2 clean cycles, then automatic — and the standing
// scheduled trigger is its own owner G3. So this module PLANS only. It never schedules, never
// starts a run, never promotes. `start_mode` says what the owner has to do; `auto` can only be
// reported once two clean cycles exist AND a standing-trigger signature file exists.

export const NEXT_SCHEMA = "longview.next/1";
export const SIGNED_TRIGGER = {
  weekly_days: 7,
  new_sessions_ge: 25,
  rule: "whichever comes first"
};
export const CLEAN_CYCLES_BEFORE_AUTO = 2;

const DAY = 86400000;

/**
 * A clean cycle: closed (nothing-lost check passed), at least one phase-backed output, EVERY
 * phase-backed output judged pass or warn, and no output of any kind judged fail.
 * not_run / unjudged never count (cycle.mjs: they are never pass), and 0 of 0 is not clean —
 * an empty or phase-less manifest proves nothing (verifier finding 2026-11-29).
 * cycles: [{ id, manifest, closed: bool }]
 */
const CLEAN_PHASE_VERDICTS = new Set(["pass", "warn"]);
// any output (phase-backed or external, e.g. O13 music) judged fail or partial is not clean
const DIRTY = new Set(["fail", "partial"]);
export function cleanCycles(cycles) {
  return cycles
    .filter((c) => {
      const outs = c.closed && Array.isArray(c.manifest?.outputs) ? c.manifest.outputs : [];
      const phased = outs.filter((o) => Array.isArray(o.phases) && o.phases.length);
      return (
        phased.length > 0 &&
        phased.every((o) => CLEAN_PHASE_VERDICTS.has(o.status)) &&
        !outs.some((o) => DIRTY.has(o.status))
      );
    })
    .map((c) => c.id);
}

/**
 * Pure. after: "C1"; lastRunAt: ISO of the cycle's last run; sessionsNow / sessionsAtCycle:
 * inventory sizes; retro: Y4 output (optional); carryOpen: open carry ids; latest: LATEST.json;
 * recommendation: scorecard champion-vs-challenger result (optional); standingSignature:
 * contents of the standing-trigger signature file, or null.
 */
export function buildNext({
  after,
  lastRunAt,
  sessionsNow,
  sessionsAtCycle,
  cycles = [],
  retro = null,
  carryOpen = [],
  latest = {},
  recommendation = null,
  preflightChecks = [],
  standingSignature = null,
  now = new Date()
}) {
  const n = Number(/^C(\d+)$/.exec(after || "")?.[1]);
  if (!Number.isFinite(n)) throw new Error(`--after must look like C<n>, got ${after}`);
  const since = Date.parse(lastRunAt || "");
  const dueBy = Number.isFinite(since) ? new Date(since + SIGNED_TRIGGER.weekly_days * DAY) : null;
  const newSessions =
    Number.isFinite(sessionsNow) && Number.isFinite(sessionsAtCycle)
      ? sessionsNow - sessionsAtCycle
      : null;
  const byCount = newSessions !== null && newSessions >= SIGNED_TRIGGER.new_sessions_ge;
  const byWeek = dueBy !== null && now >= dueBy;
  const clean = cleanCycles(cycles);
  const autoEligible = clean.length >= CLEAN_CYCLES_BEFORE_AUTO;
  const signed = Boolean(
    standingSignature?.signed_by === "owner" && String(standingSignature?.signed_quote || "").trim()
  );

  // One change class per promotion (plan §6): the challenger for C<n+1> tries ONE class — the
  // class of the strongest candidate. The rest stay queued.
  const cands = retro?.candidates || [];
  const lead = cands[0] || null;
  const challengerClass = lead?.class || null;

  return {
    schema: NEXT_SCHEMA,
    cycle: `C${n + 1}`,
    after,
    created: now.toISOString(),
    trigger: {
      ...SIGNED_TRIGGER,
      due_by: dueBy?.toISOString() ?? null,
      new_sessions: newSessions,
      fired: byCount || byWeek,
      why: byCount
        ? `${newSessions} new sessions (>= ${SIGNED_TRIGGER.new_sessions_ge})`
        : byWeek
          ? "a week since the last run"
          : newSessions === null
            ? "session count unknown"
            : `${newSessions} new sessions; weekly due ${dueBy?.toISOString().slice(0, 10) ?? "?"}`
    },
    start_mode: autoEligible && signed ? "auto" : "manual",
    start_mode_why: !autoEligible
      ? `manual go: ${clean.length} of ${CLEAN_CYCLES_BEFORE_AUTO} clean cycles so far (signed plan)`
      : !signed
        ? "eligible for auto, but the standing trigger has no owner signature (G3)"
        : "auto: 2 clean cycles + signed standing trigger",
    clean_cycles: clean,
    champion: Object.fromEntries(
      Object.entries(latest)
        .filter(([, v]) => v && typeof v === "object" && v.method)
        .map(([k, v]) => [k, { method: v.method, edition: v.edition }])
    ),
    challenger: {
      change_class: challengerClass,
      lead_candidate: lead
        ? { id: lead.id, class: lead.class, target: lead.target, severity: lead.severity }
        : null,
      rule: "one change class per promotion; promotion is owner-signed"
    },
    promotion: recommendation
      ? {
          recommend: Boolean(recommendation.recommend),
          why: String(recommendation.why || ""),
          needs: "owner signature (G3)"
        }
      : null,
    candidates: cands.map((c) => ({
      id: c.id,
      class: c.class,
      target: c.target,
      severity: c.severity,
      findings: c.from.length
    })),
    carry_open: carryOpen,
    preflight: preflightChecks
  };
}
