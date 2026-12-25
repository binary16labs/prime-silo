// Bundled Benny runtime supervisor for the packaged desktop shell.
//
// The self-contained runtime (embeddable Python + baked deps + Neo4j + JRE) is
// downloaded + extracted into a per-user dir on FIRST LAUNCH (see
// packaging/desktop/runtime_fetch.js + packaging/scripts/pack-runtime-bundle.js)
// rather than shipped inside the installer — packing ~600MB of executables via
// electron-builder/NSIS is unreliable on Windows (Defender locks PE files
// mid-copy; that broke v1.2.8). Once present, this module starts and supervises
// it so the EXE is zero-install: ordered start of native Neo4j then the FastAPI
// server, health-gated, with crash-restart and graceful shutdown.
//
// It is ADDITIVE and conditional — it only takes over when:
//   (a) a managed bundle dir is configured (the per-user runtime dir), AND
//   (b) RUNTIME_BASE_URL is unset / the default localhost:8005, AND
//   (c) config.useBundledRuntime is not false.
// On first run it fetches the bundle; if that can't complete (e.g. offline) it
// no-ops gracefully and retries next launch, preserving server/dev mode
// (node space serve, standalone `benny up`) and the "point at a remote Benny"
// mode (RUNTIME_BASE_URL set).
//
// The spawn, probe and fetch layers are injectable so the ordering / restart /
// stop / first-run-fetch logic is unit-testable without real processes (see tests).

const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { ensureRuntimeBundle, isBundleInstalled } = require("./runtime_fetch");

const DEFAULT_API_PORT = 8005;
const DEFAULT_NEO4J_HTTP_PORT = 7474;
const DEFAULT_RUNTIME_BASE_URLS = new Set(["", "http://127.0.0.1:8005", "http://localhost:8005"]);

const { exec } = require("node:child_process");

function getProcessPath(pid) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      exec(
        `powershell -NoProfile -Command "(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path"`,
        (err, stdout) => {
          if (err) return resolve("");
          resolve(stdout.trim());
        }
      );
    } else {
      exec(`ps -p ${pid} -o command=`, (err, stdout) => {
        if (err) return resolve("");
        resolve(stdout.trim());
      });
    }
  });
}

function findPidOnPort(port) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      exec(`netstat -ano -p tcp`, (err, stdout) => {
        if (err) return resolve(null);
        const lines = stdout.split("\n");
        for (const line of lines) {
          if (line.includes(`:${port}`)) {
            const tokens = line.trim().split(/\s+/);
            const pid = parseInt(tokens[tokens.length - 1], 10);
            if (!isNaN(pid)) return resolve(pid);
          }
        }
        resolve(null);
      });
    } else {
      exec(`lsof -t -i:${port}`, (err, stdout) => {
        if (err) return resolve(null);
        const pid = parseInt(stdout.trim(), 10);
        if (!isNaN(pid)) return resolve(pid);
        resolve(null);
      });
    }
  });
}

async function cleanOrphanedPort(port, bundleDir, logger) {
  const pid = await findPidOnPort(port);
  if (!pid) return;

  const procPath = await getProcessPath(pid);
  if (procPath && procPath.toLowerCase().includes(bundleDir.toLowerCase())) {
    logger.log?.(
      `[runtime] Found orphaned process ${pid} on port ${port} inside bundle. Terminating...`
    );
    try {
      if (process.platform === "win32") {
        await new Promise((resolve) => {
          exec(`taskkill /PID ${pid} /T /F`, () => resolve());
        });
      } else {
        process.kill(pid, "SIGKILL");
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } catch (err) {
      logger.warn?.(`[runtime] Failed to kill orphaned process ${pid}: ${err.message}`);
    }
  }
}

/* ── pure helpers (unit-tested) ──────────────────────────────────────── */

// Find the shipped runtime bundle, if any.
function resolveBundleDir(resourcesPath, here = __dirname) {
  const candidates = [
    resourcesPath ? path.join(resourcesPath, "runtime-bundle") : "",
    path.join(here, "..", "runtime-bundle")
  ];
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(path.join(candidate, "bundle.json"))) {
        return candidate;
      }
    } catch {
      // try next
    }
  }
  return "";
}

