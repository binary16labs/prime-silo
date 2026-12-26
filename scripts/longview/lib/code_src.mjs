// T-050 F6g — the code phase scans the code the run is about, never a stale link.
//
// runCode made <ws>/src/prime-silo a junction ONCE (2026-11-17, to the OneDrive
// main tree) and reused it forever, so every later code graph — C2 included — was
// built from whatever OneDrive held, not the release under study, and the scan read
// files under OneDrive. Now the target is explicit (LONGVIEW_CODE_SRC, else the repo
// running the pipeline), a link pointing elsewhere is re-pointed, and a real
// directory in its place is refused (never deleted).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function desiredCodeSrc(env, projectRoot) {
  return path.resolve(env.LONGVIEW_CODE_SRC || projectRoot);
}

const norm = (p) =>
  path
    .resolve(p)
    .replace(/[\\/]+$/, "")
    .toLowerCase();

/** What to do with <target>: create | keep | retarget | refuse (a real folder sits there). */
export function junctionPlan(target, desired, fsImpl = fs) {
  let st;
  try {
    st = fsImpl.lstatSync(target);
  } catch {
    return { action: "create" };
  }
  if (!st.isSymbolicLink()) return { action: "refuse", reason: "a real directory, not a link" };
  let current = "";
  try {
    current = fsImpl.readlinkSync(target);
  } catch {
    return { action: "retarget", current: "(unreadable)" };
  }
  return norm(current) === norm(desired)
    ? { action: "keep", current }
    : { action: "retarget", current };
}

/** Make <target> a junction to <desired>. Removing a junction never touches its target's files. */
export function ensureJunction(target, desired, run = spawnSync, fsImpl = fs) {
  const plan = junctionPlan(target, desired, fsImpl);
  if (plan.action === "refuse") return { ok: false, ...plan };
  if (plan.action === "keep") return { ok: true, ...plan };
  if (plan.action === "retarget") {
    // rmdir on a junction removes the link only (no /s: never recursive)
    run("cmd", ["/c", "rmdir", target], { encoding: "utf8" });
    if (fsImpl.existsSync(target))
      return { ok: false, action: "retarget", reason: "old link could not be removed" };
  }
  run("cmd", ["/c", "mklink", "/J", target, desired], { encoding: "utf8" });
  const after = junctionPlan(target, desired, fsImpl);
  return after.action === "keep"
    ? { ok: true, action: plan.action, previous: plan.current || null }
    : { ok: false, action: plan.action, reason: "junction not created" };
}
