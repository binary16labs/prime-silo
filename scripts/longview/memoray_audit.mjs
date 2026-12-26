#!/usr/bin/env node
// memo-ray audit (T-055c, owner 12-24: "we should have the memoray audit").
//
// Reconciles the memo-ray store against every raw copy of agent sessions the hub can reach —
// live folders on this machine and every backup on F: — by the session's ORIGINAL id
// (Claude transcript id, Antigravity conversation id, OpenCode session id). memo-ray's own ids
// are hashes of paths, so a second copy of a session is a duplicate there; the original id is the
// only honest key.
//
// Answers, per agent and per month:
//   raw        sessions that exist as raw files anywhere reachable
//   in_store   of those, sessions memo-ray holds
//   missing    raw sessions memo-ray never ingested (the capture gap)
//   store_only sessions memo-ray holds whose raw files no longer exist anywhere (memo-ray is the
//              only copy — a resilience fact, and why the store must be backed up)
//   extra_segments memo-ray entities beyond the first per original id (a long desktop session is
//              stored as several segments; a path-keyed second copy also lands here)
//
// Privacy (R31): counts, months and source LABELS only. No ids, titles, paths or content leave
// this script. Credential files inside backups are never opened (only transcript heads are read).
// OneDrive: online-only files are never opened. Never walks a drive: only the named session roots.
//
//   node scripts/longview/memoray_audit.mjs [--out <file>] [--json]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessions } from "./lib/store.mjs";

const CLOUD_MASK = 0x1000 | 0x40000 | 0x400000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TS = /"(?:timestamp|createdAt|created_at|updatedAt)"\s*:\s*"?(\d{4}-\d{2})/;

export function defaultRoots(env = process.env) {
  const home = env.USERPROFILE || os.homedir();
  const B = env.ESTATE_BACKUP_ROOT || "F:/backups";
  return {
    claude: [
      ["t480 live", path.join(home, ".claude", "projects")],
      ["F live/t480", `${B}/live/t480/claude`],
      ["F live/optimus", `${B}/live/optimus/claude`],
      ["F 07-26 t480", `${B}/sessions-2026-07-26/claude/projects`],
      ["F 07-27 optimus", `${B}/sessions-2026-07-27-asus/claude/projects`],
      ["F 11-21 t480", `${B}/sessions-2026-11-21-t480/claude/projects`],
      ["F satellite optimus", `${B}/satellite/optimus/claude`],
      ["F satellite ingest", `${B}/satellite/optimus/ingest/claude`]
    ],
    antigravity: [
      ["t480 live", path.join(home, ".gemini", "antigravity", "brain")],
      ["F live/t480", `${B}/live/t480/antigravity`],
      ["F live/optimus", `${B}/live/optimus/antigravity`],
      ["F live/optimus ide", `${B}/live/optimus/antigravity-ide`],
      ["F 07-27 optimus", `${B}/sessions-2026-07-27-asus/antigravity/antigravity-brain`],
      ["F 07-27 optimus ide", `${B}/sessions-2026-07-27-asus/antigravity/antigravity-ide-brain`],
      ["F satellite optimus", `${B}/satellite/optimus/antigravity/brain`],
      ["F satellite ingest", `${B}/satellite/optimus/ingest/antigravity`]
    ],
    opencode: [["t480 live", path.join(home, ".local", "share", "opencode", "storage", "session")]]
  };
}

// Every audit root is a user-profile folder on C: or a backup on F: — never OneDrive. A root under
// OneDrive is refused outright (Node cannot read the online-only attribute, so it never guesses).
const isCloud = (p) => /[\\/]OneDrive[\\/]/i.test(String(p));

function headMonth(file, n = 65536) {
  if (isCloud(file)) return null;
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(n);
    const len = fs.readSync(fd, buf, 0, n, 0);
    fs.closeSync(fd);
    const m = buf.subarray(0, len).toString("utf8").match(TS);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function oldestFileMonth(dir, depth = 3) {
  let min = Infinity;
  const walk = (d, k) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (k < depth) walk(p, k + 1);
      } else {
        try {
          min = Math.min(min, fs.statSync(p).mtimeMs);
        } catch {}
      }
    }
  };
  walk(dir, 0);
  return isFinite(min) ? new Date(min).toISOString().slice(0, 7) : null;
}

