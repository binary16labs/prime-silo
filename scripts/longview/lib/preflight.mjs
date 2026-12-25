// LONGVIEW V8 preflight (EP-Y Y1, plan §4 stage 1). One command, one verdict per check.
//
// A cycle must not start on a dirty estate. The 11-21 run (C0) started with the LM host on
// a stale Wi-Fi IP, a PATH python without pydantic (code + enrich died in 0.0 min) and a
// dirty checkout, and the summary still said ✓. Every check below exists because of a real
// failure, and every check has a negative test that flips it to FAIL.
//
// Rules:
//   - verdicts are only pass | fail. Nothing is "skipped into green": a check that cannot
//     look (file missing, host down, nothing to count) FAILS and says why.
//   - 0 of 0 is FAIL: a re-hash that hashed no files, a quarantine with no sids, a close-out
//     with no receipts — none of those is evidence of anything.
//   - the LM host is only contacted after its URL resolves to this machine (the bench LAN
//     landmine): a LAN endpoint fails `endpoints` and `models` is not probed at all.
//
// All IO goes through `io` so the tests can feed each check a failing world.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { spawnSync } from "child_process";

export const PREFLIGHT_SCHEMA = "longview.preflight/1";
export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const PROVIDER_RE = /^(lmstudio|lemonade|ollama|fastflowlm)\//;
export const isLocalUrl = (u) => {
  try {
    return LOCAL_HOSTS.has(new URL(u).hostname);
  } catch {
    return false;
  }
};
export const stripProvider = (id) => String(id || "").replace(PROVIDER_RE, "");
const cycleNum = (c) => Number(/^C(\d+)$/.exec(c || "")?.[1] ?? NaN);

const pass = (id, detail, extra = {}) => ({ id, verdict: "pass", detail, ...extra });
const fail = (id, detail, extra = {}) => ({ id, verdict: "fail", detail, ...extra });

/** Default IO: the real machine. Tests replace any of these. */
export function realIo() {
  return {
    exists: (p) => fs.existsSync(p),
    readText: (p) => fs.readFileSync(p, "utf8"),
    readBytes: (p) => fs.readFileSync(p),
    readdir: (p) => fs.readdirSync(p),
    spawn: (cmd, args, opts) =>
      spawnSync(cmd, args, { encoding: "utf8", timeout: 120000, ...opts }),
    pidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    fetchJson: async (url, ms = 5000) => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), ms);
      try {
        const r = await fetch(url, { signal: ctl.signal });
        if (!r.ok) return { ok: false, status: r.status, body: null };
        let body = null;
        try {
          body = await r.json();
        } catch {
          body = null;
        }
        return { ok: true, status: r.status, body };
      } catch (e) {
        return {
          ok: false,
          status: 0,
          error: e?.name === "AbortError" ? `timeout ${ms}ms` : String(e?.message || e)
        };
      } finally {
        clearTimeout(t);
      }
    },
    now: () => new Date()
  };
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ------------------------------------------------------------------ the checks
// Each takes the shared context and returns { id, verdict, detail, ... }.

/** This node's close-out receipts: at least one, none failed. */
export function checkCloseout({ io, closeoutScript }) {
  const id = "closeout";
  if (!io.exists(closeoutScript))
    return fail(id, `close-out tool not found (${path.basename(closeoutScript)})`);
  const r = io.spawn(process.execPath, [closeoutScript, "--status"], {});
  const m = /(\d+) transcripts have receipts; (\d+) not fully captured/.exec(r.stdout || "");
  if (r.status !== 0 || !m) return fail(id, `close-out --status unreadable (exit ${r.status})`);
  const [have, bad] = [Number(m[1]), Number(m[2])];
  if (have === 0)
    return fail(id, "0 receipts — no session has been captured on this node (0 of 0 is not clean)");
  if (bad > 0)
    return fail(id, `${bad} of ${have} sessions not fully captured — run the close-out sweep`, {
      have,
      bad
    });
  return pass(id, `${have} sessions captured, 0 failed`, { have, bad });
}

