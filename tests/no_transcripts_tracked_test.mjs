// T-092: this repository is public and must never hold session transcripts. 33 of them (32 sessions)
// were readable on main from 2026-07-30 to 2027-01-01: a collector kept its copies inside the
// repository and one commit took them along. They were removed from the whole history.
//   node tests/no_transcripts_tracked_test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) =>
  spawnSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });

const ignored = git("check-ignore", "-q", "coordination/estate/staging/blobs/sha256/00/x");
assert.equal(ignored.status, 0, "the collector's folder must be ignored");
assert.equal(git("ls-files", "coordination/estate/staging").stdout, "", "and hold no tracked file");

// A transcript is known by its lines, wherever it is put. A test fixture has a few, a session many.
const LINE =
  '"(parentUuid|sessionId)" *: *"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"';
const found = git("grep", "--cached", "-c", "-E", LINE);
assert.ok(found.status === 0 || found.status === 1, found.stderr);
const transcripts = found.stdout
  .split("\n")
  .filter(Boolean)
  .map((l) => [l.slice(0, l.lastIndexOf(":")), Number(l.slice(l.lastIndexOf(":") + 1))])
  .filter(([, lines]) => lines >= 5);
assert.deepEqual(
  transcripts.map(([file]) => file),
  [],
  "session transcripts are tracked"
);

// A branch from before the cleanup carries the old history: pushing it would publish them again.
// Move such a branch with: git rebase --onto origin/main <its old start> <branch>
for (const old of [
  "0303ca7189609d208b37f981a17c89cdc30a2076",
  "c184210909c043b454dbfa83e1dcd6bdc6c0f328"
]) {
  if (git("cat-file", "-e", `${old}^{commit}`).status !== 0) continue; // not in this copy: good
  const r = git("merge-base", "--is-ancestor", old, "HEAD");
  assert.equal(
    r.status,
    1,
    `this branch still contains ${old.slice(0, 8)}: rebase it, never push it`
  );
}
console.log("no_transcripts_tracked_test: all assertions passed");
