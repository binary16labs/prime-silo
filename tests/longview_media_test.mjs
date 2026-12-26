// T-058: media timeline + "watched → built" key moments + V3.3 recaps/interludes.
//   node tests/longview_media_test.mjs
import assert from "node:assert/strict";
import {
  BOOK_MEDIA_METHOD,
  bucketOf,
  bucketOrder,
  findMoments,
  loadMediaRecord,
  loadPromoted,
  mediaBlock,
  publicMediaView,
  sessionRows,
  timeline,
  tokens,
  withMedia
} from "../scripts/longview/lib/media.mjs";
import { eraOutline } from "../scripts/longview/lib/eras.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const TODAY = new Date("2026-12-25T12:00:00Z");
const ERAS = [
  { era_id: "ERA-1", title: "Genesis", date_span: "2025-12-06..2025-12-21" },
  { era_id: "ERA-2", title: "Runtime", date_span: "2026-01-31..2026-03-30" },
  { era_id: "ERA-5", title: "Factory", date_span: "2026-11-01..present" }
];
const T = (s) => Date.parse(s);

check("tokens: lowercase content words, stopwords and plurals dropped", () => {
  assert.deepEqual(
    [...tokens("Building the HOME repos with Claude Code agents")].sort(),
    ["agent", "building", "claude", "code", "home", "repo"].sort()
  );
});

check("bucketOf / bucketOrder: eras, the gap between them, and before the first", () => {
  assert.equal(bucketOf(T("2024-06-01"), ERAS, TODAY), "PRE-ERA-1");
  assert.equal(bucketOf(T("2025-12-10"), ERAS, TODAY), "ERA-1");
  assert.equal(bucketOf(T("2026-01-05"), ERAS, TODAY), "GAP-ERA-1-ERA-2");
  assert.equal(bucketOf(T("2026-12-20"), ERAS, TODAY), "ERA-5");
  assert.deepEqual(bucketOrder(ERAS), [
    "PRE-ERA-1",
    "ERA-1",
    "GAP-ERA-1-ERA-2",
    "ERA-2",
    "GAP-ERA-2-ERA-5",
    "ERA-5"
  ]);
});

// fixture: one "home repo" video watched, a session on that topic 30 min later; an off-topic video;
// a music track; a video watched AFTER the session (must not link backwards).
const INV = [
  { id: "aaaaaaaa1111", host: "t480", timestamp: T("2026-11-15T10:30:00Z") },
  { id: "bbbbbbbb2222", host: "t480", timestamp: T("2026-11-20T10:00:00Z") },
  { id: "cccccccc3333", host: "t480", timestamp: T("2026-12-01T10:00:00Z") },
  { id: "qqqqqqqq9999", host: "t480", timestamp: T("2026-11-15T11:00:00Z") }
];
const CARDS = [
  {
    session_id: "aaaaaaaa1111",
    project: "prime-silo",
    intent: "set up the home repo for agents",
    concepts: ["home repo", "agent skills", "monorepo setup"]
  },
  {
    session_id: "bbbbbbbb2222",
    project: "longview",
    intent: "book pipeline",
    concepts: ["citations", "judge"]
  },
  {
    session_id: "cccccccc3333",
    project: "prime-silo",
    intent: "graph enrich",
    concepts: ["neo4j", "embedding"]
  },
  {
    session_id: "qqqqqqqq9999",
    project: "cv",
    intent: "home repo agent skills monorepo",
    concepts: ["home repo"]
  }
];
const VIDEOS = [
  {
    video_id: "v_home",
    title: "Your home repo for agent skills",
    channel: "Some Teacher",
    music: false,
    views: ["2026-11-15T10:00:00.000Z"]
  },
  {
    video_id: "v_cook",
    title: "Pasta in ten minutes",
    channel: "Chef",
    music: false,
    views: ["2026-11-15T09:00:00.000Z"]
  },
  {
    video_id: "v_song",
    title: "A song",
    channel: "Band",
    music: true,
    views: ["2026-11-15T09:30:00.000Z", "2025-12-10T09:30:00.000Z"]
  },
  {
    video_id: "v_late",
    title: "Neo4j embedding graph enrich",
    channel: "DB",
    music: false,
    views: ["2026-12-01T11:00:00.000Z"]
  }
];
const CONCEPTS = new Map([
  ["v_home", { chapter: "CH-02", names: ["home repo", "agent skills"] }],
  ["v_cook", { chapter: "outside", names: ["home cooking"] }]
]);
const QUAR = new Set(["qqqqqqqq9999"]);
const rows = sessionRows(INV, CARDS, QUAR);

check("sessionRows: time-sorted, quarantined sessions never present", () => {
  assert.deepEqual(
    rows.map((r) => r.sid),
    ["aaaaaaaa1111", "bbbbbbbb2222", "cccccccc3333"]
  );
});

check(
  "findMoments: watched → built within days; off-topic, music, outside-chapter and backwards never link",
  () => {
    const ms = findMoments({
      videos: VIDEOS,
      concepts: CONCEPTS,
      rows,
      eras: ERAS,
      minScore: 0.5,
      today: TODAY
    });
    assert.deepEqual(
      ms.map((m) => m.video_id),
      ["v_home"]
    );
    const m = ms[0];
    assert.equal(m.sid, "aaaaaaaa1111");
    assert.equal(m.lag_h, 0.5);
    assert.equal(m.bucket, "ERA-5");
    assert.ok(m.shared.includes("home") && m.shared.includes("repo"));
    assert.equal(m.estate_relevant, true);
    assert.equal(m.public_eligible, false);
  }
);