/** The hub's session → machine map: present, recent, and naming at least `minMachines` machines. */
export function checkProvenance({ io, backupRoot, maxAgeHours = 72, minMachines = 2 }) {
  const id = "provenance";
  const p = path.join(backupRoot, "provenance.json");
  if (!io.exists(p))
    return fail(
      id,
      "provenance map missing (backup drive not attached, or the satellite merge never ran)"
    );
  let m;
  try {
    m = JSON.parse(io.readText(p));
  } catch {
    return fail(id, "provenance map unreadable");
  }
  const keys = Object.keys(m.keys || {}).length;
  const machines = Object.entries(m.counts || {}).filter(([, n]) => n > 0);
  const gen = Date.parse(m.generated || "");
  if (!keys) return fail(id, "provenance map holds 0 sessions");
  if (Number.isNaN(gen)) return fail(id, "provenance map has no generated time");
  const ageH = (io.now().getTime() - gen) / 3600000;
  if (ageH > maxAgeHours)
    return fail(
      id,
      `provenance map is ${ageH.toFixed(1)} h old (limit ${maxAgeHours} h) — run estate_satellite_merge on the hub`,
      { ageH }
    );
  if (machines.length < minMachines)
    return fail(
      id,
      `provenance names ${machines.length} machine(s), need ${minMachines} (${machines.map(([k]) => k).join(", ") || "none"})`
    );
  return pass(
    id,
    `${keys} sessions across ${machines.map(([k, n]) => `${k} ${n}`).join(", ")} · ${ageH.toFixed(1)} h old`,
    { keys, ageH }
  );
}

/** Every service URL the run uses must point at this machine. */
export function checkEndpoints({ endpoints }) {
  const id = "endpoints";
  const list = Object.entries(endpoints || {}).filter(([, u]) => u);
  if (!list.length) return fail(id, "no endpoints configured (0 of 0)");
  const bad = [];
  for (const [name, u] of list) {
    let host;
    try {
      host = new URL(u).hostname;
    } catch {
      bad.push(`${name}=unparseable`);
      continue;
    }
    if (!LOCAL_HOSTS.has(host)) bad.push(`${name}→${host}`);
  }
  if (bad.length)
    return fail(
      id,
      `not on this machine: ${bad.join(", ")} — set LONGVIEW_LLM_BASE_URL / BENNY_EMBED_BASE_URL to http://localhost:1234/v1`,
      { bad }
    );
  return pass(id, `${list.length} endpoints on localhost (${list.map(([n]) => n).join(", ")})`);
}

/**
 * Every model the run names is LOADED on its (local) host. Uses LM Studio's /api/v0/models,
 * which reports state; /v1/models only lists what is downloaded, so it can't prove "loaded".
 */
export async function checkModels({ io, models, endpointsOk }) {
  const id = "models";
  const want = (models || []).filter((m) => m && m.id && m.base);
  if (!want.length) return fail(id, "no models named (0 of 0)");
  if (!endpointsOk || !want.every((m) => isLocalUrl(m.base)))
    return fail(id, "not probed: an endpoint is not on this machine (see endpoints)");
  const byOrigin = new Map();
  for (const m of want) {
    const origin = new URL(m.base).origin;
    if (!byOrigin.has(origin)) byOrigin.set(origin, []);
    byOrigin.get(origin).push(m);
  }
  const missing = [];
  let loaded = 0;
  for (const [origin, ms] of byOrigin) {
    const r = await io.fetchJson(`${origin}/api/v0/models`);
    const data = Array.isArray(r.body?.data) ? r.body.data : null;
    if (!r.ok || !data) {
      missing.push(
        ...ms.map((m) => `${m.role}:${m.id} (host ${origin} did not answer /api/v0/models)`)
      );
      continue;
    }
    for (const m of ms) {
      const row = data.find((d) => d.id === stripProvider(m.id));
      if (!row) missing.push(`${m.role}:${m.id} not on the host`);
      else if (row.state !== "loaded")
        missing.push(`${m.role}:${m.id} is ${row.state || "not loaded"}`);
      else loaded++;
    }
  }
  if (missing.length) return fail(id, missing.join("; "), { loaded, want: want.length });
  return pass(
    id,
    `${loaded} of ${want.length} loaded (${want.map((m) => `${m.role}=${stripProvider(m.id)}`).join(", ")})`
  );
}

