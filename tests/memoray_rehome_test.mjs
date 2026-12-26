// T-064 (carry C0-02): memo-ray re-homes a session instead of duplicating it.
// End to end: the real Claude and Antigravity syncs run in a child process against a throwaway
// home folder (memo-ray keeps its store under ~/.mem0ray), with logs in two places.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "memoray", "server");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t064-"));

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

// ---- fixtures -------------------------------------------------------------------------------
const claudeLine = (sid, i) =>
  JSON.stringify({
    type: "assistant",
    sessionId: sid,
    timestamp: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    message: { model: "claude", content: [{ type: "text", text: `answer ${i}` }] }
  });
const claudeLog = (sid, n) =>
  Array.from({ length: n }, (_, i) => claudeLine(sid, i)).join("\n") + "\n";
const agLine = (i) =>
  JSON.stringify({
    type: "USER_INPUT",
    content: `ask ${i}`,
    step_index: i,
    created_at: Date.UTC(2026, 11, 1, 1, i)
  });
const agLog = (n) => Array.from({ length: n }, (_, i) => agLine(i)).join("\n") + "\n";
const write = (p, text) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};

// ---- one sync in a child process; returns what the store holds -------------------------------
const CHILD = path.join(tmp, "child.cjs");
fs.writeFileSync(
  CHILD,
  `
const path = require("path"); const fs = require("fs");
const server = process.argv[2];
const { syncClaude } = require(path.join(server, "parsers", "claudeParser.js"));
const { syncAntigravity } = require(path.join(server, "parsers", "antigravityParser.js"));
const { dataDir } = require(path.join(server, "lib", "config.js"));
(async () => {
  await syncClaude(); await syncAntigravity();
  const dir = path.join(dataDir, "entities");
  const all = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")));
  const pick = (agent) => ({
    sessions: all.filter((e) => e.agent === agent && e.type === "Session").map((e) => ({ id: e.id, meta: e.metadata, children: (e.children_ids || []).length })),
    events: all.filter((e) => e.agent === agent && e.type !== "Session").map((e) => e.id).sort()
  });
  process.stdout.write("@@" + JSON.stringify({ claude: pick("Claude"), ag: pick("Antigravity") }));
})().catch((e) => { console.error(e); process.exit(1); });
`
);

function sync(home, claudeDirs, agDir) {
  fs.mkdirSync(home, { recursive: true });
  const r = spawnSync(process.execPath, [CHILD, SERVER], {
    encoding: "utf8",
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      MEM0RAY_CLAUDE_DIRS: claudeDirs.join(";"),
      MEM0RAY_ANTIGRAVITY_DIR: agDir,
      MEM0RAY_SNAPSHOT_DISABLE: "1"
    }
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.split("@@").pop());
}

try {
  // Claude: the live log (claude-home) and a backup copy (claude-copy) of the same session.
  const live = path.join(tmp, "claude-home", "projects", "p", "s.jsonl");
  const copy = path.join(tmp, "claude-copy", "projects", "p", "s.jsonl");
  const fresh = path.join(tmp, "claude-fresh", "projects", "p", "s.jsonl");
  // Antigravity: the same session folder in two brain dirs.
  const agA = path.join(tmp, "brainA");
  const agB = path.join(tmp, "brainB");
  const agT = (base) => path.join(base, "sess-1", ".system_generated", "logs", "transcript.jsonl");
  const home = path.join(tmp, "home");

  write(live, claudeLog("S1", 2));
  write(agT(agA), agLog(2));
  const s1 = sync(home, [path.dirname(path.dirname(path.dirname(live)))], agA);

  check("first sync: one Claude session, one Antigravity session", () => {
    assert.equal(s1.claude.sessions.length, 1);
    assert.equal(s1.ag.sessions.length, 1);
    assert.ok(s1.claude.events.length > 0 && s1.ag.events.length > 0);
  });

  // NEG (12-21 shape): the same sessions now also exist in a second place, identical.
  write(copy, claudeLog("S1", 2));
  const dirs = [
    path.dirname(path.dirname(path.dirname(live))),
    path.dirname(path.dirname(path.dirname(copy)))
  ];
  fs.cpSync(agA, agB, { recursive: true });
  const s2 = sync(home, dirs, agB);
  check("an identical copy elsewhere is skipped — no duplicate session, no doubled events", () => {
    assert.equal(s2.claude.sessions.length, 1, "Claude session duplicated");
    assert.deepEqual(s2.claude.events, s1.claude.events);
    assert.equal(s2.ag.sessions.length, 1);
    assert.deepEqual(s2.ag.events, s1.ag.events, "Antigravity timeline doubled");
  });

  // The copy GREW (the other machine kept working): re-home and replace the events.
  write(copy, claudeLog("S1", 5));
  write(agT(agB), agLog(5));
  const s3 = sync(home, dirs, agB);
  // What a clean parse of the grown copies alone produces (the expected event count).
  write(fresh, claudeLog("S1", 5));
  const solo = sync(
    path.join(tmp, "home-solo"),
    [path.dirname(path.dirname(path.dirname(fresh)))],
    agB
  );

  check("a bigger copy re-homes the Claude session: same id, new home, old home remembered", () => {
    assert.equal(s3.claude.sessions.length, 1);
    const s = s3.claude.sessions[0];
    assert.equal(s.id, s1.claude.sessions[0].id, "session id must never change");
    assert.equal(path.normalize(s.meta.filePath), path.normalize(copy));
    assert.deepEqual(
      s.meta.homes.map((h) => path.normalize(h)),
      [path.normalize(live)]
    );
  });
  check("re-home replaces the Claude events (exactly one parse of the grown copy)", () => {
    assert.equal(s3.claude.events.length, solo.claude.events.length);
    for (const id of s1.claude.events)
      assert.ok(!s3.claude.events.includes(id), "an old-home event survived");
  });
  check("a bigger copy re-homes the Antigravity session and replaces its timeline", () => {
    assert.equal(s3.ag.sessions.length, 1);
    assert.equal(
      path.normalize(s3.ag.sessions[0].meta.sessionPath),
      path.normalize(path.join(agB, "sess-1"))
    );
    assert.equal(s3.ag.events.length, solo.ag.events.length);
    assert.equal(s3.ag.sessions[0].children, solo.ag.sessions[0].children);
  });

  // The smaller old home is still on disk: it must not pull the session back or add anything.
  const s4 = sync(home, dirs, agA);
  check("the smaller old home is skipped afterwards — stable, nothing added", () => {
    assert.equal(s4.claude.sessions.length, 1);
    assert.equal(path.normalize(s4.claude.sessions[0].meta.filePath), path.normalize(copy));
    assert.deepEqual(s4.claude.events, s3.claude.events);
    assert.equal(
      path.normalize(s4.ag.sessions[0].meta.sessionPath),
      path.normalize(path.join(agB, "sess-1"))
    );
    assert.deepEqual(s4.ag.events, s3.ag.events);
  });

  check("a different session is never merged in (identity = the log's sessionId)", () => {
    const other = path.join(tmp, "claude-copy", "projects", "p", "other.jsonl");
    write(other, claudeLog("S2", 3));
    const s5 = sync(home, dirs, agB);
    assert.equal(s5.claude.sessions.length, 2);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("all passed");
