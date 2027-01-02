#!/usr/bin/env node
// T-101: `cycle.mjs run` — one whole LONGVIEW cycle, from the newest sessions to the checked books.
//   node scripts/longview/cycle.mjs run [--dry-run] [--foreground]   start the next cycle, or go on with the open one
//   node scripts/longview/cycle.mjs status            where it is, what it waits for
// It works out the cycle number, the code version and the newest export by itself, freezes them in
// <private workspace>/longview/cycles/run/<C n>.json and keeps going: see lib/cycle_run.mjs.
// Promotion and publishing are never part of it: those are the owner's.
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawn, spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { config, projectRoot } from "./lib/config.mjs";
import { nextCycleId } from "./lib/cycle.mjs";
import { fill, readWorkflow, runSteps, supervise } from "./lib/cycle_run.mjs";

const bennyHome = config.BENNY_HOME;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(process.argv[2] === "run" || process.argv[2] === "status" ? 3 : 2);
const mode = process.argv[2] === "status" ? "status" : "run";
const DRY = args.includes("--dry-run");
const KIT =
  process.env.HOME_CODE_DIR || path.join(os.homedir(), "OneDrive", "binary16", "home_code");
const KNOW = process.env.LONGVIEW_KNOWLEDGE || "F:\\knowledge";
const w = readWorkflow(
  JSON.parse(fs.readFileSync(path.join(HERE, "workflows", "longview.json"), "utf8"))
);
const wsDir = (a) => path.join(bennyHome, "workspaces", w.workspaces[a]);
const cyclesDir = path.join(wsDir("private"), "longview", "cycles");
const runDir = path.join(cyclesDir, "run");
const logs = path.join(bennyHome, "logs");
const readJ = (f, d = null) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return d;
  }
};
const git = (...a) =>
  execFileSync("git", a, { cwd: projectRoot, encoding: "utf8", windowsHide: true }).trim();