/** Benny answers its health route (code, enrich and sad need it). */
export async function checkBenny({ io, bennyApi, endpointsOk }) {
  const id = "benny";
  if (!bennyApi) return fail(id, "no benny API configured");
  // Same rule as `models`: never contact a host that is not this machine (T-020 verify, optimus).
  if (!endpointsOk || !isLocalUrl(bennyApi))
    return fail(id, "not probed: an endpoint is not on this machine (see endpoints)");
  const r = await io.fetchJson(`${String(bennyApi).replace(/\/+$/, "")}/api/health`);
  if (!r.ok)
    return fail(
      id,
      `benny not answering at ${bennyApi} (${r.error || `HTTP ${r.status}`}) — start Prime-Silo / Benny`
    );
  return pass(id, `benny healthy at ${bennyApi}`);
}

/** The runtime python can import the benny CLI (C0: PATH python lacked pydantic). */
export function checkRuntime({ runtimeCheck }) {
  const id = "runtime-python";
  const r = runtimeCheck();
  if (!r.ok) return fail(id, `${r.source}: ${r.error}`, { py: r.py });
  return pass(id, `benny_cli imports under ${r.source}`, { py: r.py });
}

/** No live runner holds the workspace. A stale lock (dead pid) is reclaimed by the runner. */
export function checkLock({ io, lockFile }) {
  const id = "lock";
  if (!io.exists(lockFile)) return pass(id, "no runner.lock");
  let held = null;
  try {
    held = JSON.parse(io.readText(lockFile));
  } catch {
    return fail(id, "runner.lock is unreadable — inspect it before starting");
  }
  if (held?.pid && io.pidAlive(held.pid))
    return fail(
      id,
      `runner.lock held by live pid ${held.pid} (${held.command || "?"} since ${held.started_at || "?"})`
    );
  return pass(id, `stale runner.lock (pid ${held?.pid ?? "?"} is dead) — the runner reclaims it`);
}

/** The workspace quarantine list exists and holds sids (R31 relies on it at every read). */
export function checkQuarantine({ io, quarantineFile }) {
  const id = "quarantine";
  if (!io.exists(quarantineFile))
    return fail(
      id,
      "longview/quarantine.json missing — quarantined sessions would flow into outputs"
    );
  let q;
  try {
    q = JSON.parse(io.readText(quarantineFile));
  } catch {
    return fail(id, "quarantine.json unreadable");
  }
  const n = Array.isArray(q?.sids) ? q.sids.length : 0;
  if (!n) return fail(id, "quarantine.json holds 0 sids (0 of 0 is not a filter)");
  return pass(id, `${n} quarantined sessions filtered`, { count: n });
}

/** The code the run will stamp is what is committed (C0-15: dirty main). */
export function checkCleanTree({ io, projectRoot }) {
  const id = "clean-tree";
  const r = io.spawn("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: projectRoot
  });
  if (r.status !== 0) return fail(id, `git status failed (exit ${r.status}) — not a checkout?`);
  const lines = String(r.stdout || "")
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length)
    return fail(
      id,
      `${lines.length} tracked file(s) modified — run from a clean worktree at the tag`,
      { modified: lines.length }
    );
  return pass(id, "no tracked changes");
}

/**
 * Previous cycle: closed, and every file it hashed re-hashes equal.
 * cycle/1 manifests list `hashed[]`; the C0 seed (0-seed) names an edition whose
 * MANIFEST.json carries per-file sha256 — both are checked byte-for-byte.
 */
