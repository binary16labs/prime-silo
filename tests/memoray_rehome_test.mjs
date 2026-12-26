// T-064 (carry C0-02): memo-ray re-homes a session instead of duplicating it.
// End to end: the real Claude and Antigravity syncs run in a child process against a throwaway
// home folder (memo-ray keeps its store under ~/.mem0ray), with logs in two places.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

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
const path = require("path"); const fs = require("fs"); const { Readable } = require("stream");
const failRead = process.env.TEST_FAIL_READ_PATH ? path.normalize(process.env.TEST_FAIL_READ_PATH).toLowerCase() : null;
if (failRead) {
  const orig = fs.createReadStream.bind(fs);
  fs.createReadStream = (p, ...args) => {
    if (typeof p === "string" && path.normalize(p).toLowerCase() === failRead) {
      return new Readable({
        read() {
          this.destroy(Object.assign(new Error("EIO: simulated read failure"), { code: "EIO" }));
        }
      });
    }
    return orig(p, ...args);
  };
}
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

function sync(home, claudeDirs, agDir, extraEnv = {}) {
  fs.mkdirSync(home, { recursive: true });
  const r = spawnSync(process.execPath, [CHILD, SERVER], {
    encoding: "utf8",
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      MEM0RAY_CLAUDE_DIRS: claudeDirs.join(";"),
      MEM0RAY_ANTIGRAVITY_DIR: agDir,
      MEM0RAY_SNAPSHOT_DISABLE: "1",
      ...extraEnv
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

  // ---- T-511 / H6 NEG tests -----------------------------------------------------------------
  check("two copies of a new Claude session in one sync produce ONE session", () => {
    const c1 = path.join(tmp, "claude-onesync-a", "projects", "p", "s.jsonl");
    const c2 = path.join(tmp, "claude-onesync-b", "projects", "p", "s.jsonl");
    write(c1, claudeLog("S_ONE_SYNC", 2));
    write(c2, claudeLog("S_ONE_SYNC", 2));
    const res = sync(
      path.join(tmp, "home-one-sync"),
      [path.dirname(path.dirname(path.dirname(c1))), path.dirname(path.dirname(path.dirname(c2)))],
      path.join(tmp, "ag-empty")
    );
    assert.equal(res.claude.sessions.length, 1, "expected one session for two copies in one sync");
  });

  check(
    "three copies of a new Claude session in one sync never downgrade to a smaller copy",
    () => {
      const d1 = path.join(tmp, "claude-ord-1", "projects", "p", "s.jsonl");
      const d2 = path.join(tmp, "claude-ord-2", "projects", "p", "s.jsonl");
      const d3 = path.join(tmp, "claude-ord-3", "projects", "p", "s.jsonl");
      write(d1, claudeLog("S_ORDER", 2));
      write(d2, claudeLog("S_ORDER", 5));
      write(d3, claudeLog("S_ORDER", 3));
      const res = sync(
        path.join(tmp, "home-no-downgrade"),
        [
          path.dirname(path.dirname(path.dirname(d1))),
          path.dirname(path.dirname(path.dirname(d2))),
          path.dirname(path.dirname(path.dirname(d3)))
        ],
        path.join(tmp, "ag-empty")
      );
      assert.equal(res.claude.sessions.length, 1, "expected one session across three copies");
      assert.equal(
        path.normalize(res.claude.sessions[0].meta.filePath),
        path.normalize(d2),
        "must keep the biggest copy, not downgrade to a smaller one"
      );
      assert.equal(res.claude.events.length, solo.claude.events.length);
    }
  );

  check(
    "Claude re-home parse/read failure keeps old events & fileBytes, and next sync retries",
    () => {
      const liveF = path.join(tmp, "claude-fail-live", "projects", "p", "s.jsonl");
      const copyF = path.join(tmp, "claude-fail-copy", "projects", "p", "s.jsonl");
      const liveD = path.dirname(path.dirname(path.dirname(liveF)));
      const copyD = path.dirname(path.dirname(path.dirname(copyF)));
      const h = path.join(tmp, "home-claude-fail");
      write(liveF, claudeLog("S_CFAIL", 2));
      const before = sync(h, [liveD], path.join(tmp, "ag-empty"));
      const beforeBytes = before.claude.sessions[0].meta.fileBytes;

      // 2a: corrupt bigger copy
      write(
        copyF,
        JSON.stringify({ type: "system", sessionId: "S_CFAIL" }) +
          "\n" +
          "<<<corrupt not json>>>\n".repeat(50)
      );
      const afterCorrupt = sync(h, [liveD, copyD], path.join(tmp, "ag-empty"));
      assert.equal(afterCorrupt.claude.sessions.length, 1);
      assert.equal(
        path.normalize(afterCorrupt.claude.sessions[0].meta.filePath),
        path.normalize(liveF)
      );
      assert.equal(afterCorrupt.claude.sessions[0].meta.fileBytes, beforeBytes);
      assert.deepEqual(afterCorrupt.claude.events, before.claude.events);

      // 2b: valid bigger copy with stream read failure
      write(copyF, claudeLog("S_CFAIL", 5));
      const afterReadFail = sync(h, [liveD, copyD], path.join(tmp, "ag-empty"), {
        TEST_FAIL_READ_PATH: copyF
      });
      assert.equal(afterReadFail.claude.sessions.length, 1);
      assert.equal(
        path.normalize(afterReadFail.claude.sessions[0].meta.filePath),
        path.normalize(liveF)
      );
      assert.equal(afterReadFail.claude.sessions[0].meta.fileBytes, beforeBytes);
      assert.deepEqual(afterReadFail.claude.events, before.claude.events);

      // Retry succeeds once readable
      const afterRetry = sync(h, [liveD, copyD], path.join(tmp, "ag-empty"));
      assert.equal(
        path.normalize(afterRetry.claude.sessions[0].meta.filePath),
        path.normalize(copyF)
      );
      assert.equal(afterRetry.claude.events.length, solo.claude.events.length);
    }
  );

  check(
    "Antigravity re-home parse/read failure keeps old events & transcriptBytes, and next sync retries",
    () => {
      const agFA = path.join(tmp, "agfailA");
      const agFB = path.join(tmp, "agfailB");
      const tA = path.join(agFA, "sess-fail", ".system_generated", "logs", "transcript.jsonl");
      const tB = path.join(agFB, "sess-fail", ".system_generated", "logs", "transcript.jsonl");
      const h = path.join(tmp, "home-ag-fail");
      write(tA, agLog(2));
      const before = sync(h, [], agFA);
      const beforeBytes = before.ag.sessions[0].meta.transcriptBytes;

      // 3a: corrupt bigger transcript
      write(tB, "<<<corrupt not json>>>\n".repeat(50));
      const afterCorrupt = sync(h, [], agFB);
      assert.equal(afterCorrupt.ag.sessions.length, 1);
      assert.equal(
        path.normalize(afterCorrupt.ag.sessions[0].meta.sessionPath),
        path.normalize(path.join(agFA, "sess-fail"))
      );
      assert.equal(afterCorrupt.ag.sessions[0].meta.transcriptBytes, beforeBytes);
      assert.deepEqual(afterCorrupt.ag.events, before.ag.events);

      // 3b: valid bigger transcript with stream read failure
      write(tB, agLog(5));
      const afterReadFail = sync(h, [], agFB, { TEST_FAIL_READ_PATH: tB });
      assert.equal(afterReadFail.ag.sessions.length, 1);
      assert.equal(
        path.normalize(afterReadFail.ag.sessions[0].meta.sessionPath),
        path.normalize(path.join(agFA, "sess-fail"))
      );
      assert.equal(afterReadFail.ag.sessions[0].meta.transcriptBytes, beforeBytes);
      assert.deepEqual(afterReadFail.ag.events, before.ag.events);

      // Retry succeeds once readable
      const afterRetry = sync(h, [], agFB);
      assert.equal(
        path.normalize(afterRetry.ag.sessions[0].meta.sessionPath),
        path.normalize(path.join(agFB, "sess-fail"))
      );
      assert.equal(afterRetry.ag.events.length, solo.ag.events.length);
    }
  );

  check("replaceEvents removes an event only if its parent_id chain leads to this session", () => {
    const rehome = require(path.join(SERVER, "lib", "rehome.js"));
    const entDir = path.join(tmp, "rehome-guard-entities");
    fs.mkdirSync(entDir, { recursive: true });
    const put = (obj) => fs.writeFileSync(path.join(entDir, `${obj.id}.json`), JSON.stringify(obj));
    put({
      id: "S1",
      type: "Session",
      agent: "Claude",
      children_ids: ["e1", "foreign", "orphan", "cyc1"]
    });
    put({ id: "S2", type: "Session", agent: "Claude", children_ids: ["foreign"] });
    put({ id: "e1", type: "Message", agent: "Claude", parent_id: "S1", children_ids: ["e2"] });
    put({ id: "e2", type: "Message", agent: "Claude", parent_id: "e1", children_ids: [] });
    put({ id: "foreign", type: "Message", agent: "Claude", parent_id: "S2", children_ids: ["f2"] });
    put({ id: "f2", type: "Message", agent: "Claude", parent_id: "foreign", children_ids: [] });
    put({ id: "orphan", type: "Message", agent: "Claude", parent_id: null, children_ids: [] });
    put({
      id: "cyc1",
      type: "Message",
      agent: "Claude",
      parent_id: "cyc2",
      children_ids: ["cyc2"]
    });
    put({
      id: "cyc2",
      type: "Message",
      agent: "Claude",
      parent_id: "cyc1",
      children_ids: ["cyc1"]
    });

    const touched = [];
    const removed = rehome.replaceEvents(entDir, "S1", (id) => touched.push(id));
    assert.equal(removed, 2, `expected only e1 and e2 removed, got ${removed}`);
    assert.ok(!fs.existsSync(path.join(entDir, "e1.json")));
    assert.ok(!fs.existsSync(path.join(entDir, "e2.json")));
    for (const keep of ["S1", "S2", "foreign", "f2", "orphan", "cyc1", "cyc2"]) {
      assert.ok(fs.existsSync(path.join(entDir, `${keep}.json`)), `${keep}.json must survive`);
    }
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("all passed");