const ls = (d) => {
  try {
    return fs.readdirSync(d, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Raw sessions by original id: Map id -> {month, month_source, sources:Set}. */
export function scanRaw(roots) {
  const out = { claude: new Map(), antigravity: new Map(), opencode: new Map() };
  const seen = {};
  const add = (agent, id, label, monthFn) => {
    const m = out[agent];
    let r = m.get(id);
    if (!r) m.set(id, (r = { month: null, month_source: null, sources: new Set() }));
    r.sources.add(label);
    if (!r.month) {
      const got = monthFn();
      if (got) [r.month, r.month_source] = got;
    }
  };
  for (const [label, root] of roots.claude) {
    seen[`claude ${label}`] = 0;
    // root holds project folders, each with <id>.jsonl (subagent transcripts live deeper and are not sessions)
    for (const proj of ls(root).filter((e) => e.isDirectory())) {
      for (const f of ls(path.join(root, proj.name))) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const id = f.name.slice(0, -6);
        if (!UUID.test(id)) continue;
        seen[`claude ${label}`]++;
        const file = path.join(root, proj.name, f.name);
        add("claude", id, label, () => {
          const m = headMonth(file);
          return m ? [m, "transcript"] : null;
        });
      }
    }
  }
  for (const [label, root] of roots.antigravity) {
    seen[`antigravity ${label}`] = 0;
    for (const d of ls(root)) {
      if (!d.isDirectory() || !UUID.test(d.name)) continue;
      seen[`antigravity ${label}`]++;
      const dir = path.join(root, d.name);
      add("antigravity", d.name, label, () => {
        const t = headMonth(path.join(dir, ".system_generated", "logs", "transcript.jsonl"));
        if (t) return [t, "transcript"];
        for (const f of ls(dir)) {
          if (f.name.endsWith(".metadata.json")) {
            const m = headMonth(path.join(dir, f.name), 4096);
            if (m) return [m, "metadata"];
          }
        }
        const o = oldestFileMonth(dir);
        return o ? [o, "file-date"] : null;
      });
    }
  }
  for (const [label, root] of roots.opencode) {
    seen[`opencode ${label}`] = 0;
    for (const proj of ls(root).filter((e) => e.isDirectory())) {
      for (const f of ls(path.join(root, proj.name))) {
        if (!f.isFile() || !f.name.endsWith(".json")) continue;
        seen[`opencode ${label}`]++;
        const file = path.join(root, proj.name, f.name);
        add("opencode", f.name.slice(0, -5), label, () => {
          const m = headMonth(file, 8192);
          return m ? [m, "metadata"] : null;
        });
      }
    }
  }
  return { raw: out, files_seen: seen };
}

/** Original id of a memo-ray session, or null. */
export function originalId(s) {
  const md = s.metadata || {};
  const a = String(s.agent || "").toLowerCase();
  if (a === "claude") {
    // The transcript file name is the session id. logSessionId is NOT: one desktop log id spans many
    // sessions (keying on it made 206 sessions look like duplicates).
    const b = path.basename(String(md.filePath || "")).replace(/\.jsonl$/i, "");
    if (UUID.test(b)) return b;
    return md.logSessionId && UUID.test(md.logSessionId) ? md.logSessionId : null;
  }
  if (a === "antigravity") {
    const p = String(md.sessionPath || "").replace(/[\\/]+$/, "");
    const parts = p.split(/[\\/]/);
    return parts.reverse().find((x) => UUID.test(x)) || null;
  }
  if (a === "opencode") return md.opencodeSessionId || null;
  return null;
}

const month = (ts) => (ts ? new Date(ts).toISOString().slice(0, 7) : "undated");
const bump = (o, k, n = 1) => ((o[k] = (o[k] || 0) + n), o);

export function audit(sessions, scanned) {
  const agents = {};
  for (const agent of ["claude", "antigravity", "opencode"]) {
    const raw = scanned.raw[agent];
    const store = new Map();
    let noId = 0;
    for (const s of sessions) {
      if (String(s.agent || "").toLowerCase() !== agent) continue;
      const id = originalId(s);
      if (!id) {
        noId++;
        continue;
      }
      const e = store.get(id) || { n: 0, month: month(s.timestamp) };
      e.n++;
      store.set(id, e);
    }
    const a = {
      raw: raw.size,
      in_store: 0,
      missing: 0,
      store_only: 0,
      store_entities_without_original_id: noId,
      extra_segments: [...store.values()].reduce((t, e) => t + (e.n - 1), 0),
      by_month: {},
      missing_by_source: {},
      raw_month_basis: {}
    };
    const row = (m) => (a.by_month[m] ||= { raw: 0, in_store: 0, missing: 0, store_only: 0 });
    for (const [id, r] of raw) {
      const m = r.month || "undated";
      row(m).raw++;
      bump(a.raw_month_basis, r.month_source || "none");
      if (store.has(id)) {
        a.in_store++;
        row(m).in_store++;
      } else {
        a.missing++;
        row(m).missing++;
        for (const src of r.sources) bump(a.missing_by_source, src);
      }
    }
    for (const [id, e] of store) {
      if (!raw.has(id)) {
        a.store_only++;
        row(e.month).store_only++;
      }
    }
    a.by_month = Object.fromEntries(Object.entries(a.by_month).sort());
    a.coverage = a.raw ? Math.round((1000 * a.in_store) / a.raw) / 1000 : null;
    agents[agent] = a;
  }
  const other = {};
  for (const s of sessions) {
    const k = String(s.agent || "unknown").toLowerCase();
    if (!["claude", "antigravity", "opencode"].includes(k)) bump(other, k);
  }
  return {
    schema: "longview.memoray_audit/1",
    generated_at: new Date().toISOString(),
    store_sessions: sessions.length,
    agents,
    other_agents_in_store: other,
    files_seen: scanned.files_seen,
    rules: {
      key: "original session id (not memo-ray's path hash)",
      privacy: "counts, months and source labels only"
    }
  };
}

function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const rep = audit(listSessions(), scanRaw(defaultRoots()));
  if (outIdx >= 0) {
    fs.mkdirSync(path.dirname(args[outIdx + 1]), { recursive: true });
    fs.writeFileSync(args[outIdx + 1], JSON.stringify(rep, null, 1) + "\n", "utf8");
  }
  if (args.includes("--json")) return console.log(JSON.stringify(rep, null, 1));
  console.log(`memo-ray audit — store holds ${rep.store_sessions} sessions`);
  for (const [agent, a] of Object.entries(rep.agents)) {
    console.log(
      `\n${agent}: raw ${a.raw} · in store ${a.in_store} · missing ${a.missing} · store-only ${a.store_only} · extra segments ${a.extra_segments} · coverage ${a.coverage ?? "n/a"}`
    );
    for (const [m, r] of Object.entries(a.by_month))
      console.log(
        `  ${m}  raw ${r.raw}  in ${r.in_store}  missing ${r.missing}  store-only ${r.store_only}`
      );
    if (a.missing) console.log(`  missing found in: ${JSON.stringify(a.missing_by_source)}`);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))
)
  main();
