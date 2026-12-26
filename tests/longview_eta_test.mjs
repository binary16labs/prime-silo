// T-050 F5: progress counters are per run, carried items are separate, and an inconsistent gauge
// says so instead of showing numbers. Replays the 12-20 shape (good 439 + blank 76 + errored 231
// = 746 vs done 447 > total 430).
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Progress, progressProblems } from "../scripts/longview/lib/eta.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lv-eta-"));
const file = path.join(dir, "progress.json");

// 1. The 12-20 file on disk must not leak into the next run's counters.
fs.writeFileSync(
  file,
  JSON.stringify({
    phase: "graph",
    total: 430,
    done: 447,
    good: 439,
    blank: 76,
    errored: 231,
    ema_seconds: 0.4
  })
);
const p = new Progress(file, { phase: "graph", total: 430, carried: 425 });
assert.equal(p.state.errored, 0, "a prior run's errors are not this run's");
assert.equal(p.state.good, 0);
assert.equal(p.state.done, 425, "carried items count toward done");
assert.equal(p.state.ema_seconds, 0.4, "timing (the ETA estimate) is the only thing kept");
p.record({ sid: "a", seconds: 1, status: "good" });
p.record({ sid: "b", seconds: 1, status: "blank" });
p.record({ sid: "c", seconds: 1, status: "skipped" }); // unknown status
const on = JSON.parse(fs.readFileSync(file, "utf8"));
assert.deepEqual([on.done, on.good, on.blank, on.errored, on.carried], [428, 1, 1, 1, 425]);
assert.deepEqual(on.problems, [], "consistent gauge has no problems");
assert.doesNotMatch(p.line(), /inconsistent/);
assert.match(p.line(), /1 good\/1 blank\/1 err/);

// 2. The 12-20 shape itself is named as inconsistent, both invariants.
const bad = progressProblems({ total: 430, done: 447, good: 439, blank: 76, errored: 231 });
assert.equal(bad.length, 2);
assert.match(bad[0], /= 746 but done = 447/);
assert.match(bad[1], /done 447 > total 430/);

// 3. A gauge pushed out of shape publishes problems and a warning line, not numbers.
p.state.done += 5;
p.record({ sid: "d", seconds: 1, status: "good" });
assert.match(p.line(), /⚠ progress counters inconsistent/);
assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).problems.length > 0);

fs.rmSync(dir, { recursive: true, force: true });
console.log("longview_eta_test: all assertions passed");
