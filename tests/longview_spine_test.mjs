// T-059a/c: Takeout spine tree (private + public), verify, LONGVIEW weave, arcs cap.
//   node tests/longview_spine_test.mjs
import assert from "node:assert/strict";
import {
  buildSpine,
  verifySpine,
  verifyAuditChain,
  parseCard,
  frontmatter,
  selectLongviewCards,
  toLongview,
  mergeInventory,
  cardId,
  itemHash,
  sha256,
  slug,
  THIN_BUCKET_MAX
} from "../scripts/longview/lib/spine.mjs";
import { selectThreads } from "../scripts/longview/lib/arcs.mjs";
import { sessionRows } from "../scripts/longview/lib/media.mjs";
import { publicSlice } from "../scripts/longview/lib/audience.mjs";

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
const yt = (id, o = {}) => ({
  video_id: id,
  product: "youtube",
  classification: "estate_relevant",
  confidence: 0.9,
  public_eligible: true,
  requires_audit: true,
  target_era: null,
  target_chapters: ["CH-02"],
  concepts: ["agent skills", "home repo"],
  date: "2026-11-15",
  rationale_safe: "agent tooling",
  ...o
});
const PROMOTED = [
  yt("vidAAAAAAA1"),
  yt("vidAAAAAAA2", { public_eligible: false, concepts: ["mcp server"] }),
  yt("vidPERSONAL", {
    classification: "personal",
    public_eligible: false,
    requires_audit: false,
    target_chapters: [],
    concepts: []
  }),
  yt("vidAAAAAAA3", { date: "2026-01-02", concepts: ["neo4j graph"] }), // gap ERA-1..ERA-2
  yt("vidNOCHAPTR", { target_chapters: ["CH-99"] }),
  {
    item_id: "nb_notebook01",
    product: "notebooklm",
    classification: "estate_relevant",
    confidence: 0.8,
    public_eligible: false,
    requires_audit: true,
    target_era: "ERA-5",
    target_chapters: ["CH-05"],
    concepts: ["togaf"],
    date: "2026-11-20",
    rationale_safe: "architecture"
  },
  {
    item_id: "nb_source0001",
    product: "notebooklm",
    classification: "estate_relevant",
    confidence: 0.8,
    public_eligible: true,
    requires_audit: true,
    target_era: "ERA-5",
    target_chapters: ["CH-05"],
    concepts: ["sad"],
    date: "2026-11-21",
    rationale_safe: "architecture"
  },
  {
    item_id: "ch_history001",
    product: "chrome",
    classification: "estate_relevant",
    confidence: 0.9,
    public_eligible: true,
    requires_audit: true,
    target_era: "ERA-5",
    target_chapters: ["CH-03"],
    concepts: ["lm studio"],
    date: "2026-11-22",
    rationale_safe: "tooling"
  }
];
const PARENTS = new Map([["nb_source0001", "nb_notebook01"]]);
const VIDEOS = new Map([
  ["vidAAAAAAA1", { title: 'Home repo: "skills" #1 — agents', channel: "Some Channel" }],
  ["vidAAAAAAA2", { title: "MCP deep dive", channel: "Some Channel" }],
  ["vidAAAAAAA3", { title: "Graphs", channel: "Other" }]
]);
const PUB_SID = "aaaaaaaa1111222233334444";
const PRIV_SID = "bbbbbbbb1111222233334444";
const MOMENTS = [
  {
    video_id: "vidAAAAAAA1",
    sid: PUB_SID,
    project: "prime-silo",
    lag_h: 0.4,
    public_eligible: true
  },
  {
    video_id: "vidAAAAAAA1",
    sid: PRIV_SID,
    project: "private-thing",
    lag_h: 2,
    public_eligible: true
  }
];
const SUMMARY = {
  promoted_sha256: "p".repeat(64),
  decisions_sha256: "d".repeat(64),
  audit_head_hash: "h".repeat(64),
  threshold: 0.7,
  threshold_source: "g3-threshold.json"
};
const build = (audience, extra = {}) =>
  buildSpine({
    exportId: "20261224T220427Z",
    audience,
    promoted: PROMOTED,
    parents: PARENTS,
    summary: SUMMARY,
    videos: VIDEOS,
    moments: MOMENTS,
    isPublicSid: (s) => s === PUB_SID,
    eras: ERAS,
    today: TODAY,
    ...extra
  });
