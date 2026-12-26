// T-058 (2026-12-25) — the media timeline and the "watched → built" key moments.
//
// Owner: "I also want to have the recap summary of the ERAs and the sessions cards of music listen
// to or videos watched during or between, for example there are other key moments like when I
// watched matt poacock talk about home repo and then can to the machine and implemented, personal
// version should be full linkage the public version with the filters applied".
//
// Deterministic: no model call. Inputs are the private yt-watch store on F: (watched.json + the
// per-video concept files the local model already extracted) and LONGVIEW's own inventory + cards.
// A MOMENT is a watched video whose topics overlap a session card's topics, the session starting
// within LONGVIEW_MOMENT_WINDOW_DAYS (default 7) after the watch; overlap is scored by the rarity
// of the shared words across all sessions (idf), so "home repo" outweighs "code".
// PRIVATE record = full linkage (titles, channels, music). PUBLIC view = publicMediaView().
import fs from "fs";
import path from "path";
import { eraSpan } from "./eras.mjs";

export const MEDIA_SCHEMA = "longview.media/1";
const DAY = 86400e3;

const STOP = new Set(
  (
    "the and for with from that this into your you are was were have has had not but all any can how what why when who " +
    "will just more most very than then them they their there here about over under using use used make made new get " +
    "out one two our its it's i'm im vs via per video videos official full part episode live best top week day now " +
    "learn tutorial guide intro introduction review explained update news like series"
  ).split(" ")
);

