// T-064 (carry C0-02): re-home a session instead of duplicating it.
//
// memo-ray ids a Claude session by md5(file path) and every event by md5(path + line); an
// Antigravity session by md5(folder name) but its events by md5(path + line). So the SAME session
// read from a second place (a backup copy, a satellite ingest folder, the other machine) became a
// duplicate Claude session, or a doubled Antigravity timeline — 62 duplicate Claude entities had to
// be merged by hand in LONGVIEW, and one grown optimus conversation could not come in at all.
//
// Rule: a session has ONE home. The session id never changes (LONGVIEW cards point at it). When the
// same session turns up somewhere else:
//   - the other copy is bigger (it grew)  → re-home: the session moves there and its events are
//     REPLACED (old event entities removed, the new copy parsed once);
//   - the other copy is not bigger        → skip it: nothing is written, nothing doubles.
// Identity: Claude = the `sessionId` inside the log; Antigravity = the session folder name.

const fs = require("fs");
const path = require("path");

const PEEK_BYTES = 64 * 1024;

function samePath(a, b) {
  if (!a || !b) return false;
  return path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
}

function fileBytes(p) {
  try {
    return p ? fs.statSync(p).size : 0;
  } catch {
    return 0;
  }
}

/** The Claude `sessionId` written inside the log (first entry that carries one), or null. */
function peekClaudeSessionId(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(PEEK_BYTES);
    const n = fs.readSync(fd, buf, 0, PEEK_BYTES, 0);
    const lines = buf.toString("utf-8", 0, n).split("\n");
    if (n === PEEK_BYTES) lines.pop(); // the last line may be cut mid-way
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e.sessionId === "string" && e.sessionId) return e.sessionId;
      } catch {
        /* not JSON — keep looking */
      }
    }
  } catch {
    /* unreadable — no identity */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

function readEntity(entitiesDir, id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(entitiesDir, `${id}.json`), "utf-8"));
  } catch {
    return null;
  }
}

/** logSessionId → Claude Session entities, built from the index's session list (not every entity). */
function claudeHomesIndex(entitiesDir, sessionIds) {
  const homes = new Map();
  for (const id of sessionIds || []) {
    const s = readEntity(entitiesDir, id);
    if (!s || s.type !== "Session" || s.agent !== "Claude") continue;
    const key = s.metadata && s.metadata.logSessionId;
    if (!key) continue;
    if (!homes.has(key)) homes.set(key, []);
    homes.get(key).push(s);
  }
  // Oldest first: when old duplicates exist, the original keeps the identity.
  for (const list of homes.values())
    list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0) || (a.id < b.id ? -1 : 1));
  return homes;
}

/** Bytes of the copy the session currently lives in (recorded, else measured, else 0 = gone). */
function homeBytes(meta, pathKey, bytesKey) {
  if (meta && Number.isFinite(meta[bytesKey])) {
    const live = fileBytes(meta[pathKey]);
    return live || meta[bytesKey];
  }
  return fileBytes(meta && meta[pathKey]);
}

/**
 * Where a Claude log belongs.
 * @returns {{action: "path"|"same-home"|"rehome"|"skip-copy", id: string, from?: string}}
 *   path      — unknown identity or a new session: the old path-keyed id (unchanged behaviour)
 *   same-home — this file IS the session's home
 *   rehome    — this copy is bigger: move the session here and replace its events
 *   skip-copy — another copy is the home and this one is not bigger: write nothing
 */
function decideClaudeHome({ file, size, logSessionId, homes, pathId }) {
  if (!logSessionId) return { action: "path", id: pathId };
  const cands = homes.get(logSessionId) || [];
  if (!cands.length) return { action: "path", id: pathId };
  const mine = cands.find((e) => samePath(e.metadata && e.metadata.filePath, file));
  if (mine) return { action: "same-home", id: mine.id };
  const home = cands[0];
  const have = homeBytes(home.metadata, "filePath", "fileBytes");
  if (size > have)
    return { action: "rehome", id: home.id, from: home.metadata && home.metadata.filePath };
  return { action: "skip-copy", id: home.id };
}

