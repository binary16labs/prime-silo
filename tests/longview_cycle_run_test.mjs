// T-101: the cycle that runs by itself. All side effects are stand-ins.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  PAUSED,
  fill,
  readWorkflow,
  runSteps,
  supervise
} from "../scripts/longview/lib/cycle_run.mjs";

let n = 0;
const check = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const real = JSON.parse(
  fs.readFileSync(new URL("../scripts/longview/workflows/longview.json", import.meta.url), "utf8")
);
const copy = () => structuredClone(real);
const world = (over = {}) => {
  const log = [];
  return {
    log,
    say: () => {},
    save: () => {},
    sleep: async () => log.push("sleep"),
    time: () => "t",
    run: async (s) => (log.push(s.id), 0),
    preflight: async () => (log.push("preflight"), true),
    stale: async () => 0,
    build: async (s, at) => (log.push(`${s.id}@${at}`), { code: 0 }),
    recover: async () => log.push("recover"),
    waitForMemory: async () => true,
    ...over
  };
};
const begin = () => ({ done: {}, from: {} });

await check(
  "the definition on disk is sound, and holds no date, cycle number or person's folder",
  () => {
    readWorkflow(copy());
    assert.doesNotMatch(JSON.stringify(real), /\bC\d+\b|20\d\d-|Users|worktree/i);
  }
);
await check("a definition that would let something private out is refused", () => {
  for (const id of ["public-slice", "check-public"]) {
    const w = copy();
    w.steps = w.steps.filter((s) => s.id !== id);
    assert.throws(() => readWorkflow(w), new RegExp(id));
  }
  const early = copy();
  early.steps.unshift(early.steps.pop());
  assert.throws(() => readWorkflow(early), /out of order/);
  const twice = copy();
  twice.steps.push(twice.steps[0]);
  assert.throws(() => readWorkflow(twice), /used twice/);
  const over = copy();
  over.steps.find((s) => s.id === "sad-private").args = [];
  assert.throws(() => readWorkflow(over), /promoted book/);
  const role = copy();
  delete role.steps.find((s) => s.id === "book-public").role;
  assert.throws(() => readWorkflow(role), /no role/);
  const empty = copy();
  delete empty.steps[1].run;
  assert.throws(() => readWorkflow(empty), /nothing to run/);
});