/** Lowercase content words (≥3 chars, no stopwords, trailing plural s dropped). */
export function tokens(text) {
  const out = new Set();
  for (const w of String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue;
    out.add(w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  }
  return out;
}

/** Era id, or the gap the time falls in: PRE-<first era>, GAP-<a>-<b>; null after the last era. */
export function bucketOf(ts, eras, today = new Date()) {
  if (!Number.isFinite(ts) || !eras.length) return null;
  const spans = eras.map((e) => ({ id: e.era_id, ...eraSpan(e, today) }));
  if (ts < spans[0].start) return `PRE-${spans[0].id}`;
  for (let i = 0; i < spans.length; i++) {
    if (ts >= spans[i].start && ts <= spans[i].end) return spans[i].id;
    if (spans[i + 1] && ts > spans[i].end && ts < spans[i + 1].start)
      return `GAP-${spans[i].id}-${spans[i + 1].id}`;
  }
  return null;
}

/** All buckets in time order (for the book and the SAD): PRE, ERA-1, GAP-1-2, ERA-2, … */
export function bucketOrder(eras) {
  const out = [];
  eras.forEach((e, i) => {
    if (i === 0) out.push(`PRE-${e.era_id}`);
    out.push(e.era_id);
    if (eras[i + 1]) out.push(`GAP-${e.era_id}-${eras[i + 1].era_id}`);
  });
  return out;
}

export const isEstateChapter = (ch) => /^CH-\d+$/.test(String(ch || ""));

/** Sessions → [{sid, ts, project, host, tok:Set}] sorted by time (quarantined never present). */
export function sessionRows(inventory, cards, quarantined = new Set()) {
  const bySid = new Map(cards.map((c) => [String(c.session_id || ""), c]));
  const rows = [];
  for (const it of inventory || []) {
    if (!it?.id || quarantined.has(it.id) || !Number.isFinite(it.timestamp)) continue;
    if (it.agent === "takeout") continue; // T-059c: a Takeout card is what was watched, not a session
    const c = bySid.get(it.id);
    if (!c) continue;
    const text = [
      c.intent,
      c.project,
      ...(c.concepts || []),
      ...(c.applications || []),
      ...(c.capabilities || [])
    ].join(" ");
    rows.push({
      sid: it.id,
      ts: it.timestamp,
      project: String(c.project || it.project || "unknown"),
      host: String(it.host || "unknown").toLowerCase(),
      tok: tokens(text)
    });
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

export function idfOf(rows) {
  const df = new Map();
  for (const r of rows) for (const t of r.tok) df.set(t, (df.get(t) || 0) + 1);
  const n = Math.max(1, rows.length);
  const idf = new Map();
  for (const [t, d] of df) idf.set(t, Math.log(n / d));
  return idf;
}

const firstAfter = (rows, ts) => {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (rows[m].ts <= ts) lo = m + 1;
    else hi = m;
  }
  return lo;
};

/**
 * videos: [{video_id, title, channel, music, views:[iso]}]; concepts: Map(video_id → {chapter, names:[]});
 * promoted: Map(video_id → {estate_relevant, public_eligible}). Returns moments, best one per video.
 */
export function findMoments({
  videos,
  concepts = new Map(),
  promoted = new Map(),
  rows,
  eras,
  windowDays = 7,
  minScore = 9,
  minShared = 2,
  today = new Date()
}) {
  if (!rows.length) return [];
  const idf = idfOf(rows);
  const earliest = rows[0].ts - windowDays * DAY;
  const best = new Map();
  for (const v of videos) {
    if (v.music || !Array.isArray(v.views) || !v.views.length) continue;
    const c = concepts.get(v.video_id);
    const p = promoted.get(v.video_id);
    // relevant = the local model put it in an estate chapter, or promoted it; unclassified videos are
    // matched on their title alone (private linkage only — they never become public).
    if (c && !isEstateChapter(c.chapter) && !p?.estate_relevant) continue;
    const tok = new Set([...tokens(v.title), ...(c?.names || []).flatMap((n) => [...tokens(n)])]);
    if (tok.size < minShared) continue;
    for (const iso of v.views) {
      const ts = Date.parse(iso);
      if (!(ts >= earliest)) continue;
      for (
        let i = firstAfter(rows, ts);
        i < rows.length && rows[i].ts <= ts + windowDays * DAY;
        i++
      ) {
        const r = rows[i];
        const shared = [...tok].filter((t) => r.tok.has(t));
        if (shared.length < minShared) continue;
        const score = shared.reduce((s, t) => s + (idf.get(t) || 0), 0);
        if (score < minScore) continue;
        const cur = best.get(v.video_id);
        if (!cur || score > cur.score || (score === cur.score && r.ts - ts < cur.lag_h * 3600e3)) {
          best.set(v.video_id, {
            video_id: v.video_id,
            title: v.title || null,
            channel: v.channel || null,
            chapter: c?.chapter || null,
            classified: Boolean(c),
            estate_relevant: Boolean((c && isEstateChapter(c.chapter)) || p?.estate_relevant),
            public_eligible: Boolean(p?.public_eligible),
            watched_at: new Date(ts).toISOString(),
            bucket: bucketOf(ts, eras, today),
            sid: r.sid,
            sid8: r.sid.slice(0, 8),
            project: r.project,
            host: r.host,
            lag_h: Math.round(((r.ts - ts) / 3600e3) * 10) / 10,
            shared: shared.sort((a, b) => (idf.get(b) || 0) - (idf.get(a) || 0)).slice(0, 6),
            score: Math.round(score * 100) / 100
          });
        }
      }
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

/** Per-bucket counts: what was watched / listened to, chapter mix, top topics and channels. */
export function timeline({
  videos,
  concepts = new Map(),
  promoted = new Map(),
  eras,
  today = new Date(),
  top = 10
}) {
  const b = {};
  const get = (k) =>
    (b[k] ||= {
      views: 0,
      videos: new Set(),
      music_listens: 0,
      music_tracks: new Set(),
      chapters: {},
      topics: {},
      public_topics: {},
      channels: {}
    });
  for (const v of videos) {
    for (const iso of v.views || []) {
      const k = bucketOf(Date.parse(iso), eras, today);
      if (!k) continue;
      const x = get(k);
      if (v.music) {
        x.music_listens++;
        x.music_tracks.add(v.video_id);
        continue;
      }
      x.views++;
      x.videos.add(v.video_id);
      const c = concepts.get(v.video_id);
      const ch = c ? c.chapter || "unclassified" : "unclassified";
      x.chapters[ch] = (x.chapters[ch] || 0) + 1;
      if (c && isEstateChapter(c.chapter))
        for (const n of c.names || []) x.topics[n] = (x.topics[n] || 0) + 1;
      if (c && promoted.get(v.video_id)?.public_eligible)
        for (const n of c.names || []) x.public_topics[n] = (x.public_topics[n] || 0) + 1;
      if (v.channel) x.channels[v.channel] = (x.channels[v.channel] || 0) + 1;
    }
  }
  const topN = (o) =>
    Object.entries(o)
      .sort((p, q) => q[1] - p[1] || (p[0] < q[0] ? -1 : 1))
      .slice(0, top)
      .map(([name, n]) => ({ name, n }));
  const out = {};
  for (const k of bucketOrder(eras)) {
    const x = b[k];
    if (!x) continue;
    out[k] = {
      views: x.views,
      videos: x.videos.size,
      music_listens: x.music_listens,
      music_tracks: x.music_tracks.size,
      estate_views: Object.entries(x.chapters)
        .filter(([c]) => isEstateChapter(c))
        .reduce((s, [, n]) => s + n, 0),
      chapters: x.chapters,
      top_topics: topN(x.topics),
      public_topics: topN(x.public_topics),
      top_channels: topN(x.channels)
    };
  }
  return out;
}

/** PUBLIC view (T-057): no music, no titles, channels or video ids; moments only when promoted public_eligible. */
export function publicMediaView(rec, { isPublicSid = () => false, redact = (s) => s } = {}) {
  const buckets = {};
  for (const [k, x] of Object.entries(rec.buckets || {}))
    buckets[k] = {
      estate_views: x.estate_views,
      chapters: Object.fromEntries(
        Object.entries(x.chapters || {}).filter(([c]) => isEstateChapter(c))
      ),
      top_topics: (x.public_topics || []).map((t) => ({ name: redact(t.name), n: t.n }))
    };
  const moments = (rec.moments || [])
    .filter((m) => m.public_eligible && isPublicSid(m.sid))
    .map((m) => ({
      chapter: m.chapter,
      watched_at: m.watched_at.slice(0, 10),
      bucket: m.bucket,
      sid: m.sid,
      sid8: m.sid8,
      project: m.project,
      lag_h: m.lag_h,
      shared: m.shared.map(redact),
      score: m.score
    }));
  return {
    schema: rec.schema,
    audience: "public",
    written: rec.written,
    eras: rec.eras,
    buckets,
    moments
  };
}

// ---------- rendering (book + SAD) ----------
const cell = (s) =>
  String(s ?? "")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim();
const label = (k) =>
  k.startsWith("PRE-")
    ? `Before ${k.slice(4)}`
    : k.startsWith("GAP-")
      ? `Between ${k.slice(4).replace(/-ERA-/, " and ERA-")}`
      : k;
export const bucketLabel = label;

/** Markdown block for a part: counts, the topic mix and the key moments of one bucket. */
export function mediaBlock(bucket, rec, { maxMoments = 8 } = {}) {
  const x = rec?.buckets?.[bucket];
  const ms = (rec?.moments || []).filter((m) => m.bucket === bucket).slice(0, maxMoments);
  if (!x && !ms.length) return "";
  const pub = rec?.audience === "public";
  const lines = [
    `**What was watched${pub ? "" : " and listened to"} — ${label(bucket)}** (counts from the YouTube history)\n`
  ];
  if (x) {
    lines.push(
      pub
        ? `- ${x.estate_views} views of videos on the estate's AI / software topics.`
        : `- ${x.views} video views (${x.videos} videos, ${x.estate_views} on estate topics) · ${x.music_listens} music plays (${x.music_tracks} tracks).`
    );
    const ch = Object.entries(x.chapters || {})
      .filter(([c]) => isEstateChapter(c))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    if (ch.length) lines.push(`- Estate chapters: ${ch.map(([c, n]) => `${c} ${n}`).join(", ")}.`);
    if ((x.top_topics || []).length)
      lines.push(
        `- Topics: ${x.top_topics
          .slice(0, 8)
          .map((t) => cell(t.name))
          .join(", ")}.`
      );
    if (!pub && (x.top_channels || []).length)
      lines.push(
        `- Channels: ${x.top_channels
          .slice(0, 6)
          .map((t) => `${cell(t.name)} (${t.n})`)
          .join(", ")}.`
      );
  }
  if (ms.length) {
    lines.push(
      `\n**Key moments — watched, then built** (a video, then a session on the same topic within days)\n`
    );
    lines.push(
      pub
        ? "| Watched | Topic | Then built (session) | After |"
        : "| Watched | Video | Then built (session) | After |"
    );
    lines.push("|---|---|---|---|");
    for (const m of ms)
      lines.push(
        pub
          ? `| ${m.watched_at.slice(0, 10)} | ${cell(m.shared.slice(0, 3).join(", "))} | ${cell(m.project)} (sid: ${m.sid8}) | ${m.lag_h} h |`
          : `| ${m.watched_at.slice(0, 10)} | ${cell(m.title)}${m.channel ? ` — ${cell(m.channel)}` : ""} | ${cell(m.project)} (sid: ${m.sid8}) | ${m.lag_h} h |`
      );
  }
  return lines.join("\n");
}

/** Writer context for a section (facts, with the real sids the prose may cite). */
export function mediaFacts(bucket, rec, { maxMoments = 6 } = {}) {
  const block = mediaBlock(bucket, rec, { maxMoments });
  return block
    ? `## Media and key moments (${label(bucket)}) — name a moment when it explains why something was built; cite the session sid\n${block}`
    : "";
}

// ---------- loaders (private store on F:; never OneDrive) ----------
export function loadWatched(file) {
  const w = JSON.parse(fs.readFileSync(file, "utf8"));
  return Object.values(w.videos || {}).map((v) => ({
    video_id: v.video_id,
    title: v.title,
    channel: v.channel,
    music: Boolean(v.music),
    views: Array.isArray(v.views) ? v.views : []
  }));
}

export function loadConcepts(dir) {
  const m = new Map();
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return m;
  }
  for (const f of files) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (c?.video_id && c.status === "ok")
        m.set(c.video_id, {
          chapter: c.chapter || null,
          names: (c.concepts || [])
            .map((x) => (typeof x === "string" ? x : x?.name))
            .filter(Boolean)
        });
    } catch {
      /* partial write — skipped, counted by the caller */
    }
  }
  return m;
}

export function loadPromoted(file) {
  const m = new Map();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return m;
  }
  for (const line of text.split(/\r?\n/)) {
    try {
      const x = JSON.parse(line);
      const id = x.video_id || x.item_id || x.id;
      if (id)
        m.set(id, {
          estate_relevant: x.classification === "estate_relevant",
          public_eligible: x.public_eligible === true && x.classification === "estate_relevant"
        });
    } catch {
      /* blank or partial line */
    }
  }
  return m;
}

// ---------- book method V3.3 (T-058): era recaps + interludes ----------
export const BOOK_MEDIA_METHOD = "ai_vampire_v3_3";

/** The record LONGVIEW reads (private in longview_v5; the public view in the public workspace). */
export function loadMediaRecord(file, read = (p) => fs.readFileSync(p, "utf8")) {
  try {
    const r = JSON.parse(read(file));
    if (r?.schema !== MEDIA_SCHEMA) return { rec: null, why: `unexpected schema ${r?.schema}` };
    return { rec: r, why: null };
  } catch (e) {
    return {
      rec: null,
      why: `media record unreadable (${e.code || e.message}) — run: node scripts/longview/media.mjs build`
    };
  }
}

const hasData = (rec, b) => {
  const x = rec?.buckets?.[b];
  return Boolean(
    (x && (x.views || x.music_listens || x.estate_views)) ||
    (rec?.moments || []).some((m) => m.bucket === b)
  );
};

/**
 * Pure: V3.2 outline → V3.3. Each era part opens with a fixed "recap" chapter (one section the model
 * writes from the era record + media + key moments); each gap between eras that holds anything gets
 * an interlude part. Seeded era chapters are untouched. Idempotent.
 */
export function withMedia(outline, rec) {
  const parts = [];
  let k = 0;
  const base = (outline.parts || []).filter((x) => !x.interlude);
  base.forEach((p, i) => {
    const part = { ...p };
    if (part.era && !(part.chapters || []).some((c) => c.recap)) {
      part.chapters = [
        {
          n: `R${part.n}`,
          title: `Recap — ${part.title}`,
          recap: true,
          forced: "recap",
          brief:
            "What this era built, what was watched and listened to while it was built, and the moments where a video turned into a session — counted, dated and cited.",
          sections: [
            {
              id: `p${part.n}r0s1`,
              title: `Recap: ${part.title}`,
              recap: true,
              bucket: part.era,
              brief:
                "Recap the era in one section: what was built (the era record), what was watched and listened to (the media counts and topics), and the key moments where a video was followed by a session on the same topic. Cite the session sids of the moments you name.",
              query: `${part.title} recap built watched moments`
            }
          ]
        },
        ...(part.chapters || [])
      ];
    }
    parts.push(part);
    const next = base[i + 1];
    if (part.era && next?.era) {
      const gap = `GAP-${part.era}-${next.era}`;
      if (hasData(rec, gap)) {
        k++;
        parts.push({
          n: `I${k}`,
          title: `Interlude: ${bucketLabel(gap)}`,
          interlude: true,
          bucket: gap,
          theme:
            "the weeks between eras — what was watched, listened to and learned before the next build",
          chapters: [
            {
              n: `I${k}`,
              title: `Between the Eras`,
              interlude: true,
              sections: [
                {
                  id: `i${k}c0s1`,
                  title: `Interlude: ${bucketLabel(gap)}`,
                  interlude: true,
                  bucket: gap,
                  brief:
                    "The gap between two eras: no big build, but what was watched and listened to, and what it set up for the next era. Use the media counts and topics; cite sessions only where one is shown.",
                  query: `${bucketLabel(gap)} learning watched interlude`
                }
              ]
            }
          ]
        });
      }
    }
  });
  return { ...outline, method: BOOK_MEDIA_METHOD, parts };
}