check(
  "findMoments: the window bounds the lag (a session 8 days later is not a moment at 7)",
  () => {
    const far = [{ ...VIDEOS[0], views: ["2026-11-07T10:00:00.000Z"] }];
    assert.equal(
      findMoments({
        videos: far,
        concepts: CONCEPTS,
        rows,
        eras: ERAS,
        minScore: 0.5,
        windowDays: 7,
        today: TODAY
      }).length,
      0
    );
    assert.equal(
      findMoments({
        videos: far,
        concepts: CONCEPTS,
        rows,
        eras: ERAS,
        minScore: 0.5,
        windowDays: 9,
        today: TODAY
      }).length,
      1
    );
  }
);

const promoted = new Map([["v_home", { estate_relevant: true, public_eligible: true }]]);
const buckets = timeline({
  videos: VIDEOS,
  concepts: CONCEPTS,
  promoted,
  eras: ERAS,
  today: TODAY
});

check(
  "timeline: per bucket views, music, estate views, chapter mix; public topics only from public_eligible",
  () => {
    const x = buckets["ERA-5"];
    assert.equal(x.views, 3);
    assert.equal(x.music_listens, 1);
    assert.equal(x.estate_views, 1);
    assert.equal(x.chapters["CH-02"], 1);
    assert.equal(x.chapters.outside, 1);
    assert.deepEqual(x.public_topics.map((t) => t.name).sort(), ["agent skills", "home repo"]);
    assert.equal(buckets["ERA-1"].music_listens, 1);
  }
);

const REC = {
  schema: "longview.media/1",
  audience: "private",
  written: "x",
  eras: ERAS,
  buckets,
  moments: findMoments({
    videos: VIDEOS,
    concepts: CONCEPTS,
    promoted,
    rows,
    eras: ERAS,
    minScore: 0.5,
    today: TODAY
  })
};

check("private block: full linkage — title, channel, music counts, the session sid", () => {
  const b = mediaBlock("ERA-5", REC);
  assert.match(b, /Your home repo for agent skills — Some Teacher/);
  assert.match(b, /1 music plays/);
  assert.match(b, /prime-silo \(sid: aaaaaaaa\) \| 0\.5 h/);
});

check(
  "public view: no titles, channels, ids or music; moments only public_eligible AND public sid",
  () => {
    const pub = publicMediaView(REC, {
      isPublicSid: (s) => s === "aaaaaaaa1111",
      redact: (s) => s.replace(/t480/g, "workstation")
    });
    const txt = JSON.stringify(pub);
    for (const bad of [
      "Your home repo",
      "Some Teacher",
      "v_home",
      "Pasta",
      "music_listens",
      "Chef"
    ])
      assert.ok(!txt.includes(bad), bad);
    assert.equal(pub.moments.length, 1);
    const b = mediaBlock("ERA-5", pub);
    assert.match(b, /\| 2026-11-15 \| home, repo|\| 2026-11-15 \| repo, home/);
    assert.ok(!/music/i.test(b));
    assert.equal(publicMediaView(REC, { isPublicSid: () => false }).moments.length, 0);
    const notEligible = {
      ...REC,
      moments: REC.moments.map((m) => ({ ...m, public_eligible: false }))
    };
    assert.equal(publicMediaView(notEligible, { isPublicSid: () => true }).moments.length, 0);
  }
);

check(
  "V3.3 outline: a recap chapter opens every era part; interludes only for gaps with data; idempotent",
  () => {
    const v3 = eraOutline(ERAS, {});
    const o = withMedia(v3, { buckets: { "GAP-ERA-1-ERA-2": { views: 3 } }, moments: [] });
    assert.equal(o.method, BOOK_MEDIA_METHOD);
    assert.deepEqual(
      o.parts.map((p) => p.n),
      [1, "I1", 2, 3]
    );
    for (const p of o.parts.filter((x) => x.era)) {
      assert.equal(p.chapters[0].recap, true);
      assert.equal(p.chapters[0].sections[0].id, `p${p.n}r0s1`);
      assert.equal(p.chapters[0].sections[0].bucket, p.era);
    }
    assert.equal(o.parts[1].chapters[0].sections[0].id, "i1c0s1");
    const both = withMedia(v3, {
      buckets: { "GAP-ERA-1-ERA-2": { views: 3 }, "GAP-ERA-2-ERA-5": { music_listens: 2 } },
      moments: []
    });
    assert.deepEqual(
      both.parts.map((p) => p.n),
      [1, "I1", 2, "I2", 3]
    );
    assert.equal(both.parts[3].bucket, "GAP-ERA-2-ERA-5");
    const again = withMedia(o, { buckets: { "GAP-ERA-1-ERA-2": { views: 3 } }, moments: [] });
    assert.deepEqual(
      again.parts.map((p) => p.n),
      [1, "I1", 2, 3]
    );
    assert.equal(again.parts[0].chapters.filter((c) => c.recap).length, 1);
  }
);

check("loaders: promoted JSONL (public only when estate_relevant), media record schema", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-"));
  const f = path.join(dir, "p.jsonl");
  fs.writeFileSync(
    f,
    [
      JSON.stringify({ video_id: "a", classification: "estate_relevant", public_eligible: true }),
      JSON.stringify({ video_id: "b", classification: "personal", public_eligible: true }),
      "not json",
      ""
    ].join("\n")
  );
  const m = loadPromoted(f);
  assert.deepEqual(m.get("a"), { estate_relevant: true, public_eligible: true });
  assert.deepEqual(m.get("b"), { estate_relevant: false, public_eligible: false });
  assert.equal(loadPromoted(path.join(dir, "none")).size, 0);
  assert.match(loadMediaRecord(path.join(dir, "none")).why, /media\.mjs build/);
  assert.equal(loadMediaRecord("x", () => JSON.stringify(REC)).rec.moments.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`PASS ${pass} checks`);