const cardsOf = (files) =>
  [...files].filter(([p]) => p.endsWith(".md")).map(([p, t]) => ({ path: p, ...parseCard(t) }));
const priv = build("private");
const pub = build("public");

check("frontmatter round-trips titles with colon, quotes and #, keys sorted", () => {
  const t = frontmatter({ title: 'a: "b" #c', id: "x", arr: ["y", "z"] }, "body\r\n");
  assert.match(t, /^---\narr: .*\nid: .*\ntitle: .*\n---\nbody\n$/);
  assert.deepEqual(parseCard(t).fm, { arr: ["y", "z"], id: "x", title: 'a: "b" #c' });
  assert.throws(() => frontmatter({ nested: { a: 1 } }));
  assert.throws(() => parseCard("no frontmatter"));
});

check("private tree: only estate_relevant with an estate chapter; personal never enters", () => {
  const all = [...priv.files.values()].join("\n");
  assert.ok(!all.includes(cardId("youtube", "vidPERSONAL")));
  assert.ok(!all.includes(cardId("youtube", "vidNOCHAPTR")));
  const l3 = cardsOf(priv.files).filter((c) => c.fm.layer === "L3");
  assert.equal(l3.length, 4); // 3 youtube + 1 notebook source (the notebook itself is the L2 card)
  assert.equal(priv.stats.items, 6);
});

check(
  "private tree: era/gap buckets, channel collections, titles kept, audit hash, inspired sessions",
  () => {
    const c1 = cardsOf(priv.files).find((c) => c.fm.id === cardId("youtube", "vidAAAAAAA1"));
    assert.ok(c1.path.startsWith(`youtube/ERA-5/${slug("Some Channel")}/`));
    assert.equal(c1.fm.title, 'Home repo: "skills" #1 — agents');
    assert.equal(c1.fm.audit_hash, itemHash("youtube", "vidAAAAAAA1"));
    assert.deepEqual(c1.fm.inspired, [PUB_SID, PRIV_SID].sort());
    assert.match(c1.body, /Led to: prime-silo \(aaaaaaaa, 0\.4 h later\)/);
    const gap = cardsOf(priv.files).find((c) => c.fm.id === cardId("youtube", "vidAAAAAAA3"));
    assert.equal(gap.fm.bucket, "GAP-ERA-1-ERA-2");
  }
);

check(
  "private tree: NotebookLM sources sit under their notebook; Chrome is an L2 topic card only",
  () => {
    const nbDir = `notebooklm/${cardId("notebooklm", "nb_notebook01")}`;
    assert.ok(priv.files.has(`${nbDir}/CARD.md`));
    assert.ok(priv.files.has(`${nbDir}/sources/${cardId("notebooklm", "nb_source0001")}.card.md`));
    const nb = parseCard(priv.files.get(`${nbDir}/CARD.md`)).fm;
    assert.equal(nb.items, 1);
    assert.equal(nb.audit_hash, itemHash("notebooklm", "nb_notebook01"));
    const chrome = [...priv.files.keys()].filter((p) => p.startsWith("chrome/"));
    assert.deepEqual(chrome.sort(), ["chrome/ERA-5/topic-ch-03/CARD.md", "chrome/MANIFEST.json"]);
  }
);