const id = nextCycleId(cyclesDir); // a cycle gets its manifest when it is closed: until then it is the open one
const file = path.join(runDir, `${id}.json`);
const save = (st) => {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(st, null, 1) + "\n");
  fs.renameSync(file + ".tmp", file);
};
const log = path.join(logs, `longview-${id.toLowerCase()}.log`);
const say = (m) => {
  const l = `${new Date().toISOString()} ${m}`;
  if (!DRY) fs.appendFileSync(log, l + "\n");
  console.log(l);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** What this cycle is: decided once, at its start. */
function fresh() {
  const exports = fs.existsSync(path.join(KNOW, "takeout", "summaries"))
    ? fs.readdirSync(path.join(KNOW, "takeout", "summaries")).filter((f) => f.endsWith(".json"))
    : [];
  return {
    schema: "longview.cycle-run/1",
    cycle: id,
    workflow: w.id,
    started: new Date().toISOString(),
    day: new Date().toISOString().slice(0, 10),
    code: git("rev-parse", "HEAD"),
    tree: path.join(path.dirname(projectRoot), `run-${id}`),
    export:
      exports
        .sort()
        .pop()
        ?.replace(/\.json$/, "") || null,
    done: {},
    from: {}
  };
}
const st = readJ(file) || fresh();

if (mode === "status") {
  const left = w.steps.filter((s) => !st.done[s.id]).map((s) => s.id);
  console.log(
    JSON.stringify(
      {
        cycle: id,
        started: readJ(file) ? st.started : null,
        running: !!st.pid && alive(st.pid),
        done: w.steps.length - left.length,
        of: w.steps.length,
        now: st.now || null,
        phase: st.from[st.now] || null,
        stopped: st.stopped || null,
        finished: st.finished || null,
        waits_for_owner: st.finished ? w.owner : []
      },
      null,
      1
    )
  );
} else if (args.includes("--inside")) process.exit(await inside());
else if (args.includes("--supervise")) await overseer();
else await start();

async function start() {
  if (st.finished)
    return console.log(`${id} is finished; the owner decides: ${w.owner.join(", ")}`);
  if (st.pid && alive(st.pid)) return console.log(`${id} is already running (pid ${st.pid})`);
  if (DRY) {
    console.log(`${id}: code ${st.code.slice(0, 8)}, export ${st.export}, runs in ${st.tree}`);
    for (const s of w.steps) {
      const what = s.run ? fill(s.run, vars(s)).join(" ") : s.kind;
      console.log(`  ${st.done[s.id] ? "done" : "plan"}  ${s.id}: ${what}`);
    }
    return console.log(`  then the owner: ${w.owner.join(", ")}`);
  }
  if (git("status", "--porcelain")) {
    console.error(`${id} not started: this code has changes that are not committed`);
    process.exit(2);
  }
  // a folder of its own, at the frozen code: work on the code goes on beside it
  if (!fs.existsSync(st.tree)) git("worktree", "add", "--detach", st.tree, st.code);
  const own = path.join(st.tree, "scripts", "longview", "cycle_run.mjs");
  if (args.includes("--foreground")) {
    // for a caller that keeps the job itself and wants to hear how it ended
    save({ ...st, pid: process.pid });
    const c = spawn(process.execPath, [own, "--supervise"], { cwd: st.tree, stdio: "inherit" });
    const code = await new Promise((ok) => c.on("exit", ok));
    process.exit(code ?? 1);
  }
  const out = fs.openSync(log, "a");
  const c = spawn(process.execPath, [own, "--supervise"], {
    cwd: st.tree,
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true
  });
  c.unref();
  save({ ...st, pid: c.pid });
  console.log(`${id} started (pid ${c.pid}); log ${log}`);
}

async function overseer() {
  const name = id.toLowerCase();
  const receipt = path.join(path.dirname(bennyHome), "runs", `${name}-receipt.json`);
  const env = path.join(path.dirname(bennyHome), "runs", "longview-env.cmd");
  const inner = `call ${env} && node scripts\\longview\\cycle_run.mjs --inside`;
  const why = await supervise({
    say,
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    state: () => readJ(file, st),
    chain: () => {
      fs.rmSync(receipt, { force: true }); // an old answer must not pass for this one
      const a = ["--name", name, "--cwd", st.tree, "--cmd", inner, "--foreground"];
      spawnSync(process.execPath, [path.join(KIT, "scripts", "run-chain.mjs"), ...a], {
        cwd: KIT,
        stdio: "ignore",
        windowsHide: true
      });
      return readJ(receipt, {}).outcome || "no receipt";
    }
  });
  const end = readJ(file, st);
  delete end.pid;
  save({ ...end, result: why });
  say(`${id}: ${why}`);
  process.exitCode = why === "finished" ? 0 : 1;
}

function vars(s) {
  return {
    export: st.export,
    private: w.workspaces.private,
    public: w.workspaces.public,
    spine: st.export && path.join(KNOW, "takeout", "spine", st.export, s.audience || "private")
  };
}

async function inside() {
  const guard = await import(pathToFileURL(path.join(KIT, "scripts", "lib", "mem-guard.mjs")).href);
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const tree = git("rev-parse", "HEAD");
  if (tree !== st.code || git("status", "--porcelain")) {
    say(`${id}: the run folder is not at the frozen code ${st.code.slice(0, 8)}`);
    return 2;
  }
  const envOf = (s) => ({
    LONGVIEW_WORKSPACE: w.workspaces[s.audience || "private"],
    LONGVIEW_AUDIENCE: s.audience || "private",
    LONGVIEW_CYCLE: id, // withdrawn cards get an area of this cycle
    LONGVIEW_CYCLES_DIR: cyclesDir, // the public book tells of the same cycles
    LONGVIEW_WINDOW_PAUSE_MS: "2000",
    LONGVIEW_PREFLIGHT_RECORD: st.preflight || ""
  });
  const node = (a, env, out, onStart = () => {}) =>
    new Promise((ok) => {
      const fd = fs.openSync(out, "a");
      const c = spawn(process.execPath, a, {
        cwd: projectRoot,
        stdio: ["ignore", fd, fd],
        windowsHide: true,
        env: { ...process.env, ...env }
      });
      fs.closeSync(fd);
      c.on("exit", (code) => ok(code ?? 1));
      c.on("error", () => ok(1));
      onStart(c);
    });
  const short = path.join(logs, `longview-${id.toLowerCase()}-short.log`);
  let model = null;
  let loaded = Date.now();
  const recover = () => {
    guard.loadOneSlot(w.model.split("/").pop(), 36352);
    model = guard.sample().modelGb;
    loaded = Date.now();
  };
  return runSteps(w, st, {
    say,
    save,
    sleep,
    recover,
    time: () => new Date().toISOString(),
    waitForMemory: () => guard.waitForFree({ freeGb: guard.freeGb, sleep }),
    run: (s) =>
      node(["scripts/longview/" + s.run[0], ...fill(s.run.slice(1), vars(s))], envOf(s), short),
    async preflight(s) {
      for (const [f, ...a] of s.repair || []) {
        const code = await node([`scripts/${f}`, ...a], envOf(s), short);
        if (code) say(`${f}: exit ${code}`); // what it leaves open, the checks below say
      }
      const { syncStore } = await import("./lib/store.mjs");
      try {
        say(`newest sessions: ${JSON.stringify(await syncStore())}`);
      } catch (e) {
        say(`session sync failed: ${String(e.message).slice(-200)}`);
      }
      const dir = path.join(cyclesDir, "preflight");
      const t = Date.now();
      const code = await node(
        ["scripts/longview/cycle.mjs", "preflight", "--for", id, "--save"],
        envOf(s),
        short
      );
      const rec = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(`${id}__`) && f.endsWith(".json"))
        .filter((f) => fs.statSync(path.join(dir, f)).mtimeMs >= t)
        .sort()
        .pop();
      if (code !== 0 || !rec) return false;
      st.preflight = path.join(dir, rec);
      return true;
    },
    async stale(s) {
      const { staleFiles } = await import("./lib/public_index.mjs");
      const inv = readJ(path.join(wsDir(s.audience), "longview", "inventory.json"), []);
      return staleFiles(
        wsDir(s.audience),
        inv.map((x) => x.id)
      ).length;
    },
    async build(s, at) {
      // the new book lies beside the edition with the SAD, never in its place: promotion is the owner's
      const base = `iterations/${st.day}-${id.toLowerCase()}-${s.audience}`;
      const dir = s.role === "challenger" ? `${base}-challenger` : base;
      const out = path.join(wsDir(s.audience), "data_out");
      const own = path.join(logs, `longview-${id.toLowerCase()}-${s.id}.log`);
      const size = fs.existsSync(own) ? fs.statSync(own).size : 0;
      const sections = () => {
        const d = path.join(out, dir, "sections");
        return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".md")).length : 0;
      };
      const sad = path.join(out, "togaf_epic_v7_state.json");
      const sadAt = () => (fs.existsSync(sad) ? fs.statSync(sad).mtimeMs : 0);
      const progress = () => sections() * 1e6 + (Math.round(sadAt() / 1e3) % 1e6);
      const resume = at === "sad" && sadAt() > Date.parse(st.started);
      const a = ["scripts/longview/pipeline.mjs", "--tag", w.tag, "--yes", "--auto-resume"];
      if (at) a.push("--from", at);
      if (resume) a.push("--resume");
      a.push(...(s.args || []));
      if (model == null) model = guard.sample().modelGb;
      let ended = false;
      let watching = Promise.resolve(null);
      const env = {
        ...envOf(s),
        LONGVIEW_OPUS_DIR: dir,
        LONGVIEW_EDITION_ROLE: s.role,
        LONGVIEW_TAKEOUT_SPINE: vars(s).spine || "",
        BENNY_DEFAULT_MODEL: w.model
      };
      say(`${s.id}: pipeline${at ? ` from ${at}` : ""}`);
      const code = await node(a, env, own, (c) => {
        watching = guard.watch(
          {
            exited: () => ended,
            progress,
            freeGb: guard.freeGb,
            sample: guard.sample,
            phase: () => guard.lastPhase(guard.readFrom(own, size)),
            stop: () => guard.stopTree(c.pid),
            sleep,
            say
          },
          { freshGb: model, sinceLoadMin: () => (Date.now() - loaded) / 60e3 }
        );
      });
      ended = true;
      const hit = await watching;
      const text = guard.readFrom(own, size);
      const stop = hit?.phase || [...text.matchAll(/Stopped at '([a-z]+)'/g)].pop()?.[1] || null;
      return { code, stop, progress: progress(), guard: !!hit && code !== 0 };
    }
  });
}
