// EP-Y Y1: the V8 preflight. Every check passes in a clean world, and each one is flipped
// to FAIL by its own negative test (no vacuous gates: 0 of 0 is FAIL).
//   node tests/longview_preflight_test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CHECK_IDS, runPreflight, stripProvider } from "../scripts/longview/lib/preflight.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const NOW = new Date("2026-11-22T18:00:00Z");
const WS = path.join(path.sep, "ws");
const CY = path.join(WS, "longview", "cycles");
const PROV = path.join(path.sep, "backups", "provenance.json");

// ---------------------------------------------------------------- a clean world
function world() {
  const files = new Map();
  const put = (p, v) => files.set(p, Buffer.from(typeof v === "string" ? v : JSON.stringify(v)));
  // previous cycle C0 (cycle/1) hashed one file; closed with its manifest sha.
  put(path.join(WS, "data_out", "SAD.md"), "the sad");
  const c0 = {
    schema: "longview.cycle/1",
    cycle: "C0",
    hashed: [{ path: path.join("data_out", "SAD.md"), sha256: sha("the sad") }]
  };
  put(path.join(CY, "C0.json"), c0);
  put(path.join(CY, "C0.closed.json"), {
    cycle: "C0",
    cycle_manifest_sha256: sha(JSON.stringify(c0))
  });
  put(path.join(WS, "longview", "quarantine.json"), { sids: ["a", "b"] });
  put(PROV, {
    generated: "2026-11-22T10:00:00Z",
    keys: { s1: "t480", s2: "optimus" },
    counts: { t480: 1, optimus: 1 }
  });
  put("/repo/scripts/estate_session_closeout.mjs", "//");
  const fetches = [];
  const responses = {
    "http://localhost:1234/api/v0/models": {
      ok: true,
      body: {
        data: [
          { id: "gemma-4-e4b-agent", state: "loaded" },
          { id: "nomic-embed", state: "loaded" }
        ]
      }
    },
    "http://127.0.0.1:8005/api/health": { ok: true, body: { status: "ok" } }
  };
  const spawns = {
    git: { status: 0, stdout: "" },
    closeout: { status: 0, stdout: "114 transcripts have receipts; 0 not fully captured\n" }
  };
  const live = new Set();
  const io = {
    exists: (p) => files.has(p),
    readText: (p) => {
      if (!files.has(p)) throw new Error("ENOENT " + p);
      return files.get(p).toString("utf8");
    },
    readBytes: (p) => {
      if (!files.has(p)) throw new Error("ENOENT " + p);
      return files.get(p);
    },
    spawn: (cmd, args) => (cmd === "git" ? spawns.git : spawns.closeout),
    pidAlive: (pid) => live.has(pid),
    fetchJson: async (url) => {
      fetches.push(url);
      return responses[url] || { ok: false, status: 0, error: "ECONNREFUSED" };
    },
    now: () => NOW
  };
  const ctx = {
    io,
    target: "C1",
    workspace: WS,
    projectRoot: "/repo",
    endpoints: {
      llm: "http://localhost:1234/v1",
      embed: "http://localhost:1234/v1",
      benny: "http://127.0.0.1:8005"
    },
    models: [
      { role: "agent", id: "lmstudio/gemma-4-e4b-agent", base: "http://localhost:1234/v1" },
      { role: "embed", id: "nomic-embed", base: "http://localhost:1234/v1" }
    ],
    bennyApi: "http://127.0.0.1:8005",
    runtimeCheck: () => ({ ok: true, source: "runtime-bundle", py: "py" }),
    lockFile: "/state/runner.lock",
    quarantineFile: path.join(WS, "longview", "quarantine.json"),
    closeoutScript: "/repo/scripts/estate_session_closeout.mjs",
    backupRoot: path.join(path.sep, "backups"),
    maxAgeHours: 72
  };
  return { ctx, files, put, responses, spawns, live, fetches, c0 };
}

const verdict = async (w, id) => (await runPreflight(w.ctx)).checks.find((c) => c.id === id);
const expectFail = async (w, id, re) => {
  const r = await runPreflight(w.ctx);
  const c = r.checks.find((x) => x.id === id);
  assert.equal(c.verdict, "fail", `${id} should FAIL: ${c.detail}`);
  if (re) assert.match(c.detail, re);
  assert.equal(r.ok, false, "one failing check must make the whole preflight NOT READY");
  return c;
};

let pass = 0;
const check = async (name, fn) => {
  await fn();
  pass++;
  console.log(`  ok  ${name}`);
};

await check("clean world: all 10 checks pass → READY", async () => {
  const r = await runPreflight(world().ctx);
  assert.deepEqual(
    r.checks.map((c) => c.id),
    CHECK_IDS
  );
  assert.ok(
    r.checks.every((c) => c.verdict === "pass"),
    JSON.stringify(r.checks.filter((c) => c.verdict !== "pass"))
  );
  assert.equal(r.ok, true);
  assert.equal(r.passed, 10);
});