// Resolve the writable BENNY_HOME the bundled runtime should use. Precedence
// mirrors home_resolver.js: an explicit BENNY_HOME env override wins, then the
// legacy tray key (config.bennyHome), then the default the shell passes in
// (already derived from the declared home by home_resolver.js).
function resolveManagedBennyHome(defaultHome, config = {}, env = process.env) {
  const envHome = String((env && env.BENNY_HOME) || "").trim();
  if (envHome) {
    return envHome;
  }
  const configured = String(config.bennyHome || "").trim();
  return configured || defaultHome || "";
}

// Decide whether the supervisor should manage a local runtime.
function shouldUseBundledRuntime({ bundleDir, env = {}, config = {} } = {}) {
  if (!bundleDir) {
    return { use: false, reason: "no-bundle" };
  }
  const runtimeBaseUrl = String(env.RUNTIME_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!DEFAULT_RUNTIME_BASE_URLS.has(runtimeBaseUrl)) {
    return { use: false, reason: "remote-runtime" };
  }
  if (config.useBundledRuntime === false) {
    return { use: false, reason: "disabled-by-config" };
  }
  return { use: true, reason: "ok" };
}

// A bundle is usable only when the real binaries are present (a manifest-only
// dev build ships just bundle.json + requirements → must NOT be spawned).
function isBundleComplete(bundleDir, platform = process.platform) {
  if (!bundleDir) return false;
  const p = bundlePaths(bundleDir, platform);
  return [p.python, p.neo4jBin, p.javaHome, p.benny].every((target) => {
    try {
      return fs.existsSync(target);
    } catch {
      return false;
    }
  });
}

// Platform-specific paths inside the bundle.
function bundlePaths(bundleDir, platform = process.platform) {
  const isWin = platform === "win32";
  return {
    python: path.join(bundleDir, "python", isWin ? "python.exe" : path.join("bin", "python3")),
    java: path.join(bundleDir, "jre", "bin", isWin ? "java.exe" : "java"),
    javaHome: path.join(bundleDir, "jre"),
    neo4jHome: path.join(bundleDir, "neo4j"),
    neo4jBin: path.join(bundleDir, "neo4j", "bin", isWin ? "neo4j.bat" : "neo4j"),
    site: path.join(bundleDir, "site"),
    benny: path.join(bundleDir, "benny")
  };
}

// Render a Neo4j 5 config that points data/logs into the writable BENNY_HOME and
// disables auth (single-user local DB → the API connects with its defaults).
function renderNeo4jConf(bennyHome) {
  const graph = path.join(bennyHome, "data", "graph").replace(/\\/g, "/");
  return [
    `server.directories.data=${graph}/data`,
    `server.directories.logs=${graph}/logs`,
    "server.default_listen_address=127.0.0.1",
    "server.bolt.listen_address=:7687",
    "server.http.listen_address=:7474",
    "dbms.security.auth_enabled=false",
    ""
  ].join("\n");
}

// Build the spawn spec for native Neo4j (JRE + conf under BENNY_HOME).
function buildNeo4jSpawn({ bundleDir, bennyHome, platform = process.platform, env = {} }) {
  const p = bundlePaths(bundleDir, platform);
  const confDir = path.join(bennyHome, "neo4j-conf");
  return {
    command: p.neo4jBin,
    args: ["console"],
    env: {
      ...env,
      JAVA_HOME: p.javaHome,
      NEO4J_HOME: p.neo4jHome,
      NEO4J_CONF: confDir
    },
    confDir
  };
}

