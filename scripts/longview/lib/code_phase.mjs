// T-050 (C2, 2026-12-20): the LONGVIEW `code` phase, made explicit and testable.
//
// What went wrong: `code` reused the whole `benny enrich` plan, so it re-ran rag_ingest over all
// 447 cards (about 2.5 h; the `graph` phase had already indexed them) and deep_synthesis. The
// caller killed it at a fixed 60 min while the CLI was correctly following the server task
// (stall 20 min, cap 6 h). Two clocks, two owners: the shorter, dumber one always won.
//
// F1: the code phase runs only the code tasks.
// F2: ONE time owner. benny_cli's progress-aware waits (BENNY_TASK_STALL_S / BENNY_TASK_CAP_S)
//     decide when work is stuck; this caller only keeps a backstop that is always LATER than the
//     inner cap, so it can never cut off a job that is still making progress.

/** Tasks the code phase must not run: the graph phase already ingested the cards. */
export const CODE_PHASE_SKIP_TASKS = Object.freeze(["pdf_extract", "rag_ingest", "deep_synthesis"]);

export const DEFAULT_TASK_CAP_S = 6 * 3600; // must match benny_cli.py BENNY_TASK_CAP_S default
export const BACKSTOP_MARGIN_S = 30 * 60;

/** argv for `python benny_cli.py ...` in the code phase. */
export function codeEnrichArgs(workspace, src = "src/prime-silo") {
  return [
    "benny_cli.py",
    "enrich",
    "--workspace",
    workspace,
    "--src",
    src,
    "--skip-tasks",
    CODE_PHASE_SKIP_TASKS.join(","),
    "--run"
  ];
}

/** The inner time owner's cap, in seconds, as benny_cli will read it from the same env. */
export function innerTaskCapS(env = process.env) {
  const v = Number(env.BENNY_TASK_CAP_S);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TASK_CAP_S;
}

/** Outer backstop (ms): strictly after the inner cap, never a competing clock. */
export function codePhaseBackstopMs(env = process.env) {
  return (innerTaskCapS(env) + BACKSTOP_MARGIN_S) * 1000;
}

/** True when spawnSync stopped the child because the backstop fired. */
export function hitBackstop(r) {
  return Boolean(
    r && ((r.error && r.error.code === "ETIMEDOUT") || (r.status === null && r.signal))
  );
}
