// T-101: one LONGVIEW cycle that runs by itself. The steps come from workflows/<name>.json, never from a
// script made for one cycle. Every side effect is injected (d), so the tests replay the failures.
export const PAUSED = 75; // stopped on purpose, memory stayed low: starting again continues

/** A definition that cannot run is refused before anything starts. */
export function readWorkflow(w) {
  const wrong = (why) => {
    throw new Error(`workflow: ${why}`);
  };
  if (w?.schema !== "longview.workflow/1") wrong("schema must be longview.workflow/1");
  for (const a of ["private", "public"]) if (!w.workspaces?.[a]) wrong(`no ${a} workspace`);
  const seen = new Set();
  for (const s of w.steps || []) {
    if (!s.id || seen.has(s.id)) wrong(`step id missing or used twice: ${s.id}`);
    seen.add(s.id);
    if (!["preflight", "pipeline", "stale-check"].includes(s.kind || "") && !s.run?.length)
      wrong(`step ${s.id} has nothing to run`);
    if (s.kind === "pipeline" && !["champion", "challenger"].includes(s.role))
      wrong(`step ${s.id} has no role`);
    // the champion's book is the promoted one: a cycle may write its SAD, never its book
    if (s.kind === "pipeline" && s.role === "champion" && !s.args?.includes("--no-book"))
      wrong(`step ${s.id} would write over the promoted book`);
    if (s.kind !== "preflight" && !w.workspaces[s.audience]) wrong(`step ${s.id} has no audience`);
  }
  if (!seen.size) wrong("no steps");
  // The public set is cut from the finished private one and its search cleaned before anything public is
  // made; names are scrubbed after all of it, and the check has the last word. Each guard must be the real one.
  const isPublic = (s) => s.audience === "public";
  if (w.steps.some(isPublic)) {
    const guards = {
      "public-slice": (s) => s.run?.[0] === "audience.mjs" && s.run[1] === "public",
      "public-search-clean": (s) => s.kind === "stale-check",
      "scrub-public": (s) => s.run?.[0] === "audience.mjs" && s.run[1] === "scrub",
      "check-public": (s) => s.run?.[0] === "audience.mjs" && s.run[1] === "check"
    };
    for (const [id, real] of Object.entries(guards)) {
      const s = w.steps.find((s) => s.id === id);
      if (!s) wrong(`the public build needs ${id}`);
      if (!isPublic(s) || !real(s) || (s.kind && s.kind !== "stale-check"))
        wrong(`${id} is not the step it says it is`);
    }
    const ids = w.steps.filter((s) => s.kind !== "preflight").map((s) => s.id);
    const from = w.steps.filter((s) => s.kind !== "preflight").findIndex(isPublic);
    const pub = ids.slice(from);
    const inPlace =
      pub[0] === "public-slice" &&
      pub[1] === "public-search-clean" &&
      pub.at(-2) === "scrub-public" &&
      pub.at(-1) === "check-public" &&
      w.steps.slice(-pub.length).every(isPublic);
    if (!inPlace)
      wrong("the public steps are out of order: slice, search-clean, all the rest, scrub, check");
  }
  return w;
}

/** {export} {spine} {private} {public} → the values of this cycle. An unknown name is an error. */
export const fill = (list, vars) =>
  list.map((x) =>
    x.replace(/\{(\w+)\}/g, (_, k) => {
      if (vars[k] == null) throw new Error(`workflow: nothing is known for {${k}}`);
      return vars[k];
    })
  );

/**
 * Runs what is not done yet, in order. st: { done: {id: time}, from: {id: phase} }, saved after every step.
 * d: say, save, run(step) → exit code, preflight(step) → bool, stale(step) → number,
 *    build(step, phase|null) → { code, stop: phase|null, progress: number, guard: bool },
 *    recover() (a fresh model), waitForMemory() → bool, sleep(ms)
 */
export async function runSteps(w, st, d, { stuck = 3, guards = 150, looks = 20 } = {}) {
  for (const s of w.steps) {
    if (st.done[s.id]) continue;
    st.now = s.id;
    d.save(st);
    d.say(`${s.id}: start`);
    const r = await one(s);
    if (r !== true) {
      st.stopped = { step: s.id, why: r.why, paused: !!r.paused };
      d.save(st);
      d.say(`${s.id}: ${r.paused ? "PAUSED" : "STOPPED"}: ${r.why}`);
      return r.paused ? PAUSED : 1;
    }
    st.done[s.id] = d.time();
    delete st.stopped;
    d.save(st);
    d.say(`${s.id}: done`);
  }
  delete st.now;
  st.finished = d.time();
  d.save(st);
  return 0;

  async function one(s) {
    if (s.kind === "preflight") {
      for (let i = 1; i <= looks; i++) {
        if (await d.preflight(s)) return true;
        d.say(`${s.id}: not ready (${i} of ${looks})`);
        if (i < looks) await d.sleep(3 * 60e3);
      }
      return { why: "the checks before the run did not pass" };
    }
    if (s.kind === "stale-check") {
      const n = await d.stale(s);
      return n ? { why: `${n} withdrawn sessions are still in the public search` } : true;
    }
    if (s.kind === "pipeline") return pipeline(s);
    const code = await d.run(s);
    return code === 0 || { why: `exit ${code}` };
  }

  /** On a stop: a fresh model, then on from the phase it stopped at. No progress `stuck` times = give up. */
  async function pipeline(s) {
    let at = st.from[s.id] || s.from || null;
    let same = 0;
    let last = null;
    for (let guarded = 0; ;) {
      const r = await d.build(s, at);
      if (r.code === 0) return true;
      if (!r.stop) return { why: `exit ${r.code}, and the log names no phase` };
      const moved = r.stop !== at || r.progress !== last;
      st.from[s.id] = at = r.stop;
      last = r.progress;
      d.save(st);
      if (r.guard) {
        if (++guarded > guards) return { why: `the memory guard stopped it ${guarded} times` };
        d.say(`${s.id}: memory guard at ${at}`);
      } else {
        same = moved ? 1 : same + 1;
        if (same >= stuck) return { why: `no progress at ${at}` };
        d.say(`${s.id}: stopped at ${at}, going on with a fresh model`);
      }
      await d.recover();
      if (!(await d.waitForMemory()))
        return { why: `too little free memory at ${at}`, paused: true };
    }
  }
}

/**
 * Keeps a cycle going without a person: a pause for memory is waited out, a failure is tried once more,
 * the same failure twice stops it. d: chain() → receipt outcome, state() → st, say, sleep
 */
export async function supervise(d, { pauses = 48, waitMs = 30 * 60e3 } = {}) {
  let failed = null;
  for (let p = 0; ;) {
    const outcome = await d.chain();
    const st = d.state();
    if (outcome === "ok" && st.finished) return "finished";
    if (/^(paused|aborted):(memory|runners|gpu-phase)/.test(outcome)) {
      if (++p > pauses) return `gave up after ${p} pauses (${outcome})`;
      d.say(`${outcome}: trying again in ${waitMs / 60e3} min (${p} of ${pauses})`);
    } else {
      const here = `${outcome} ${st.stopped?.step || st.now || ""} ${Object.keys(st.done).length}`;
      if (here === failed)
        return `stopped: ${st.stopped?.step || st.now}: ${st.stopped?.why || outcome}`;
      failed = here;
      d.say(`${here}: one more try in ${waitMs / 60e3} min`);
    }
    await d.sleep(waitMs);
  }
}