// Build the spawn spec for the FastAPI server via the bundled Python.
function buildApiSpawn({
  bundleDir,
  bennyHome,
  platform = process.platform,
  env = {},
  hmacKey = ""
}) {
  const p = bundlePaths(bundleDir, platform);
  const pythonPath = [p.site, p.benny].join(path.delimiter);
  const childEnv = {
    ...env,
    BENNY_HOME: bennyHome,
    PYTHONPATH: pythonPath,
    NEO4J_URI: env.NEO4J_URI || "bolt://localhost:7687"
  };
  if (hmacKey) {
    childEnv.BENNY_HMAC_KEY = hmacKey;
  }
  return {
    command: p.python,
    args: [
      "-m",
      "uvicorn",
      "benny.api.server:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(DEFAULT_API_PORT)
    ],
    env: childEnv
  };
}

// Read the per-install HMAC key written by `benny init` (home.py), if present.
function readInstallHmacKey(bennyHome) {
  try {
    const value = fs.readFileSync(path.join(bennyHome, "state", "hmac-key"), "utf8").trim();
    return value || "";
  } catch {
    return "";
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ── default real spawn / probe / init implementations ───────────────── */

// Resolve how to actually invoke a spawn spec. On Windows, Node refuses to
// spawn a .bat/.cmd directly (EINVAL — CVE-2024-27980), and neo4j ships as
// neo4j.bat. Route batch files through cmd.exe with verbatim args; `cmd /s /c`
// strips the outer quote pair, so a path with spaces ("Program Files\Space
// Agent") survives. (Using shell:true with an args array is deprecated, DEP0190,
// so we build the command line ourselves.) Pure + exported for unit testing.
function resolveSpawnInvocation(spec, platform = process.platform) {
  const isWinBatch = platform === "win32" && /\.(bat|cmd)$/i.test(spec.command || "");
  if (isWinBatch) {
    const line = [`"${spec.command}"`, ...(spec.args || [])].join(" ");
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", line],
      options: {
        env: spec.env,
        stdio: "ignore",
        detached: false,
        windowsHide: true,
        windowsVerbatimArguments: true
      }
    };
  }
  return {
    command: spec.command,
    args: spec.args,
    options: { env: spec.env, stdio: "ignore", detached: false, windowsHide: true }
  };
}

function defaultSpawn(_name, spec) {
  const inv = resolveSpawnInvocation(spec);
  // Capture child stdout/stderr to a log file so failures in the bundled runtime
  // are diagnosable (the alternative, stdio:"ignore", hid real errors — e.g. a
  // missing dep or a Neo4j bind failure — behind a silent dead process).
  if (spec.logFile) {
    try {
      fs.mkdirSync(path.dirname(spec.logFile), { recursive: true });
      const fd = fs.openSync(spec.logFile, "a");
      inv.options.stdio = ["ignore", fd, fd];
    } catch {
      /* fall back to whatever resolveSpawnInvocation set */
    }
  }
  return spawn(inv.command, inv.args, inv.options);
}

async function defaultProbe(service) {
  const url =
    service === "neo4j"
      ? `http://127.0.0.1:${DEFAULT_NEO4J_HTTP_PORT}`
      : `http://127.0.0.1:${DEFAULT_API_PORT}/api/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok || response.status === 401; // neo4j http answers even pre-auth
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/* ── supervisor ──────────────────────────────────────────────────────── */

/**
 * Create a runtime supervisor. Most collaborators are injectable for testing:
 *   spawnFn(name, spec) -> child (EventEmitter w/ .kill(signal), .pid)
 *   probeFn(service) -> Promise<boolean>     ("neo4j" | "api")
 *   initFn({ bundleDir, bennyHome }) -> Promise<void>   (first-run benny init)
 */
function createRuntimeSupervisor(options = {}) {
  const {
    resourcesPath = "",
    bennyHome: defaultBennyHome,
    config = {},
    env = process.env,
    platform = process.platform,
    spawnFn = defaultSpawn,
    probeFn = defaultProbe,
    initFn = defaultInit,
    logger = console,
    readyTimeoutMs = 60000,
    probeIntervalMs = 1000,
    maxRestarts = 5,
    backoffMsFn = (attempt) => Math.min(15000, 1000 * 2 ** (attempt - 1)),
    isBundleCompleteFn = isBundleComplete,
    isBundleInstalledFn = isBundleInstalled,
    killTreeFn = hardKillChild,
    appVersion = "",
    fetchFn = ensureRuntimeBundle,
    onStatus = null,
    // T-061 (carry C1-01): liveness by HEALTH, not pid. Benny once sat for 1h+ with its event
    // loop pinned and connections refused while its pid lived, so no exit ever fired a restart.
    // After `watchdogFailures` consecutive failed /api/health probes (every `watchdogIntervalMs`)
    // the API tree is killed and the normal exit → backoff → restart path takes over.
    // 0 disables. Default 10 × 30 s = 5 min of refused health before a restart.
    watchdogIntervalMs = 30000,
    watchdogFailures = 10
  } = options;

  const bundleDir = options.bundleDir || resolveBundleDir(resourcesPath);
  const bennyHome = resolveManagedBennyHome(defaultBennyHome, config, env);
  const children = new Map(); // service -> { child, spec, restarts }
  let stopping = false;
  let started = false;
  let watchdog = null;

  function startWatchdog() {
    if (!watchdogIntervalMs || !watchdogFailures || watchdog) return;
    let failed = 0;
    let busy = false;
    watchdog = setInterval(async () => {
      if (stopping || busy) return;
      busy = true;
      try {
        if (await probeFn("api")) {
          failed = 0;
          return;
        }
        failed += 1;
        if (failed < watchdogFailures) return;
        failed = 0;
        const entry = children.get("api");
        if (!entry || !entry.child) return;
        logger.error?.(
          `[runtime] api failed ${watchdogFailures} health probes in a row (pid alive, not answering); killing it so it restarts.`
        );
        killTreeFn(entry.child);
      } finally {
        busy = false;
      }
    }, watchdogIntervalMs);
    if (typeof watchdog.unref === "function") watchdog.unref();
  }

  // Whether we WANT to manage a bundled runtime. Completeness is checked
  // separately (after the first-run fetch) because the bundle is downloaded
  // lazily, not shipped — so "not present yet" must not disable management.
  function gate() {
    return shouldUseBundledRuntime({ bundleDir, env, config });
  }

  async function waitReady(service) {
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (stopping) return false;
      if (await probeFn(service)) return true;
      await delay(probeIntervalMs);
    }
    return false;
  }

  function attachRestart(service, spec) {
    const entry = children.get(service);
    if (!entry || !entry.child || typeof entry.child.once !== "function") return;
    entry.child.once("exit", (code, signal) => {
      if (stopping) return;
      entry.restarts = (entry.restarts || 0) + 1;
      if (entry.restarts > maxRestarts) {
        logger.error?.(
          `[runtime] ${service} exited (${signal || code}) and exceeded ${maxRestarts} restarts; giving up.`
        );
        return;
      }
      const backoff = backoffMsFn(entry.restarts);
      logger.warn?.(
        `[runtime] ${service} exited (${signal || code}); restarting in ${backoff}ms (attempt ${entry.restarts}).`
      );
      setTimeout(() => {
        if (stopping) return;
        void launch(service, spec);
      }, backoff);
    });
  }

  function launch(service, spec) {
    const child = spawnFn(service, spec);
    const prev = children.get(service);
    children.set(service, { child, spec, restarts: prev ? prev.restarts : 0 });
    attachRestart(service, spec);
    return child;
  }

  async function start() {
    const decision = gate();
    if (!decision.use) {
      logger.log?.(`[runtime] Not managing a bundled runtime (${decision.reason}).`);
      return { managed: false, reason: decision.reason };
    }
    if (started) {
      return { managed: true, reason: "already-started" };
    }
    started = true;
    stopping = false;

    // Clean up any lingering processes on ports 8005, 7474, and 7687
    try {
      await cleanOrphanedPort(DEFAULT_API_PORT, bundleDir, logger);
      await cleanOrphanedPort(DEFAULT_NEO4J_HTTP_PORT, bundleDir, logger);
      await cleanOrphanedPort(7687, bundleDir, logger);
    } catch (err) {
      logger.warn?.(`[runtime] Pre-flight port cleanup failed: ${err.message}`);
    }

    // Download + extract the runtime bundle into the per-user dir when it's
    // missing OR when the installed bundle doesn't match the current app version.
    // The old gate checked completeness only (files exist), so an app UPDATE
    // never refreshed an intact-but-older bundle — the user had to delete the
    // dir by hand to force a re-fetch. Version-aware now; idempotent + non-fatal
    // (offline → run the existing bundle and retry next launch).
    const needsFetch =
      Boolean(appVersion) &&
      Boolean(fetchFn) &&
      !isBundleInstalledFn(bundleDir, appVersion, fs.existsSync, platform);
    if (needsFetch) {
      const updating = isBundleCompleteFn(bundleDir, platform);
      logger.log?.(
        updating
          ? `[runtime] runtime is out of date; updating to ${appVersion}…`
          : "[runtime] runtime not installed yet; downloading on first launch…"
      );
      onStatus?.({ phase: "downloading" });
      try {
        const result = await fetchFn({ destDir: bundleDir, version: appVersion, platform, logger });
        if (!result || !result.ok) {
          logger.warn?.(
            `[runtime] runtime download did not complete (${result ? result.reason : "error"}).`
          );
        }
      } catch (error) {
        logger.warn?.(`[runtime] runtime download error: ${error.message || error}`);
      }
    }

    // If the bundle still isn't complete (e.g. offline first run), don't try to
    // spawn anything — the shell runs in proxy mode; we retry on the next launch.
    if (!isBundleCompleteFn(bundleDir, platform)) {
      started = false;
      logger.warn?.("[runtime] bundled runtime unavailable; will retry on next launch.");
      onStatus?.({ phase: "unavailable" });
      return { managed: false, reason: "bundle-unavailable" };
    }
    onStatus?.({ phase: "starting" });

    // First-run: initialise the writable BENNY_HOME (dirs, config, hmac-key).
    try {
      fs.mkdirSync(bennyHome, { recursive: true });
      if (!fs.existsSync(path.join(bennyHome, "state", "profile-lock"))) {
        await initFn({ bundleDir, bennyHome, platform, env });
      }
    } catch (error) {
      logger.warn?.(`[runtime] benny init skipped: ${error.message || error}`);
    }

    const logDir = path.join(bennyHome, "logs");
    try {
      fs.mkdirSync(logDir, { recursive: true });
    } catch {
      /* best-effort */
    }

    // Neo4j first (the API connects to it lazily, but graphs need it up).
    const neo4jSpec = buildNeo4jSpawn({ bundleDir, bennyHome, platform, env });
    neo4jSpec.logFile = path.join(logDir, "neo4j.log");
    try {
      fs.mkdirSync(neo4jSpec.confDir, { recursive: true });
      fs.writeFileSync(
        path.join(neo4jSpec.confDir, "neo4j.conf"),
        renderNeo4jConf(bennyHome),
        "utf8"
      );
    } catch (error) {
      logger.warn?.(`[runtime] could not write neo4j.conf: ${error.message || error}`);
    }
    launch("neo4j", neo4jSpec);
    const neo4jReady = await waitReady("neo4j");
    if (!neo4jReady) {
      logger.warn?.(
        "[runtime] Neo4j did not report healthy in time; graphs may be unavailable until it does."
      );
    }

    // Then the API.
    const apiSpec = buildApiSpawn({
      bundleDir,
      bennyHome,
      platform,
      env,
      hmacKey: readInstallHmacKey(bennyHome)
    });
    apiSpec.logFile = path.join(logDir, "api.log");
    launch("api", apiSpec);
    const apiReady = await waitReady("api");
    startWatchdog();

    onStatus?.({ phase: apiReady ? "running" : "degraded", neo4jReady, apiReady });
    return {
      managed: true,
      reason: "started",
      neo4jReady,
      apiReady,
      services: [...children.keys()]
    };
  }

  async function stop({ graceMs = 6000 } = {}) {
    stopping = true;
    if (watchdog) clearInterval(watchdog);
    watchdog = null;
    const entries = [...children.values()];
    children.clear();
    started = false;
    await Promise.all(
      entries.map(({ child }) =>
        stopChild(child, graceMs, logger, { platform, killTree: killTreeFn })
      )
    );
    onStatus?.({ phase: "stopped" });
  }

  async function restart() {
    await stop();
    return start();
  }

  return {
    bundleDir,
    bennyHome,
    get managed() {
      return gate().use;
    },
    gate,
    start,
    stop,
    restart,
    // Everything the tray needs to open a console wired to the BUNDLED Python +
    // this install's BENNY_HOME (so "Open Benny CLI" works with zero external
    // install). `complete` is false for a manifest-only dev build.
    cliContext() {
      const p = bundlePaths(bundleDir, platform);
      return {
        python: p.python,
        site: p.site,
        benny: p.benny,
        bennyHome,
        complete: Boolean(bundleDir) && isBundleCompleteFn(bundleDir, platform)
      };
    },
    status() {
      return { managed: gate().use, started, services: [...children.keys()] };
    }
  };
}

// Hard-kill a child. On Windows, kill the whole process TREE: the bundled Neo4j
// runs as cmd.exe → neo4j.bat → java, and killing only cmd.exe orphans java
// (which keeps holding bolt 7687, breaking the next launch). taskkill /T does
// the tree; /F forces it.
function hardKillChild(child) {
  try {
    if (process.platform === "win32" && child && child.pid) {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
    } else if (child && typeof child.kill === "function") {
      child.kill("SIGKILL");
    }
  } catch {
    /* ignore */
  }
}

function stopChild(
  child,
  graceMs,
  logger = console,
  { platform = process.platform, killTree = hardKillChild } = {}
) {
  return new Promise((resolve) => {
    if (!child || typeof child.kill !== "function") {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish();
    }, graceMs);
    if (typeof child.once === "function") {
      child.once("exit", finish);
    }
    try {
      if (platform === "win32") {
        // No graceful signal reaches a windowless cmd/java tree; tree-kill now.
        killTree(child);
      } else {
        child.kill("SIGTERM");
      }
    } catch (error) {
      logger.warn?.(`[runtime] error stopping child: ${error.message || error}`);
      finish();
    }
  });
}

// Default first-run init: run the bundled python's `benny_cli init` so the
// writable BENNY_HOME gets dirs, config, and the per-install hmac-key.
async function defaultInit({
  bundleDir,
  bennyHome,
  platform = process.platform,
  env = process.env
}) {
  const p = bundlePaths(bundleDir, platform);
  await new Promise((resolve, reject) => {
    // `benny_cli init` REQUIRES --home and --profile. We run Neo4j + the API
    // natively (no Docker), so the "native" profile is the correct layout; it
    // still seeds state/hmac-key (the per-install signing key the API uses).
    const child = spawn(
      p.python,
      ["-m", "benny_cli", "init", "--home", bennyHome, "--profile", "native"],
      {
        env: { ...env, BENNY_HOME: bennyHome, PYTHONPATH: [p.site, p.benny].join(path.delimiter) },
        stdio: "ignore",
        windowsHide: true
      }
    );
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
}

module.exports = {
  createRuntimeSupervisor,
  resolveBundleDir,
  resolveManagedBennyHome,
  shouldUseBundledRuntime,
  isBundleComplete,
  bundlePaths,
  renderNeo4jConf,
  buildNeo4jSpawn,
  buildApiSpawn,
  readInstallHmacKey,
  resolveSpawnInvocation,
  __testing: { stopChild, hardKillChild, DEFAULT_RUNTIME_BASE_URLS }
};
