// T-055c memo-ray audit: keyed by original session id; counts only. Temp roots, fake store.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRaw, audit, originalId } from "../scripts/longview/memoray_audit.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mraudit-"));
const U = (n) => `0000000${n}-aaaa-bbbb-cccc-dddddddddddd`;
const w = (p, s) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));
// claude: U1 in two backups (one session), U2 only raw (missing), U9 subagent file deeper (ignored)
w(
  path.join(tmp, "c1", "proj", `${U(1)}.jsonl`),
  '{"timestamp":"2026-06-02T00:00:00Z","msg":"SECRET-CONTENT"}\n'
);
w(path.join(tmp, "c2", "proj", `${U(1)}.jsonl`), '{"timestamp":"2026-06-02T00:00:00Z"}\n');
w(path.join(tmp, "c2", "proj", `${U(2)}.jsonl`), '{"timestamp":"2026-07-01T00:00:00Z"}\n');
w(
  path.join(tmp, "c2", "proj", U(1), "subagents", `${U(9)}.jsonl`),
  '{"timestamp":"2026-07-01T00:00:00Z"}\n'
);
w(path.join(tmp, "c2", ".credentials.json"), "NEVER-READ");
// antigravity: U3 transcript-dated; U4 only metadata-dated; U5 no dates -> file date
w(
  path.join(tmp, "ag", U(3), ".system_generated", "logs", "transcript.jsonl"),
  '{"timestamp":"2026-04-03T00:00:00Z"}\n'
);
w(path.join(tmp, "ag", U(4), "task.md.metadata.json"), '{"updatedAt":"2026-05-05T00:00:00Z"}');
w(path.join(tmp, "ag", U(5), "notes.txt"), "x");
const old = new Date("2026-02-10T00:00:00Z");
fs.utimesSync(path.join(tmp, "ag", U(5), "notes.txt"), old, old);
const roots = {
  claude: [
    ["one", path.join(tmp, "c1")],
    ["two", path.join(tmp, "c2")],
    ["gone", path.join(tmp, "nope")]
  ],
  antigravity: [["ag", path.join(tmp, "ag")]],
  opencode: []
};
const scanned = scanRaw(roots);
assert.equal(
  scanned.raw.claude.size,
  2,
  "one session in two backups counts once; subagent files are not sessions"
);
assert.deepEqual([...scanned.raw.claude.get(U(1)).sources].sort(), ["one", "two"]);
assert.equal(scanned.raw.antigravity.get(U(5)).month, "2026-02");
assert.equal(scanned.raw.antigravity.get(U(5)).month_source, "file-date");
assert.equal(scanned.raw.antigravity.get(U(4)).month_source, "metadata");

const store = [
  {
    agent: "Claude",
    timestamp: Date.parse("2026-06-02"),
    metadata: { filePath: `C:\\x\\${U(1)}.jsonl`, logSessionId: U(7) }
  },
  {
    agent: "Claude",
    timestamp: Date.parse("2026-06-03"),
    metadata: { filePath: `C:\\x\\${U(1)}.jsonl`, logSessionId: U(7) }
  }, // 2nd segment
  {
    agent: "Claude",
    timestamp: Date.parse("2026-04-01"),
    metadata: { filePath: `C:\\gone\\${U(6)}.jsonl` }
  }, // raw gone
  {
    agent: "Antigravity",
    timestamp: Date.parse("2026-04-03"),
    metadata: { sessionPath: `C:\\b\\brain\\${U(3)}` }
  },
  {
    agent: "Opencode",
    timestamp: Date.parse("2025-12-06"),
    metadata: { opencodeSessionId: "ses_1" }
  },
  { agent: "Claude", timestamp: 1, metadata: {} }
];
assert.equal(
  originalId(store[0]),
  U(1),
  "transcript file name wins over the shared desktop log id"
);
const r = audit(store, scanned);
assert.deepEqual(
  {
    raw: r.agents.claude.raw,
    in: r.agents.claude.in_store,
    miss: r.agents.claude.missing,
    only: r.agents.claude.store_only,
    seg: r.agents.claude.extra_segments,
    noid: r.agents.claude.store_entities_without_original_id
  },
  { raw: 2, in: 1, miss: 1, only: 1, seg: 1, noid: 1 }
);
assert.deepEqual(r.agents.claude.missing_by_source, { two: 1 });
assert.deepEqual(
  {
    raw: r.agents.antigravity.raw,
    in: r.agents.antigravity.in_store,
    miss: r.agents.antigravity.missing
  },
  { raw: 3, in: 1, miss: 2 }
);
assert.equal(r.agents.opencode.store_only, 1);
const blob = JSON.stringify(r);
for (const secret of [U(1), U(3), "SECRET-CONTENT", "NEVER-READ", tmp, "ses_1"])
  assert.ok(!blob.includes(secret), secret);
fs.rmSync(tmp, { recursive: true, force: true });
console.log("PASS memoray_audit_test (9 checks)");
