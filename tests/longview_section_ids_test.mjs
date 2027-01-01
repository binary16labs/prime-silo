// T-090: every planned section has its own id, so it has its own file and is in the book once.
// In the C6 private book 145 sections were planned with 134 different ids: 11 were never written, 11
// were printed twice, and COVERAGE.md said "0 missing".
//   node tests/longview_section_ids_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hasUnwrittenSections,
  minChunksFor,
  nearCopies,
  planPartChapters,
  repairSectionIds,
  repeatedSections,
  withSectionIds
} from "../scripts/longview/lib/opus.mjs";
import { scopeChunks } from "../scripts/longview/lib/eras.mjs";
import { checkPhase } from "../scripts/longview/lib/phase_gate.mjs";

let pass = 0;
const check = async (name, fn) => {
  await fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const ids = (o) => o.parts.flatMap((p) => p.chapters.flatMap((c) => c.sections.map((s) => s.id)));
const book = (...chapters) => ({
  parts: [{ n: 1, chapters: chapters.map((list, i) => ({ n: i + 1, sections: list })) }]
});
const sec = (id) => ({ id, title: id });

await check("the code sets every id, whatever the model sent", () => {
  const got = withSectionIds(
    [{ id: "p1c2s3", title: "a" }, { id: "p1c2s3", title: "b" }, { title: "c" }],
    { n: 4 },
    { n: 9 }
  );
  assert.deepEqual(
    got.map((s) => s.id),
    ["p4c9s1", "p4c9s2", "p4c9s3"]
  );
  assert.deepEqual(
    got.map((s) => s.title),
    ["a", "b", "c"]
  );
});

await check("the prompt no longer shows an id to copy", () => {
  const p = fs.readFileSync(
    new URL("../scripts/longview/prompts/vampire_chapter_sections.md", import.meta.url),
    "utf8"
  );
  assert.ok(!/p\d+c\d+s\d+/i.test(p) && !/"id"/.test(p));
});

await check("repeated ids are found, also when only the letter case differs", () => {
  const o = book([sec("p1c1s1"), sec("p1c2s3")], [sec("P1C2S3"), sec("p1c2s2")]);
  assert.deepEqual(
    repeatedSections(o).map((x) => x.s.id),
    ["P1C2S3"]
  );
  assert.equal(repeatedSections({}).length, 0);
});

await check(
  "repair: the first keeps its file, later ones get a free id, order and count stay",
  () => {
    const o = book([sec("p1c2s3"), sec("p1c1s2")], [sec("p1c2s3"), sec("p1c2s3"), sec("p1c2s1")]);
    const done = repairSectionIds(o);
    assert.equal(done.length, 2);
    const after = ids(o);
    assert.equal(after.length, 5);
    assert.equal(new Set(after).size, 5);
    assert.equal(after[0], "p1c2s3");
    assert.equal(after[4], "p1c2s1");
    assert.deepEqual(repairSectionIds(o), [], "a repaired outline is left alone");
  }
);

await check("a book with a repeated id is not finished, so it is never a seed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t090-"));
  fs.mkdirSync(path.join(dir, "sections"));
  for (const id of ["a", "b"]) fs.writeFileSync(path.join(dir, "sections", `${id}.md`), "x");
  const save = (o) => fs.writeFileSync(path.join(dir, "outline.json"), JSON.stringify(o));
  save(book([sec("a"), sec("b")]));
  assert.equal(hasUnwrittenSections(dir), false);
  save(book([sec("a"), sec("b"), sec("a")]));
  assert.equal(hasUnwrittenSections(dir), true);
  fs.rmSync(dir, { recursive: true });
});

await check("a part that holds only its recap, or a section without an id, is not finished", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t093-"));
  fs.mkdirSync(path.join(dir, "sections"));
  fs.writeFileSync(path.join(dir, "sections", "a.md"), "x");
  const recap = { n: "R1", recap: true, sections: [sec("a")] };
  fs.writeFileSync(
    path.join(dir, "outline.json"),
    JSON.stringify({ parts: [{ n: 1, chapters: [recap] }] })
  );
  assert.equal(hasUnwrittenSections(dir), true);
  fs.rmSync(dir, { recursive: true });
  const o = book([sec("p1c1s1"), { title: "no id" }]);
  repairSectionIds(o);
  assert.deepEqual(ids(o), ["p1c1s1", "p1c1s2"]);
});