check(
  "public tree: public_eligible only, no Chrome, topic collections, no title/channel/audit, day dates",
  () => {
    const cards = cardsOf(pub.files);
    const ids = new Set(cards.map((c) => c.fm.id));
    assert.ok(ids.has(cardId("youtube", "vidAAAAAAA1")));
    assert.ok(!ids.has(cardId("youtube", "vidAAAAAAA2"))); // not public_eligible
    assert.ok(![...pub.files.keys()].some((p) => p.startsWith("chrome/")));
    for (const c of cards) {
      for (const k of ["title", "channel", "audit_hash", "why", "cas", "notebook_id"])
        assert.ok(!(k in c.fm), `public has ${k}`);
      if (c.fm.layer === "L3") assert.match(c.fm.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(c.path, /\/topic-ch-\d\d\//);
    }
    const all = [...pub.files.values()].join("\n");
    for (const s of [
      "Some Channel",
      "Home repo:",
      "MCP deep dive",
      "vidAAAAAAA1",
      PRIV_SID,
      "private-thing",
      "decisions_sha256"
    ])
      assert.ok(!all.includes(s), `public leaks ${s}`);
    const c1 = cards.find((c) => c.fm.id === cardId("youtube", "vidAAAAAAA1"));
    assert.deepEqual(c1.fm.inspired, [PUB_SID]); // only links to public sessions
    assert.equal(c1.fm.source_ref_hash, itemHash("youtube", "vidAAAAAAA1"));
  }
);

check(
  "public tree: the notebook source is public even though its notebook is not (topic collection)",
  () => {
    const ids = new Set(cardsOf(pub.files).map((c) => c.fm.id));
    assert.ok(ids.has(cardId("notebooklm", "nb_source0001")));
    assert.ok(!ids.has(cardId("notebooklm", "nb_notebook01")));
  }
);

check("deterministic: same inputs, same bytes; LF only; manifests verify", () => {
  const again = build("private");
  assert.deepEqual([...again.files.entries()], [...priv.files.entries()]);
  for (const t of priv.files.values()) assert.ok(!t.includes("\r"));
  assert.deepEqual(verifySpine(priv.files), { ok: true, problems: [] });
  assert.deepEqual(verifySpine(pub.files), { ok: true, problems: [] });
  const l0 = JSON.parse(priv.files.get("MANIFEST.json"));
  assert.ok(!("built_at" in l0));
  assert.equal(l0.source.decisions_sha256, "d".repeat(64));
  assert.ok(!("decisions_sha256" in JSON.parse(pub.files.get("MANIFEST.json")).source));
});

check("verify catches a tampered card, an extra file, and a public title/leak", () => {
  const p = [...priv.files.keys()].find((k) => k.endsWith(".card.md"));
  const t = new Map(priv.files);
  t.set(p, t.get(p).replace("About:", "About (edited):"));
  assert.ok(verifySpine(t).problems.some((x) => x.kind === "sha256"));
  const e = new Map(priv.files);
  e.set("youtube/extra.card.md", '---\nid: "x"\n---\n');
  assert.ok(verifySpine(e).problems.some((x) => x.kind === "unlisted-file"));
  const q = new Map(pub.files);
  const pp = [...q.keys()].find((k) => k.endsWith(".card.md"));
  q.set(
    pp,
    q
      .get(pp)
      .replace("---\n", '---\ntitle: "x"\n')
      .replace("About:", "On the t480 at 10.0.0.9 About:")
  );
  const kinds = verifySpine(q).problems.map((x) => x.kind);
  assert.ok(kinds.includes("public-field:title"));
  assert.ok(kinds.includes("scan:address"));
  assert.ok(!kinds.includes("scan:machine name"), "T-068: machine names are allowed in public");
});

check("audit chain: verifies, and a changed event breaks it", () => {
  const body0 = {
    schema: "takeout.audit/1",
    seq: 0,
    at: "t",
    prev_hash: "0".repeat(64),
    item_hash: "a",
    product: "youtube",
    classification: "estate_relevant",
    requires_audit: true,
    public_eligible: true,
    reason_class: "estate_relevant"
  };
  const e0 = { ...body0, hash: sha256(body0) };
  const body1 = { ...body0, seq: 1, prev_hash: e0.hash, item_hash: "b" };
  const e1 = { ...body1, hash: sha256(body1) };
  assert.deepEqual(verifyAuditChain([e0, e1]), { ok: true, count: 2, head: e1.hash });
  assert.equal(verifyAuditChain([e0, { ...e1, public_eligible: false }]).ok, false);
});

check("weave selection: every L2, key-moment L3, thin-bucket L3; bulk L3 stays graph-only", () => {
  const many = Array.from({ length: THIN_BUCKET_MAX + 3 }, (_, i) =>
    yt(`vidBULK${String(i).padStart(4, "0")}`, { concepts: [`topic ${i}`] })
  );
  const big = buildSpine({
    exportId: "E1",
    audience: "private",
    promoted: [...PROMOTED, ...many],
    parents: PARENTS,
    summary: SUMMARY,
    videos: VIDEOS,
    moments: MOMENTS,
    eras: ERAS,
    today: TODAY
  });
  const cards = cardsOf(big.files);
  const picked = selectLongviewCards(cards);
  const pickedIds = new Set(picked.map((c) => c.fm.id));
  for (const c of cards.filter((c) => c.fm.layer === "L2")) assert.ok(pickedIds.has(c.fm.id));
  assert.ok(pickedIds.has(cardId("youtube", "vidAAAAAAA1"))); // a key moment in a big bucket
  assert.ok(!pickedIds.has(cardId("youtube", "vidBULK0000"))); // bulk ERA-5 youtube
  assert.ok(pickedIds.has(cardId("youtube", "vidAAAAAAA3"))); // thin gap bucket
});

check("toLongview: a full LONGVIEW card + row; public rows use the host role and no title", () => {
  const c = cardsOf(priv.files).find((x) => x.fm.id === cardId("youtube", "vidAAAAAAA1"));
  const { card, row } = toLongview(c, { audience: "private", exportId: "E1", host: "t480" });
  assert.deepEqual(Object.keys(card).slice(0, 16), [
    "project",
    "period",
    "intent",
    "applications",
    "capabilities",
    "decisions",
    "outcomes",
    "failures",
    "skills_observed",
    "operator_traits",
    "open_threads",
    "proposed_next",
    "evidence",
    "concepts",
    "session_id",
    "agent"
  ]);
  assert.equal(card.agent, "takeout");
  assert.equal(card.session_id, c.fm.id);
  assert.equal(row.host, "t480");
  assert.equal(row.timestamp, Date.parse("2026-11-15T12:00:00Z"));
  const pc = cardsOf(pub.files).find((x) => x.fm.id === cardId("youtube", "vidAAAAAAA1"));
  const p = toLongview(pc, { audience: "public", exportId: "E1", host: "t480" });
  assert.equal(p.row.host, "t480"); // T-068: machine names allowed in public
  assert.equal(p.row.title, null);
});

check("mergeInventory replaces earlier takeout rows, keeps sessions", () => {
  const inv = [
    { id: "s1", agent: "claude" },
    { id: "old", agent: "takeout" }
  ];
  const out = mergeInventory(inv, [
    { id: "n2", agent: "takeout" },
    { id: "n1", agent: "takeout" }
  ]);
  assert.deepEqual(
    out.map((r) => r.id),
    ["s1", "n1", "n2"]
  );
});

check("arcs: learning touchpoints never make an arc alone and are down-weighted", () => {
  const tp = (sid, project, month, takeout = false) => ({
    sid,
    project,
    month,
    ts: Date.parse(`${month}-10`),
    snippet: "",
    ...(takeout ? { takeout: true } : {})
  });
  const threads = new Map([
    [
      "learned only",
      {
        display: "learned only",
        touchpoints: [
          tp("s0000001", "prime-silo", "2026-01"),
          tp("t0000001", "youtube-learning", "2026-02", true),
          tp("t0000002", "youtube-learning", "2026-03", true)
        ]
      }
    ],
    [
      "learned then built",
      {
        display: "learned then built",
        touchpoints: [
          tp("t0000003", "youtube-learning", "2026-01", true),
          tp("s0000002", "prime-silo", "2026-02"),
          tp("s0000003", "benny", "2026-03")
        ]
      }
    ]
  ]);
  const picked = selectThreads(threads, 10).map((t) => t.key || t.th?.display || t.display);
  assert.ok(!picked.includes("learned only"));
  assert.ok(picked.some((k) => String(k).includes("learned then built")));
});

check("takeout rows are never sessions for moments, and never cross into the public slice", () => {
  const inv = [
    { id: "s1", agent: "claude", timestamp: 1, project: "prime-silo" },
    { id: "t1", agent: "takeout", timestamp: 2, project: "youtube-learning" }
  ];
  const cards = [
    { session_id: "s1", project: "prime-silo", intent: "x", concepts: [] },
    { session_id: "t1", project: "youtube-learning", intent: "y", concepts: [], agent: "takeout" }
  ];
  assert.deepEqual(
    sessionRows(inv, cards).map((r) => r.sid),
    ["s1"]
  );
  const sl = publicSlice(inv, cards);
  assert.deepEqual([...sl.sids], ["s1"]);
  assert.equal(sl.excluded.takeout, 1);
});

console.log(`longview_spine_test: ${pass} passed`);
