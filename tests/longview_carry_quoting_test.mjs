// T-063: the carry CLI refuses text the shell split, so no append-only ledger line is ever
// written with only the first word of its reason (12-25: 56 lines lost their text that way).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t063-"));
const ws = path.join(tmp, "home");
const dir = path.join(ws, "workspaces", "w", "longview", "cycles");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, "CARRY.jsonl");
const lines = () =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0;
const cli = (...a) =>
  spawnSync(process.execPath, [path.join(HERE, "..", "scripts", "longview", "cycle.mjs"), ...a], {
    encoding: "utf8",
    env: { ...process.env, BENNY_HOME: ws, LONGVIEW_WORKSPACE: "w" }
  });

let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
};

try {
  check("a whole text value is accepted", () => {
    const r = cli(
      "carry",
      "add",
      "--cycle",
      "C9",
      "--item",
      "a reason with several words",
      "--owner",
      "claude"
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lines(), 1);
  });

  check("a value that starts with a quote is refused and nothing is written", () => {
    const r = cli("carry", "set", "C9-01", "done", "--ref", '"owner');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /shell split it/);
    assert.equal(lines(), 1);
  });

  check("the split tail (stray words) is refused and nothing is written", () => {
    const r = cli("carry", "set", "C9-01", "done", "--ref", "owner", "12-25", "retire");
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /stray word/);
    assert.equal(lines(), 1);
  });

  check("an escaped quote inside the value is refused", () => {
    const r = cli("carry", "set", "C9-01", "done", "--ref", 'main \\"da67185d');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(lines(), 1);
  });

  check("the real close still works afterwards", () => {
    const r = cli("carry", "set", "C9-01", "done", "--ref", "main da67185d (merge, CI green)");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lines(), 2);
    const last = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").pop());
    assert.equal(last.ref, "main da67185d (merge, CI green)");
  });

  check("check and forward keep their one positional", () => {
    assert.equal(cli("carry", "check", "C9").status, 0);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("all passed");