/**
 * Where an Antigravity session folder belongs (the id is already the folder name).
 * @returns {"same-home"|"rehome"|"skip-copy"}
 */
function decideAntigravityHome({ existing, sessionPath, transcriptPath }) {
  const meta = existing && existing.metadata;
  if (!meta || !meta.sessionPath || samePath(meta.sessionPath, sessionPath)) return "same-home";
  const have = Number.isFinite(meta.transcriptBytes)
    ? fileBytes(meta.transcriptPath) || meta.transcriptBytes
    : fileBytes(meta.transcriptPath) ||
      fileBytes(path.join(meta.sessionPath, ".system_generated", "logs", "transcript.jsonl")) ||
      fileBytes(path.join(meta.sessionPath, ".system_generated", "logs", "transcript_full.jsonl"));
  return fileBytes(transcriptPath) > have ? "rehome" : "skip-copy";
}

/** Add or update a Claude Session entity inside the in-memory homes index (oldest first). */
function recordClaudeHome(homes, session) {
  if (!homes || !session || session.type !== "Session" || session.agent !== "Claude") return;
  const key = session.metadata && session.metadata.logSessionId;
  if (!key) return;
  const list = (homes.get(key) || []).filter((e) => e.id !== session.id);
  list.push(session);
  list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0) || (a.id < b.id ? -1 : 1));
  homes.set(key, list);
}

/**
 * Remove every event entity owned by a session (not the session itself) so the new home is parsed
 * once, cleanly. Walks children_ids; only removes non-Session entities of the same agent whose
 * parent_id chain leads back to sessionId. Returns the number removed. `onRemoved(id)` lets the
 * store drop them from cache. `opts.keepIds` skips any entity ids to retain (e.g. just parsed).
 */
function replaceEvents(entitiesDir, sessionId, onRemoved, opts = {}) {
  const session = readEntity(entitiesDir, sessionId);
  if (!session) return 0;
  const keepIds = opts && opts.keepIds ? opts.keepIds : null;
  const ownerCache = new Map([[sessionId, true]]);
  const entityCache = new Map();

  const loadCached = (id) => {
    if (entityCache.has(id)) return entityCache.get(id);
    const e = readEntity(entitiesDir, id);
    entityCache.set(id, e);
    return e;
  };

  const isOwned = (id) => {
    if (ownerCache.has(id)) return ownerCache.get(id);
    const trail = [];
    const localSeen = new Set();
    let curId = id;
    let owned = false;
    while (curId) {
      if (ownerCache.has(curId)) {
        owned = ownerCache.get(curId) === true;
        break;
      }
      if (localSeen.has(curId)) break;
      localSeen.add(curId);
      const node = loadCached(curId);
      if (
        !node ||
        node.type === "Session" ||
        (session.agent && node.agent && node.agent !== session.agent)
      ) {
        owned = false;
        break;
      }
      trail.push(curId);
      curId = node.parent_id || null;
    }
    for (const tid of trail) ownerCache.set(tid, owned);
    if (!ownerCache.has(id)) ownerCache.set(id, false);
    return owned;
  };

  const seen = new Set([sessionId]);
  const queue = [...(session.children_ids || [])];
  const toRemove = [];
  while (queue.length) {
    const id = queue.shift();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!isOwned(id)) continue;
    const e = loadCached(id);
    for (const c of e.children_ids || []) queue.push(c);
    if (keepIds && keepIds.has(id)) continue;
    toRemove.push(id);
  }

  let removed = 0;
  for (const id of toRemove) {
    try {
      fs.unlinkSync(path.join(entitiesDir, `${id}.json`));
      removed++;
      if (onRemoved) onRemoved(id);
    } catch {
      /* already gone */
    }
  }
  return removed;
}

/** The previous homes, newest last, without repeats. */
function withHome(homes, from) {
  const list = Array.isArray(homes) ? homes.slice() : [];
  if (from && !list.some((h) => samePath(h, from))) list.push(from);
  return list;
}

module.exports = {
  samePath,
  fileBytes,
  peekClaudeSessionId,
  claudeHomesIndex,
  recordClaudeHome,
  decideClaudeHome,
  decideAntigravityHome,
  replaceEvents,
  withHome
};
