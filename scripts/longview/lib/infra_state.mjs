// T-050 F6d — tell "busy" from "not listening" (C2, 2026-12-21).
//
// A probe that times out means Benny accepted the connection but is slow (busy):
// waiting is right. A refused connection means nothing listens on the port: either
// the process is down (the app's supervisor restarts it within a minute or two) or
// it is alive but deaf (its listening socket was closed — C2's case). A deaf server
// never comes back by itself, so after a short grace the run stops with a clear
// "restart Benny" instead of waiting 90 minutes. Restarting is an owner action
// (service.restart); the pipeline never restarts services itself.

export const DEFAULT_NOT_LISTENING_GRACE_MS = 10 * 60 * 1000;

/** Classify one probe result: "up" | "busy" | "not_listening" | "down". */
export function bennyState(p) {
  if (p && p.ok) return "up";
  if (p && p.code === "ECONNREFUSED") return "not_listening";
  if (p && p.code === "TIMEOUT") return "busy";
  return "down";
}

/** Error code of a failed fetch: "TIMEOUT" for an abort, else the socket code. */
export function probeErrorCode(e) {
  if (e && (e.name === "AbortError" || e.name === "TimeoutError")) return "TIMEOUT";
  const c = e && e.cause;
  if (c && c.code) return c.code;
  if (c && Array.isArray(c.errors) && c.errors[0] && c.errors[0].code) return c.errors[0].code;
  return (e && e.code) || "";
}

export function notListeningGraceMs(env = process.env) {
  const v = Number(env.LONGVIEW_NOT_LISTENING_GRACE_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_NOT_LISTENING_GRACE_MS;
}

/**
 * Track how long Benny has been not listening. Returns
 * { since, giveUp } — since = first not-listening time in the current streak
 * (null when listening or busy), giveUp = the streak has lasted >= graceMs.
 */
export function trackNotListening(prevSince, state, now, graceMs) {
  if (state !== "not_listening") return { since: null, giveUp: false };
  const since = prevSince ?? now;
  return { since, giveUp: now - since >= graceMs };
}