await check(
  "the public steps: none may be missing, and every order but the right one is refused",
  () => {
    const without = (id) => ({ ...real, steps: real.steps.filter((s) => s.id !== id) });
    const moved = (id, before) => {
      const steps = real.steps.filter((s) => s.id !== id);
      steps.splice(
        steps.findIndex((s) => s.id === before),
        0,
        real.steps.find((s) => s.id === id)
      );
      return { ...real, steps };
    };
    assert.ok(readWorkflow(real));
    for (const id of ["public-slice", "public-search-clean", "scrub-public", "check-public"])
      assert.throws(() => readWorkflow(without(id)), new RegExp(id));
    for (const [id, before] of [
      ["check-public", "book-public"], // between the two public builds
      ["scrub-public", "book-public"],
      ["check-public", "scrub-public"],
      ["public-search-clean", "public-slice"],
      ["sad-public", "public-search-clean"],
      ["weave-public", "public-slice"],
      ["public-slice", "sad-private"],
      ["scrub-public", "sad-public"]
    ])
      assert.throws(
        () => readWorkflow(moved(id, before)),
        /out of order/,
        `${id} before ${before}`
      );
    const last = copy();
    last.steps.push(
      ...last.steps.splice(
        last.steps.findIndex((s) => s.id === "weave-public"),
        1
      )
    );
    assert.throws(() => readWorkflow(last), /out of order/);
    const late = copy();
    late.steps.push({ id: "more", audience: "private", run: ["media.mjs", "build"] });
    assert.throws(() => readWorkflow(late), /out of order/);
    for (const [id, over] of [
      ["check-public", { audience: "private" }],
      ["check-public", { run: ["audience.mjs", "fingerprints"] }],
      ["scrub-public", { kind: "pipeline", role: "challenger", args: [] }],
      ["public-search-clean", { kind: undefined, run: ["noop.mjs"] }],
      ["public-slice", { run: ["media.mjs", "public"] }]
    ]) {
      const w = copy();
      Object.assign(
        w.steps.find((s) => s.id === id),
        over
      );
      assert.throws(
        () => readWorkflow(w),
        new RegExp(`${id} is not the step`),
        JSON.stringify(over)
      );
    }
    const at = (w, id) => w.steps.findIndex((s) => s.id === id);
    for (const guard of ["public-slice", "check-public"]) {
      const w = copy(); // the two change places, the neighbours stay right
      const [i, j] = [at(w, guard), at(w, "weave-public")];
      [w.steps[i], w.steps[j]] = [w.steps[j], w.steps[i]];
      assert.throws(() => readWorkflow(w), /out of order/, guard);
    }
    const amid = copy();
    amid.steps.splice(at(amid, "sad-public"), 0, {
      id: "more",
      audience: "private",
      run: ["media.mjs", "build"]
    });
    assert.throws(() => readWorkflow(amid), /out of order/);
    const noBuild = copy();
    noBuild.steps = noBuild.steps.filter((s) => s.kind !== "pipeline" && s.id !== "check-public");
    assert.throws(() => readWorkflow(noBuild), /check-public/);
  }
);
await check("names are filled in, an unknown one is an error", () => {
  assert.deepEqual(fill(["a", "{x}/{y}"], { x: "1", y: "2" }), ["a", "1/2"]);
  assert.throws(() => fill(["{x}"], { x: null }), /\{x\}/);
});
await check("all steps run once in order, and a second start does only what is left", async () => {
  const d = world();
  const st = begin();
  assert.equal(await runSteps(real, st, d), 0);
  assert.equal(Object.keys(st.done).length, real.steps.length);
  assert.ok(d.log.indexOf("public-slice") < d.log.indexOf("sad-public@privacy"));
  assert.equal(st.finished, "t");
  const again = begin();
  for (const s of real.steps.slice(0, -1)) again.done[s.id] = "t";
  const d2 = world();
  await runSteps(real, again, d2);
  assert.deepEqual(d2.log, ["check-public"]);
});
await check("a failed step stops the cycle before anything after it", async () => {
  const d = world({ run: async (s) => (d.log.push(s.id), s.id === "public-slice" ? 2 : 0) });
  const st = begin();
  assert.equal(await runSteps(real, st, d), 1);
  assert.equal(st.stopped.step, "public-slice");
  assert.ok(!d.log.some((x) => x.startsWith("sad-public")));
  const stale = begin();
  assert.equal(await runSteps(real, stale, world({ stale: async () => 3 })), 1);
  assert.match(stale.stopped.why, /3 withdrawn/);
});
await check("the checks before the run are looked at again, but not for ever", async () => {
  let k = 0;
  assert.equal(await runSteps(real, begin(), world({ preflight: async () => ++k === 3 })), 0);
  const st = begin();
  assert.equal(await runSteps(real, st, world({ preflight: async () => false }), { looks: 2 }), 1);
  assert.equal(st.stopped.step, "preflight");
});
await check("a build goes on from the phase it stopped at, with a fresh model", async () => {
  const seen = [];
  const answers = [
    { code: 1, stop: "sad", progress: 1 },
    { code: 1, stop: "opus", progress: 2 },
    { code: 0 }
  ];
  const d = world({
    build: async (s, at) =>
      s.id === "sad-private" ? (seen.push(at), answers.shift()) : { code: 0 }
  });
  assert.equal(await runSteps(real, begin(), d), 0);
  assert.deepEqual(seen, [null, "sad", "opus"]);
  assert.equal(d.log.filter((x) => x === "recover").length, 2);
});
await check(
  "no progress three times gives up; the memory guard does not count as a failure",
  async () => {
    let k = 0;
    const st = begin();
    const d = world({ build: async () => (k++, { code: 1, stop: "opus", progress: 5 }) });
    assert.equal(await runSteps(real, st, d), 1);
    assert.equal(k, 3);
    assert.match(st.stopped.why, /no progress at opus/);
    k = 0;
    const g = world({
      build: async () =>
        ++k > 9 ? { code: 0 } : { code: 1, stop: "opus", progress: 5, guard: true }
    });
    assert.equal(await runSteps(real, begin(), g), 0);
    const dumb = begin();
    assert.equal(
      await runSteps(real, dumb, world({ build: async () => ({ code: 1, stop: null }) })),
      1
    );
  }
);
await check("too little memory pauses, and the phase is kept", async () => {
  const st = begin();
  const d = world({
    build: async () => ({ code: 1, stop: "sad", progress: 1, guard: true }),
    waitForMemory: async () => false
  });
  assert.equal(await runSteps(real, st, d), PAUSED);
  assert.equal(st.from["sad-private"], "sad");
  assert.ok(st.stopped.paused);
});
await check(
  "the overseer waits out a pause, tries a failure once more, and stops at the same one",
  async () => {
    const play = async (outcomes, states, o) => {
      let i = -1;
      const why = await supervise(
        {
          say: () => {},
          sleep: async () => {},
          chain: async () => outcomes[Math.min(++i, outcomes.length - 1)],
          state: () => states[Math.min(i, states.length - 1)]
        },
        o
      );
      return [why, i + 1];
    };
    const open = { done: {}, stopped: { step: "x", why: "exit 1" } };
    const end = { done: { x: 1 }, finished: "t" };
    assert.deepEqual(await play(["paused:memory", "aborted:memory", "ok"], [open, open, end]), [
      "finished",
      3
    ]);
    assert.deepEqual(await play(["build-failed"], [open]), ["stopped: x: exit 1", 2]);
    const further = { done: { x: 1 }, stopped: { step: "y", why: "exit 1" } };
    assert.equal((await play(["build-failed"], [open, further, further]))[1], 3);
    assert.match((await play(["paused:memory"], [open], { pauses: 2 }))[0], /gave up/);
    // "ok" from the launcher is not enough: the cycle itself must say it is finished
    assert.match((await play(["ok"], [open]))[0], /stopped/);
  }
);
console.log(`PASS longview_cycle_run (${n})`);
