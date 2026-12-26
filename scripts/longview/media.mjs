#!/usr/bin/env node
// T-058: build the PRIVATE media record for a LONGVIEW workspace (timeline per era and between
// eras + "watched → built" key moments). Deterministic, no model, no network. Prints counts only.
//   node scripts/longview/media.mjs build [--watched <watched.json>] [--concepts <dir>] [--promoted <jsonl>]
// Writes <ws>/longview/media/record.json (stays on F:, never OneDrive; the public view is made by audience.mjs).
import fs from "fs";
import path from "path";
import { stateDir } from "./lib/config.mjs";
import { loadEras } from "./lib/eras.mjs";
import {
  MEDIA_SCHEMA,
  findMoments,
  loadConcepts,
  loadPromoted,
  loadWatched,
  sessionRows,
  timeline
} from "./lib/media.mjs";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
if (args[0] !== "build") {
  console.error(
    "usage: node scripts/longview/media.mjs build [--watched f] [--concepts dir] [--promoted jsonl]"
  );
  process.exit(2);
}
const YT = process.env.YT_WATCH_DIR || "F:\\knowledge\\yt-watch";
const watchedFile = opt("--watched", path.join(YT, "watched.json"));
const conceptsDir = opt("--concepts", path.join(YT, "concepts"));
const promotedFile = opt("--promoted", "F:\\knowledge\\takeout\\promoted\\promoted.jsonl");
const read = (p, d) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};
const { eras, why } = loadEras();
if (!eras.length) throw new Error(`media record needs the eras: ${why}`);
const inventory = read(stateDir("inventory.json"), []);
const quarantined = new Set((read(stateDir("quarantine.json"), {}) || {}).sids || []);
const cards = fs
  .readdirSync(stateDir("cards"))
  .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"))
  .map((f) => read(stateDir("cards", f), null))
  .filter(Boolean);
const videos = loadWatched(watchedFile);
const concepts = loadConcepts(conceptsDir);
const promoted = loadPromoted(promotedFile);
const rows = sessionRows(inventory, cards, quarantined);
const windowDays = Number(process.env.LONGVIEW_MOMENT_WINDOW_DAYS || 7);
const minScore = Number(process.env.LONGVIEW_MOMENT_MIN_SCORE || 9);
const moments = findMoments({ videos, concepts, promoted, rows, eras, windowDays, minScore });
const rec = {
  schema: MEDIA_SCHEMA,
  audience: "private",
  written: new Date().toISOString(),
  eras: eras.map((e) => ({ era_id: e.era_id, title: e.title, date_span: e.date_span })),
  params: { window_days: windowDays, min_score: minScore },
  inputs: {
    videos: videos.length,
    music: videos.filter((v) => v.music).length,
    classified: concepts.size,
    promoted: promoted.size,
    sessions: rows.length
  },
  buckets: timeline({ videos, concepts, promoted, eras }),
  moments
};
const out = stateDir("media", "record.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(rec, null, 1));
const per = {};
for (const m of moments) per[m.bucket] = (per[m.bucket] || 0) + 1;
console.log(
  JSON.stringify(
    {
      out,
      inputs: rec.inputs,
      buckets: Object.keys(rec.buckets).length,
      moments: moments.length,
      moments_by_bucket: per
    },
    null,
    1
  )
);
