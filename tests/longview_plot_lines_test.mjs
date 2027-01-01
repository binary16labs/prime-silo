// T-100 and T-101: plot lines over all eras, and the page on how the book was made. Made-up groups.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LINES, chaptersByLine, linesOf, share } from "../scripts/longview/lib/plot_lines.mjs";
import { factOutline } from "../scripts/longview/lib/fact_book.mjs";
import { cycleRecords, makingBlock } from "../scripts/longview/lib/making.mjs";

let n = 0;
const check = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const SAY = {
  memory: "memo-ray keeps session history after compaction",
  system: "the manifest and the schema of the pipeline",
  machines: "the GPU ran out of memory on optimus",
  trust: "a blind audit and a mutation the gate missed",
  storage: "backup, quarantine and dedup of the archive",
  making: "LONGVIEW wrote the SAD and the AI Vampire challenger"
};
const text = new Map();
const group = (kind, i, day = 10 + i) => {
  const id = `${kind}-${i}`;
  text.set(id, SAY[kind] || "nothing in particular");
  const d = `2026-${{ memory: "06", system: "07", machines: "08", trust: "09", storage: "10", making: "06" }[kind] || "06"}-${day}`;
  return {
    id,
    type: i % 3 ? "session" : "thread",
    facts: [`f-${id}`],
    sessions: [`s-${id}`],
    about: [`${kind}${i}`],
    projects: [],
    kinds: ["outcome"],
    rich: 3,
    from: d,
    to: d
  };
};
const many = (kind, k) => Array.from({ length: k }, (_, i) => group(kind, i));
const textOf = (g) => text.get(g.id);

await check("a group belongs to the line its words speak of most", () => {
  const g = Object.keys(SAY).flatMap((k) => many(k, 5));
  const of = linesOf(g, textOf, { newest: true });
  for (const x of g) assert.equal(of.get(x.id), x.id.split("-")[0], x.id);
});
await check("no words, no line; a line with too few groups is given up", () => {
  const g = [...many("trust", 6), ...many("storage", 2), ...many("plain", 2)];
  const of = linesOf(g, textOf);
  assert.equal(of.has("plain-0"), false);
  assert.ok(![...of.values()].includes("storage"));
});
await check(
  "the story of the book stands only in the newest era, also when little is known of it",
  () => {
    const g = [...many("trust", 6), ...many("system", 6), group("making", 0)];
    assert.ok(![...linesOf(g, textOf).values()].includes("making"));
    assert.equal(linesOf(g, textOf, { newest: true }).get("making-0"), "making");
    const ch = chaptersByLine(g, 12, textOf, { newest: true });
    assert.equal(ch.at(-1).line, "making"); // last, though its day is the earliest
    assert.equal(ch.at(-1).title, LINES.at(-1).title);
  }
);
await check("the sections are shared out: all of them, none over what a line has", () => {
  assert.deepEqual(share(10, { a: 2, b: 30 }), { a: 2, b: 8 });
  const s = share(20, { a: 40, b: 20, c: 4 });
  assert.equal(s.a + s.b + s.c, 20);
  assert.ok(s.a > s.b && s.c >= 3);
  assert.equal(share(4, { a: 9, b: 9 }).a + share(4, { a: 9, b: 9 }).b, 4);
  assert.deepEqual(share(50, { a: 2, b: 3 }), { a: 2, b: 3 });
});
await check("lines follow each other in time, and no group is told twice", () => {
  const ch = chaptersByLine([...many("trust", 9), ...many("memory", 9)], 12, textOf);
  assert.deepEqual([...new Set(ch.map((c) => c.line))], ["memory", "trust"]);
  const ids = ch.flatMap((c) => c.groups.map((g) => g.id));
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, 12);
});
await check("an era with too little for two lines goes by date as before", () => {
  assert.equal(chaptersByLine(many("trust", 9), 6, textOf), null);
  assert.equal(chaptersByLine([...many("trust", 9), ...many("memory", 9)], 5, textOf), null);
});
await check("the outline names chapters by line, and without lines it is what it was", () => {
  const g = [...many("trust", 20), ...many("memory", 20)];
  const facts = g.map((x) => ({
    id: x.facts[0],
    sid: x.sessions[0],
    era: "ERA-5",
    kind: "outcome",
    text: textOf(x),
    date: x.from
  }));
  const go = (o) =>
    factOutline(
      { parts: [{ era: "ERA-5", title: "E", chapters: [] }] },
      { facts, tissue: { "ERA-5": g } },
      { withIds: (x) => x, ...o }
    ).parts[0].chapters;
  const lined = go({ byLine: chaptersByLine });
  assert.ok(lined.every((c) => c.line && /Making it remember|Who checks/.test(c.title)));
  assert.match(lined[0].title, /\(1 of \d\)$/);
  assert.ok(go({}).every((c) => !c.line));
});
await check("the page of numbers: saved records only, no ids, no quotes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "making-"));
  const put = (f, x) => fs.writeFileSync(path.join(dir, f), JSON.stringify(x));
  for (const c of ["C2", "C10", "C9"]) put(`${c}.json`, {});
  put("C9.closed.json", { closed_at: "2026-12-31T23:00:00Z", closed_by: "someone's words" });
  put("C9.promotion.json", {
    decision: "promote",
    owner_words: "a private sentence",
    promoted: { edition: { book: "2026-12-29-c9-private-challenger" } },
    evidence: { blind_check: { supported_of_60: { c9: 1, "c9-challenger": 47 } } }
  });
  const r = cycleRecords(dir);
  assert.deepEqual(
    r.map((x) => x.cycle),
    ["C2", "C9", "C10"]
  );
  assert.equal(r[1].held, 47); // the chosen book, not the other one of that cycle
  const sid = "0123456789abcdef0123456789abcdef";
  const at = Date.parse("2026-12-28T12:00:00Z");
  const t = makingBlock({
    records: r,
    inventory: [
      { id: sid, agent: "Claude", timestamp: at, title: "secret title" },
      { id: "b", agent: "Antigravity", timestamp: at - 1e9 },
      { id: "c", agent: "takeout", timestamp: at + 1e9 }
    ]
  });
  assert.match(t, /3 sessions: 1 with Claude, 1 with Antigravity and 1 from other/);
  assert.match(t, /is from 28 December 2026/);
  assert.match(t, /\| C9 \| 31 December 2026 \| chosen \| 47 of 60 \|/);
  assert.match(t, /\| C2 \| still open \| no decision on record \| not on record \|/);
  assert.doesNotMatch(t, /secret|private sentence|someone|0123456789/);
  assert.equal(makingBlock({ records: [], inventory: [{}] }), "");
  fs.rmSync(dir, { recursive: true });
});
console.log(`PASS longview_plot_lines (${n})`);
