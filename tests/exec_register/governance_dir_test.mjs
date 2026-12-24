// T-053: the governance ledger is runtime state in the MAIN tree (not in git). A
// register built from a worktree must still find it.  node tests/exec_register/governance_dir_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { governanceDir } from "../../scripts/longview/lib/exec_register.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "govdir-"));
const main = path.join(tmp, "main");
const wt = path.join(tmp, "wt");
fs.mkdirSync(path.join(main, ".git", "worktrees", "T1"), { recursive: true });
fs.mkdirSync(path.join(main, "runtime", "workspace"), { recursive: true });
fs.writeFileSync(path.join(main, "runtime", "workspace", "governance.log"), "{}\n");
fs.mkdirSync(path.join(wt, "runtime", "workspace"), { recursive: true });
fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "T1")}\n`);
delete process.env.BENNY_GOVERNANCE_DIR;

// worktree with no ledger of its own -> the main tree's ledger
assert.equal(governanceDir(wt), path.join(main, "runtime", "workspace"));
// the main tree resolves to itself
assert.equal(governanceDir(main), path.join(main, "runtime", "workspace"));
// a worktree that DOES hold a ledger keeps its own
fs.writeFileSync(path.join(wt, "runtime", "workspace", "governance.log.1"), "{}\n");
assert.equal(governanceDir(wt), path.join(wt, "runtime", "workspace"));
// explicit override wins
process.env.BENNY_GOVERNANCE_DIR = "X:/gov";
assert.equal(governanceDir(wt), "X:/gov");
delete process.env.BENNY_GOVERNANCE_DIR;

fs.rmSync(tmp, { recursive: true, force: true });
console.log("governance_dir_test: ok (4 checks)");