const part = (n, chapters) => ({ n, title: `P${n}`, era: `ERA-${n}`, chapters });
const quiet = () => {};
await check(
  "a part whose plan fails is asked again before the next part takes its numbers",
  async () => {
    const o = { parts: [part(1), part(2)] };
    const calls = [];
    await planPartChapters(o, {
      log: quiet,
      plan: async (p, next, attempt) => {
        calls.push([p.n, next, attempt]);
        return p.n === 1 && attempt < 2 ? null : { chapters: [{ title: "A" }, { title: "B" }] };
      }
    });
    assert.deepEqual(calls, [
      [1, 1, 0],
      [1, 1, 1],
      [1, 1, 2],
      [2, 4, 0]
    ]);
  }
);

await check("a model call that breaks costs one try, not the run", async () => {
  const o = { parts: [part(1)] };
  await planPartChapters(o, {
    log: quiet,
    plan: async (p, next, attempt) => {
      if (!attempt) throw new Error("connection lost");
      return { chapters: [{ title: "A" }] };
    }
  });
  assert.equal(o.parts[0].chapters[0].title, "A");
});

await check("a part planned on a later run never takes a used chapter number", async () => {
  const o = {
    parts: [
      part(1),
      part(2, [
        { n: 1, title: "X" },
        { n: 2, title: "Y" }
      ])
    ]
  };
  await planPartChapters(o, { log: quiet, plan: async () => ({ chapters: [{ title: "A" }] }) });
  const nums = o.parts.flatMap((p) => p.chapters.map((c) => c.n));
  assert.equal(new Set(nums).size, nums.length);
});

await check(
  "near copies: same text twice is found, the same file twice and short texts are not",
  () => {
    const words = (seed) =>
      Array.from({ length: 80 }, (_, i) => `w${(i * seed) % 97}x${i % 7}`).join(" ");
    const a = words(3);
    const got = nearCopies([
      ["s1", a],
      ["s2", words(5)],
      ["s3", `${a} and a few words more`],
      ["s1", a],
      ["s4", "too short"],
      ["s5", "too short"]
    ]);
    assert.deepEqual(
      got.map((x) => [x.a, x.b]),
      [["s1", "s3"]]
    );
    assert.ok(got[0].share > 0.9);
  }
);

await check("era 2 public: an era with one session is used, others keep the signed two", () => {
  const counts = { "ERA-2": { t480: 1 }, "ERA-4": { t480: 300, optimus: 2 }, "ERA-1": {} };
  assert.equal(minChunksFor("ERA-2", counts), 1);
  assert.equal(minChunksFor("ERA-4", counts), 2);
  assert.equal(minChunksFor("ERA-1", counts), 2);
  assert.equal(minChunksFor("ERA-9", counts), 2);
  const index = new Map([
    ["aaaaaaaa", { era: "ERA-2", host: "t480" }],
    ["bbbbbbbb", { era: "ERA-4", host: "t480" }]
  ]);
  const chunks = ["aaaaaaaa", "bbbbbbbb"].map((x) => ({ source: `longview_card_${x}.md` }));
  const r = scopeChunks(chunks, "ERA-2", index, { minInEra: minChunksFor("ERA-2", counts) });
  assert.deepEqual(
    r.chunks.map((c) => c.source),
    ["longview_card_aaaaaaaa.md"]
  );
});

await check("the gate stops a book with a repeated id; near copies are only a warning", () => {
  const startedMs = Date.now() - 60000;
  const ts = new Date().toISOString();
  const run = (extra) =>
    checkPhase("opus", {
      exitOk: true,
      startedMs,
      ledger: [
        { ts, phase: "opus", artifact: "section:a", ok: true },
        { ts, phase: "opus", artifact: "coverage", ok: true, sections_missing: 0, ...extra },
        { ts, phase: "opus", artifact: "citation_audit", ok: true, unknown_after: 0, cited: 3 }
      ],
      stat: () => ({ size: 5_000_000, mtimeMs: Date.now() }),
      paths: { bookMd: "B.md" }
    });
  assert.equal(run({}).verdict, "pass", "records from before the check are judged as before");
  assert.equal(run({ sections_repeated_id: 0, sections_near_copies: 0 }).verdict, "pass");
  assert.equal(run({ sections_repeated_id: 11 }).verdict, "fail");
  assert.equal(run({ sections_near_copies: 2 }).verdict, "warn");
});

console.log(`PASS longview_section_ids (${pass})`);
