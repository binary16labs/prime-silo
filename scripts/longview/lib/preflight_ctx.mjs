// The real-machine context for the V8 preflight (lib/preflight.mjs), shared by
// `cycle.mjs preflight` and `pipeline.mjs --cycle` so both judge the same world.
import fs from "fs";
import path from "path";
import { config, projectRoot, stateDir, workspaceDir } from "./config.mjs";
import { checkRuntimePython } from "./runtime_py.mjs";
import { nextCycleId } from "./cycle.mjs";
import { runPreflight } from "./preflight.mjs";

export function preflightContext({ target = null, only = null } = {}) {
  const ws = workspaceDir();
  const cyclesDir = path.join(ws, "longview", "cycles");
  const models = [];
  const seen = new Set();
  const add = (role, id, base) => {
    const k = `${id}@${base}`;
    if (!id || seen.has(k)) return;
    seen.add(k);
    models.push({ role, id, base });
  };
  add("agent", config.LONGVIEW_MODEL, config.LLM_BASE_URL);
  add("ingest", config.INGEST_MODEL, config.LLM_BASE_URL);
  add("embed", config.EMBED_MODEL, config.EMBED_BASE || config.LLM_BASE_URL);
  return {
    target: target || nextCycleId(cyclesDir),
    only,
    workspace: ws,
    projectRoot,
    endpoints: { llm: config.LLM_BASE_URL, embed: config.EMBED_BASE, benny: config.BENNY_API_BASE },
    models,
    bennyApi: config.BENNY_API_BASE,
    runtimeCheck: () => checkRuntimePython(path.join(projectRoot, "runtime")),
    lockFile: stateDir("runner.lock"),
    quarantineFile: path.join(ws, "longview", "quarantine.json"),
    closeoutScript: path.join(projectRoot, "scripts", "estate_session_closeout.mjs"),
    backupRoot: process.env.ESTATE_BACKUP_ROOT || "F:\\backups",
    maxAgeHours: Number(process.env.LONGVIEW_PREFLIGHT_PROVENANCE_MAX_H || 72)
  };
}

/** Run against the real machine; optionally keep the record under cycles/preflight/ (new file each time). */
export async function realPreflight({ target, only, save = false } = {}) {
  const ctx = preflightContext({ target, only });
  const r = await runPreflight(ctx);
  if (save) {
    const dir = path.join(ctx.workspace, "longview", "cycles", "preflight");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, `${r.target}__${r.at.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(p, JSON.stringify(r, null, 2) + "\n", { flag: "wx" });
    r.saved = p;
  }
  return r;
}

export function printPreflight(r, log = console.log) {
  log(
    `preflight for ${r.target}: ${r.ok ? "\x1b[32mREADY\x1b[0m" : "\x1b[31mNOT READY\x1b[0m"} — ${r.passed} pass · ${r.failed} fail${r.partial ? " · PARTIAL (subset — never ready)" : ""}`
  );
  for (const c of r.checks)
    log(`  ${c.verdict === "pass" ? "✓" : "✗"} ${c.id.padEnd(15)} ${c.detail}`);
  if (r.saved) log(`  record: ${r.saved}`);
}