await check("NEGATIVE clean-tree: a modified tracked file, or not a checkout", async () => {
  const w = world();
  w.spawns.git = { status: 0, stdout: " M scripts/longview/pipeline.mjs\n" };
  await expectFail(w, "clean-tree", /1 tracked file/);
  w.spawns.git = { status: 128, stdout: "" };
  await expectFail(w, "clean-tree", /git status failed/);
});

await check(
  "NEGATIVE endpoints: the 11-21 LAN IP fails, and the LAN host is never contacted",
  async () => {
    const w = world();
    w.ctx.endpoints.llm = "http://192.168.68.125:1234/v1";
    w.ctx.models[0].base = "http://192.168.68.125:1234/v1";
    await expectFail(w, "endpoints", /llm→192\.168\.68\.125/);
    assert.match((await verdict(w, "models")).detail, /not probed/);
    assert.ok(
      !w.fetches.some((u) => u.includes("192.168")),
      "preflight must not call the LAN host"
    );
    const e = world();
    e.ctx.endpoints = {};
    await expectFail(e, "endpoints", /0 of 0/);
  }
);

await check("NEGATIVE models: unloaded, absent, host silent, or none named", async () => {
  const w = world();
  w.responses["http://localhost:1234/api/v0/models"].body.data[0].state = "not-loaded";
  await expectFail(w, "models", /agent:lmstudio\/gemma-4-e4b-agent is not-loaded/);
  const a = world();
  a.responses["http://localhost:1234/api/v0/models"].body.data = [
    { id: "nomic-embed", state: "loaded" }
  ];
  await expectFail(a, "models", /not on the host/);
  const s = world();
  delete s.responses["http://localhost:1234/api/v0/models"];
  await expectFail(s, "models", /did not answer/);
  const n = world();
  n.ctx.models = [];
  await expectFail(n, "models", /0 of 0/);
  assert.equal(stripProvider("lmstudio/google/gemma-4-12b"), "google/gemma-4-12b");
});

await check("NEGATIVE benny: not answering", async () => {
  const w = world();
  delete w.responses["http://127.0.0.1:8005/api/health"];
  await expectFail(w, "benny", /not answering/);
});

await check(
  "NEGATIVE benny on a LAN host: fails 'not probed', 0 LAN fetches (T-020 verify, optimus)",
  async () => {
    const w = world();
    w.ctx.endpoints.benny = "http://192.168.68.125:8005";
    w.ctx.bennyApi = "http://192.168.68.125:8005";
    w.responses["http://192.168.68.125:8005/api/health"] = { ok: true, body: { status: "ok" } }; // it would answer
    await expectFail(w, "endpoints", /benny→192\.168\.68\.125/);
    assert.match((await verdict(w, "benny")).detail, /not probed/);
    assert.deepEqual(
      w.fetches.filter((u) => u.includes("192.168")),
      [],
      "preflight must not call a LAN host"
    );
    // defence in depth: a LAN benny URL fails even if the endpoints list (wrongly) omitted it
    const d = world();
    d.ctx.bennyApi = "http://192.168.68.125:8005";
    d.responses["http://192.168.68.125:8005/api/health"] = { ok: true, body: {} };
    await expectFail(d, "benny", /not probed/);
    const m = world();
    m.ctx.models[1].base = "http://192.168.68.125:1234/v1";
    await expectFail(m, "models", /not probed/);
    assert.deepEqual(
      [...d.fetches, ...m.fetches].filter((u) => u.includes("192.168")),
      []
    );
  }
);

await check("NEGATIVE runtime-python: cannot import benny_cli (C0: no pydantic)", async () => {
  const w = world();
  w.ctx.runtimeCheck = () => ({
    ok: false,
    source: "PATH (no runtime bundle found)",
    error: "No module named 'pydantic'",
    py: "python"
  });
  await expectFail(w, "runtime-python", /pydantic/);
});

await check(
  "NEGATIVE lock: held by a live pid, or unreadable; a dead pid's lock passes",
  async () => {
    const w = world();
    w.put("/state/runner.lock", { pid: 4242, command: "map", started_at: "x" });
    assert.equal((await verdict(w, "lock")).verdict, "pass"); // dead pid → reclaimed
    w.live.add(4242);
    await expectFail(w, "lock", /live pid 4242/);
    const u = world();
    u.files.set("/state/runner.lock", Buffer.from("{torn"));
    await expectFail(u, "lock", /unreadable/);
  }
);

await check("NEGATIVE quarantine: missing, or 0 sids", async () => {
  const w = world();
  w.files.delete(w.ctx.quarantineFile);
  await expectFail(w, "quarantine", /missing/);
  const e = world();
  e.put(e.ctx.quarantineFile, { sids: [] });
  await expectFail(e, "quarantine", /0 sids/);
});

await check("NEGATIVE closeout: 0 receipts, failed captures, unreadable status", async () => {
  const w = world();
  w.spawns.closeout = { status: 0, stdout: "0 transcripts have receipts; 0 not fully captured" };
  await expectFail(w, "closeout", /0 receipts/);
  w.spawns.closeout = { status: 0, stdout: "114 transcripts have receipts; 3 not fully captured" };
  await expectFail(w, "closeout", /3 of 114/);
  w.spawns.closeout = { status: 1, stdout: "boom" };
  await expectFail(w, "closeout", /unreadable/);
});

