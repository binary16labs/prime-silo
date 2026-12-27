// T-068 V1: an unseeded V3.3 book must still plan its era chapters. withMedia puts a fixed
// recap chapter in every era part BEFORE the chapter loop, so "has chapters" can no longer
// mean "planned". Guards needsChapterPlan / nextChapterAfter / unplannedChapters.
//   node tests/longview_book_plan_test.mjs
import assert from "node:assert/strict";
import { eraOutline } from "../scripts/longview/lib/eras.mjs";
import { withMedia } from "../scripts/longview/lib/media.mjs";
import { withGenesis } from "../scripts/longview/lib/genesis.mjs";
import {
  fixedChapters,
  needsChapterPlan,
  nextChapterAfter,
  planPartChapters,
  unplannedChapters
} from "../scripts/longview/lib/opus.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const ERAS = [
  { era_id: "ERA-1", title: "Genesis", date_span: "2025-12-06..2025-12-21" },
  { era_id: "ERA-2", title: "Runtime", date_span: "2026-01-31..2026-03-30" },
  { era_id: "ERA-3", title: "Agents", date_span: "2026-04-07..2026-04-29" },
  { era_id: "ERA-4", title: "Estate", date_span: "2026-05-06..2026-10-31" },
  { era_id: "ERA-5", title: "Factory", date_span: "2026-11-01..present" }
];
const REC = { buckets: { "GAP-ERA-1-ERA-2": { views: 3 } }, moments: [] };
const unseeded = () => withMedia(eraOutline(ERAS, {}), REC);

check("unseeded V3.3 outline: every era part still needs its chapters planned", () => {
  const o = unseeded();
  const eraParts = o.parts.filter((p) => p.era);
  assert.equal(eraParts.length, 5);
  for (const p of eraParts) {
    assert.ok(p.chapters.length >= 1 && p.chapters.every((c) => c.recap), "recap-only");
    assert.equal(needsChapterPlan(p), true, `part ${p.n}`);
  }
  for (const p of o.parts.filter((x) => x.interlude)) assert.equal(needsChapterPlan(p), false);
});

check("unplannedChapters flags recap-only era parts (the F7 gate sees the stub)", () => {
  const holes = unplannedChapters(unseeded()).filter((h) => h.ch === null);
  assert.equal(holes.length, 5);
});

check("seeded / planned era part is not re-planned; recap kept first", () => {
  const o = unseeded();
  const p = o.parts[0];
  p.chapters = [
    ...fixedChapters(p),
    { n: 1, title: "A", sections: [{ id: "p1c1s1" }] },
    { n: 2, title: "B", sections: [{ id: "p1c2s1" }] }
  ];
  assert.equal(needsChapterPlan(p), false);
  assert.equal(p.chapters[0].recap, true);
  assert.equal(unplannedChapters({ parts: [p] }).length, 0);
});

check("nextChapterAfter ignores R/I numbers and never yields NaN", () => {
  assert.equal(nextChapterAfter([{ n: "R1" }], 1), 1);
  assert.equal(nextChapterAfter([{ n: "R1" }, { n: 3 }, { n: 4 }], 1), 5);
  assert.equal(nextChapterAfter([{ n: "I1" }], 7), 7);
  assert.equal(nextChapterAfter(undefined, 2), 2);
  assert.ok(Number.isFinite(nextChapterAfter([{ n: NaN }, { n: "x" }], 1)));
});

check("pre-V3.3 outlines unchanged: empty part needs a plan, planned part does not", () => {
  assert.equal(needsChapterPlan({ n: 1, title: "x" }), true);
  assert.equal(needsChapterPlan({ n: 1, title: "x", chapters: [{ n: 1 }] }), false);
  assert.deepEqual(
    unplannedChapters({ parts: [{ n: 1, chapters: [] }] }).map((h) => h.ch),
    [null]
  );
});

