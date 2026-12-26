// T-050 (C2, 2026-12-20): the code phase was killed at a fixed 60 min while benny_cli was
// correctly following a server task (stall 20 min, cap 6 h), and it re-ran a full ingest it did
// not need. Replays that shape. Run: node tests/longview_code_phase_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODE_PHASE_SKIP_TASKS,
  DEFAULT_TASK_CAP_S,
  codeEnrichArgs,
  codePhaseBackstopMs,
  hitBackstop,
  innerTaskCapS
} from "../scripts/longview/lib/code_phase.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
const t = (name, fn) => {
  fn();
  n++;
  console.log("ok", name);
};

// F1: code tasks only
t("code phase skips the ingest + synthesis tasks and keeps the code tasks", () => {
  const a = codeEnrichArgs("longview_v5");
  const i = a.indexOf("--skip-tasks");
  assert.ok(i > 0, "--skip-tasks missing");
  const skip = a[i + 1].split(",");
  for (const x of ["rag_ingest", "deep_synthesis", "pdf_extract"])
    assert.ok(skip.includes(x), `${x} not skipped`);
  for (const x of ["code_scan", "semantic_correlate", "validate_enrichment", "generate_report"])
    assert.ok(!skip.includes(x), `${x} must run`);
  assert.deepEqual(a.slice(0, 6), [
    "benny_cli.py",
    "enrich",
    "--workspace",
    "longview_v5",
    "--src",
    "src/prime-silo"
  ]);
  assert.equal(a.at(-1), "--run");
});

t("every skipped id is a real benny enrich task (a typo would re-run the 2.5 h ingest)", () => {
  const src = fs.readFileSync(path.join(root, "runtime", "benny_cli.py"), "utf8");
  const ids = [...src.matchAll(/{"id": "([a-z_]+)",\s*"wave": \d/g)].map((m) => m[1]);
  assert.ok(ids.length >= 7, "could not read TASK_DEFS");
  for (const x of CODE_PHASE_SKIP_TASKS) assert.ok(ids.includes(x), `${x} is not a TASK_DEFS id`);
});

// F2: one time owner
t("replay 12-20: the backstop is later than the inner cap (60 min was not)", () => {
  const inner = innerTaskCapS({}) * 1000;
  assert.equal(inner, DEFAULT_TASK_CAP_S * 1000);
  assert.ok(codePhaseBackstopMs({}) > inner, "backstop must come after the inner cap");
  assert.ok(3600000 <= inner, "sanity: the old 60 min clock was shorter than the inner cap");
  assert.ok(codePhaseBackstopMs({}) > 3600000);
});

t("the backstop follows BENNY_TASK_CAP_S from the same env the child gets", () => {
  assert.equal(codePhaseBackstopMs({ BENNY_TASK_CAP_S: "7200" }), (7200 + 1800) * 1000);
  assert.equal(
    codePhaseBackstopMs({ BENNY_TASK_CAP_S: "nonsense" }),
    (DEFAULT_TASK_CAP_S + 1800) * 1000
  );
  assert.equal(codePhaseBackstopMs({ BENNY_TASK_CAP_S: "-5" }), (DEFAULT_TASK_CAP_S + 1800) * 1000);
});

t("the default cap matches benny_cli's default (two copies of one number must agree)", () => {
  const src = fs.readFileSync(path.join(root, "runtime", "benny_cli.py"), "utf8");
  const m = src.match(/BENNY_TASK_CAP_S", str\((\d+) \* (\d+)\)/);
  assert.ok(m, "benny_cli default cap not found");
  assert.equal(Number(m[1]) * Number(m[2]), DEFAULT_TASK_CAP_S);
});

t("hitBackstop recognises a spawnSync timeout and nothing else", () => {
  assert.equal(
    hitBackstop({ error: { code: "ETIMEDOUT" }, status: null, signal: "SIGTERM" }),
    true
  );
  assert.equal(hitBackstop({ status: null, signal: "SIGTERM" }), true);
  assert.equal(hitBackstop({ status: 1, signal: null }), false);
  assert.equal(hitBackstop({ status: 0, signal: null }), false);
});

t("runCode is wired to the lib (no fixed wall clock, no inline argv)", () => {
  const src = fs.readFileSync(path.join(root, "scripts", "longview", "longview.mjs"), "utf8");
  const body = src.slice(
    src.indexOf("async function runCode()"),
    src.indexOf("// Graph enrichment (ADR-005")
  );
  assert.ok(body.includes("codeEnrichArgs(config.WORKSPACE)"), "runCode must use codeEnrichArgs");
  assert.ok(body.includes("timeout: backstopMs"), "runCode must use the derived backstop");
  assert.ok(!/timeout:\s*\d/.test(body), "a literal timeout is back in runCode");
  assert.ok(/maxBuffer:/.test(body), "hours of output need a maxBuffer above the 1 MB default");
});

console.log(`PASS ${n}/${n}`);