await check("NEGATIVE provenance: missing, stale, one machine, 0 sessions", async () => {
  const w = world();
  w.files.delete(PROV);
  await expectFail(w, "provenance", /missing/);
  const s = world();
  s.put(PROV, {
    generated: "2026-11-18T10:00:00Z",
    keys: { a: 1 },
    counts: { t480: 1, optimus: 1 }
  });
  await expectFail(s, "provenance", /h old/);
  const o = world();
  o.put(PROV, {
    generated: "2026-11-22T10:00:00Z",
    keys: { a: 1 },
    counts: { t480: 1, optimus: 0 }
  });
  await expectFail(o, "provenance", /1 machine/);
  const z = world();
  z.put(PROV, { generated: "2026-11-22T10:00:00Z", keys: {}, counts: { t480: 1, optimus: 1 } });
  await expectFail(z, "provenance", /0 sessions/);
});

await check(
  "NEGATIVE previous-cycle: not closed, edited after close, a file changed or gone, 0 hashed",
  async () => {
    const nc = world();
    nc.files.delete(path.join(CY, "C0.closed.json"));
    await expectFail(nc, "previous-cycle", /not closed/);
    const ed = world();
    ed.put(path.join(CY, "C0.json"), { ...ed.c0, note: "edited later" });
    await expectFail(ed, "previous-cycle", /changed after it was closed/);
    const ch = world();
    ch.put(path.join(WS, "data_out", "SAD.md"), "the sad, quietly rewritten");
    await expectFail(ch, "previous-cycle", /changed data_out/);
    const gone = world();
    gone.files.delete(path.join(WS, "data_out", "SAD.md"));
    await expectFail(gone, "previous-cycle", /missing data_out/);
    const empty = world();
    const c0 = { schema: "longview.cycle/1", cycle: "C0", hashed: [] };
    empty.put(path.join(CY, "C0.json"), c0);
    empty.put(path.join(CY, "C0.closed.json"), { cycle_manifest_sha256: sha(JSON.stringify(c0)) });
    await expectFail(empty, "previous-cycle", /0 files/);
    const skip = world();
    skip.ctx.target = "C2"; // C1 does not exist: cycles only go up by one
    await expectFail(skip, "previous-cycle", /C1\.json missing/);
  }
);

await check(
  "previous-cycle: the C0 seed format re-hashes its edition files; an edited edition fails",
  async () => {
    const w = world();
    const edRel = path.join("data_out", "iterations", "e1");
    const edDir = path.join(WS, edRel);
    w.put(path.join(edDir, "SAD.pdf"), "pdf bytes");
    const edManifest = JSON.stringify({ files: [{ name: "SAD.pdf", sha256: sha("pdf bytes") }] });
    w.put(path.join(edDir, "MANIFEST.json"), edManifest);
    const seed = {
      schema: "longview.cycle/0-seed",
      cycle: "C0",
      edition: { dir: edRel, manifest_sha256: sha(edManifest) }
    };
    w.put(path.join(CY, "C0.json"), seed);
    w.put(path.join(CY, "C0.closed.json"), { cycle_manifest_sha256: sha(JSON.stringify(seed)) });
    const ok = await verdict(w, "previous-cycle");
    assert.equal(ok.verdict, "pass", ok.detail);
    assert.match(ok.detail, /1 of 1 files/);
    w.put(path.join(edDir, "SAD.pdf"), "pdf bytes, re-rendered");
    await expectFail(w, "previous-cycle", /changed/);
  }
);

await check("a subset run (--only) is labelled partial and is never READY", async () => {
  const w = world();
  w.ctx.only = ["endpoints"];
  const r = await runPreflight(w.ctx);
  assert.equal(r.checks.length, 1);
  assert.equal(r.checks[0].verdict, "pass");
  assert.equal(r.partial, true);
  assert.equal(r.ok, false);
});

await check(
  "CLI: `cycle.mjs preflight` on a LAN endpoint prints ✗ endpoints and exits 1",
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "y1-"));
    try {
      fs.mkdirSync(path.join(tmp, "workspaces", "w", "longview", "cycles"), { recursive: true });
      const run = (base) =>
        spawnSync(
          process.execPath,
          [
            path.join(HERE, "..", "scripts", "longview", "cycle.mjs"),
            "preflight",
            "--only",
            "endpoints"
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              BENNY_HOME: tmp,
              LONGVIEW_WORKSPACE: "w",
              LONGVIEW_LLM_BASE_URL: base,
              BENNY_EMBED_BASE_URL: base
            }
          }
        );
      const lan = run("http://192.168.68.125:1234/v1");
      assert.equal(lan.status, 1, lan.stdout + lan.stderr);
      assert.match(lan.stdout, /✗ endpoints/);
      const local = run("http://localhost:1234/v1");
      assert.match(local.stdout, /✓ endpoints/);
      assert.equal(local.status, 1, "a partial run still exits 1");
      assert.match(local.stdout, /PARTIAL/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);

console.log(`PASS ${pass} checks`);