await (async () => {
  const o = unseeded();
  const calls = [];
  const plan = async (part, next) => {
    calls.push([part.n, next]);
    return { chapters: [{ title: `${part.title} one` }, { title: `${part.title} two` }] };
  };
  assert.equal(await planPartChapters(o, { plan, log: () => {} }), true);
  // the C5 stub: 0 planner calls. Fixed: one per era part, numbering continuous from 1.
  assert.equal(calls.length, 5);
  // numbering is continuous from 1 across the five eras (forced + reflection chapters included)
  let expect = 1;
  const eraParts = o.parts.filter((x) => x.era);
  eraParts.forEach((p, i) => {
    assert.equal(calls[i][1], expect, `part ${p.n} starts at ${expect}`);
    assert.equal(p.chapters[0].recap, true, "recap stays first");
    const want = 2 + (p.forced_chapters || []).length + 1; // planned + forced + reflection
    assert.equal(p.chapters.filter((c) => !c.recap).length, want);
    assert.ok(p.chapters.at(-1).reflection);
    expect += want;
  });
  const nums = o.parts
    .flatMap((p) => (p.chapters || []).map((c) => c.n))
    .filter((n) => typeof n === "number");
  assert.deepEqual(
    nums,
    Array.from({ length: expect - 1 }, (_, i) => i + 1)
  );
  assert.equal(o.parts.find((x) => x.interlude).chapters.length, 1, "interlude untouched");
  assert.equal(unplannedChapters(o).filter((h) => h.ch === null).length, 0);
  // resume: nothing left to plan
  calls.length = 0;
  await planPartChapters(o, { plan, log: () => {} });
  assert.equal(calls.length, 0);
  // interrupted before planning → false, nothing planned
  const o2 = unseeded();
  assert.equal(await planPartChapters(o2, { plan, interrupted: () => true, log: () => {} }), false);
  assert.equal(unplannedChapters(o2).filter((h) => h.ch === null).length, 5);
  pass++;
  console.log(
    "  ok  planPartChapters: unseeded V3.3 plans all 5 eras, recap first, numbering continuous, resume-safe"
  );
})();

check(
  "nextChapterAfter never skips: current above the max stays, prologue 0 → 1 (antigravity V2)",
  () => {
    assert.equal(nextChapterAfter([{ n: 0 }], 1), 1);
    assert.equal(nextChapterAfter([{ n: 1 }, { n: 2 }], 5), 5);
    assert.equal(nextChapterAfter([{ n: 1 }, { n: 2 }], 2), 3);
  }
);

check("needsChapterPlan: a null chapter entry is not a planned chapter", () => {
  assert.equal(needsChapterPlan({ n: 9, title: "x", chapters: [null] }), true);
  assert.equal(needsChapterPlan({ n: 9, title: "x", chapters: [null, { n: 1 }] }), false);
});

await (async () => {
  // the real C5 order: eraOutline → withGenesis (prologue chapter 0) → withMedia (recaps)
  const o = withMedia(withGenesis(eraOutline(ERAS, {}), {}), REC);
  const calls = [];
  const plan = async (part, next) => {
    calls.push(next);
    return { chapters: [{ title: `${part.title} one` }, { title: `${part.title} two` }] };
  };
  await planPartChapters(o, { plan, log: () => {} });
  assert.equal(calls.length, 5);
  assert.equal(calls[0], 1, "first era chapter is Chapter 1, right after the Chapter 0 prologue");
  const nums = o.parts
    .flatMap((p) => (p.chapters || []).map((c) => c.n))
    .filter((n) => typeof n === "number");
  assert.equal(nums[0], 0);
  assert.deepEqual(
    nums,
    Array.from({ length: nums.length }, (_, i) => i),
    "chapters 0..N with no gap"
  );
  pass++;
  console.log("  ok  genesis + media + plan: Chapter 0 prologue, then 1..N with no gap");
})();

console.log(`longview_book_plan_test: ${pass}/9 ok`);