export function checkPreviousCycle({ io, workspace, target }) {
  const id = "previous-cycle";
  const n = cycleNum(target);
  if (!Number.isFinite(n)) return fail(id, `target cycle must look like C<n>, got ${target}`);
  if (n === 0) return pass(id, "C0 is the first cycle: nothing before it");
  const prev = `C${n - 1}`;
  const dir = path.join(workspace, "longview", "cycles");
  const mPath = path.join(dir, `${prev}.json`);
  if (!io.exists(mPath)) return fail(id, `${prev}.json missing — cycles only go up by one`);
  const closedPath = path.join(dir, `${prev}.closed.json`);
  if (!io.exists(closedPath))
    return fail(
      id,
      `${prev} is not closed — run 'cycle.mjs carry check ${prev}' then 'cycle.mjs close ${prev}'`
    );
  let manifest, closed;
  try {
    manifest = JSON.parse(io.readText(mPath));
    closed = JSON.parse(io.readText(closedPath));
  } catch {
    return fail(id, `${prev} manifest or close record unreadable`);
  }
  const mSha = sha256(io.readBytes(mPath));
  if (closed.cycle_manifest_sha256 !== mSha)
    return fail(
      id,
      `${prev}.json changed after it was closed (sha ${mSha.slice(0, 12)} ≠ ${String(closed.cycle_manifest_sha256).slice(0, 12)})`
    );

  let files = [];
  const extraProblems = [];
  if (manifest.schema === "longview.cycle/1") {
    files = (manifest.hashed || []).map((h) => ({
      abs: path.join(workspace, h.path),
      rel: h.path,
      sha256: h.sha256
    }));
  } else if (manifest.schema === "longview.cycle/0-seed") {
    const edDir = manifest.edition?.dir ? path.join(workspace, manifest.edition.dir) : null;
    const edManifest = edDir ? path.join(edDir, "MANIFEST.json") : null;
    if (!edManifest || !io.exists(edManifest))
      return fail(id, `${prev} seed names no readable edition MANIFEST`);
    const edBytes = io.readBytes(edManifest);
    if (manifest.edition.manifest_sha256 && sha256(edBytes) !== manifest.edition.manifest_sha256)
      extraProblems.push("edition MANIFEST.json changed");
    let ed;
    try {
      ed = JSON.parse(edBytes.toString("utf8"));
    } catch {
      return fail(id, `${prev} edition MANIFEST unreadable`);
    }
    files = (ed.files || []).map((f) => ({
      abs: path.join(edDir, f.name),
      rel: path.join(manifest.edition.dir, f.name),
      sha256: f.sha256
    }));
  } else {
    return fail(id, `${prev} has unknown schema ${manifest.schema}`);
  }
  if (!files.length)
    return fail(id, `${prev} hashed 0 files — nothing to re-hash (0 of 0 is not proof)`);
  const missing = [];
  const changed = [];
  for (const f of files) {
    if (!io.exists(f.abs)) missing.push(f.rel);
    else if (sha256(io.readBytes(f.abs)) !== f.sha256) changed.push(f.rel);
  }
  const problems = [
    ...extraProblems,
    ...missing.map((r) => `missing ${r}`),
    ...changed.map((r) => `changed ${r}`)
  ];
  if (problems.length)
    return fail(
      id,
      `${prev}: ${problems.length} problem(s) — ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? " …" : ""}`,
      { files: files.length }
    );
  return pass(id, `${prev} closed; ${files.length} of ${files.length} files re-hash equal`, {
    files: files.length
  });
}

export const CHECK_IDS = [
  "clean-tree",
  "endpoints",
  "models",
  "benny",
  "runtime-python",
  "lock",
  "quarantine",
  "closeout",
  "provenance",
  "previous-cycle"
];

/**
 * Run every check. ok = every check ran and passed. `only` limits to a subset (for re-checks);
 * a subset run is labelled partial and is never ok for starting a cycle.
 */
export async function runPreflight(ctx) {
  const io = ctx.io || realIo();
  const c = { ...ctx, io };
  const ids = ctx.only?.length ? CHECK_IDS.filter((i) => ctx.only.includes(i)) : CHECK_IDS;
  const results = [];
  const want = (i) => ids.includes(i);
  if (want("clean-tree")) results.push(checkCleanTree(c));
  const ep = checkEndpoints(c);
  if (want("endpoints")) results.push(ep);
  if (want("models")) results.push(await checkModels({ ...c, endpointsOk: ep.verdict === "pass" }));
  if (want("benny")) results.push(await checkBenny({ ...c, endpointsOk: ep.verdict === "pass" }));
  if (want("runtime-python")) results.push(checkRuntime(c));
  if (want("lock")) results.push(checkLock(c));
  if (want("quarantine")) results.push(checkQuarantine(c));
  if (want("closeout")) results.push(checkCloseout(c));
  if (want("provenance")) results.push(checkProvenance(c));
  if (want("previous-cycle")) results.push(checkPreviousCycle(c));
  const failed = results.filter((r) => r.verdict !== "pass").length;
  const partial = ids.length !== CHECK_IDS.length;
  return {
    schema: PREFLIGHT_SCHEMA,
    target: ctx.target,
    at: io.now().toISOString(),
    ok: results.length > 0 && failed === 0 && !partial,
    partial,
    passed: results.length - failed,
    failed,
    checks: results
  };
}
