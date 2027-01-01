// T-095: V3.5. Code chooses the facts, the model writes around them, code checks every sentence.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyRepair,
  badSentences,
  checkSentence,
  factOutline,
  readDraft,
  readTrial,
  renderSection,
  repairRequest,
  toRepair,
  repeatRate,
  sectionLines,
  sectionRequest,
  sectionsPerEra,
  selectTissueForBook,
  smallGroups,
  storyValue,
  tellable,
  wornPhrases,
  writeFactSection
} from "../scripts/longview/lib/fact_book.mjs";

let n = 0;
const check = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const day = (i) => new Date(Date.UTC(2026, 4, 1 + i)).toISOString().slice(0, 10);
const group = (id, type, about, sessions, i, more = {}) => ({
  id,
  type,
  about,
  sessions,
  facts: sessions.map((s) => `f-${id}-${s}`),
  projects: ["app"],
  from: day(i),
  to: day(i + 3),
  hold: 0.5,
  ...more
});

await check("an era gets what its facts can carry; the big eras share the rest", () => {
  const per = sectionsPerEra({
    "ERA-1": { facts: 13, groups: 0, sessions: 6 },
    "ERA-2": { facts: 1, groups: 0, sessions: 1 },
    "ERA-3": { facts: 238, groups: 9, sessions: 51 },
    "ERA-4": { facts: 4056, groups: 402, sessions: 300 },
    "ERA-5": { facts: 2281, groups: 226, sessions: 100 },
    "ERA-6": { facts: 0, groups: 0, sessions: 0 }
  });
  assert.deepEqual(per, {
    "ERA-1": 3,
    "ERA-2": 0,
    "ERA-3": 9,
    "ERA-4": 87,
    "ERA-5": 29,
    "ERA-6": 0
  });
});

await check("a counter from a watch log is not a fact to tell", () => {
  assert.equal(
    tellable({ text: "1 item(s), 2026-02-08 to 2026-02-08. ★ = followed by a session." }),
    false
  );
  assert.equal(tellable({ text: "12 items were moved to the archive by the script." }), true);
});

await check("a thin era tells every story fact once, by date", () => {
  const facts = [5, 1, 3, 2, 4].map((i) => ({
    id: `f${i}`,
    kind: "outcome",
    date: day(i),
    n: 0,
    sid: `s${i}`
  }));
  facts.push({ id: "x", kind: "capability", date: day(0), n: 0, sid: "s1" });
  const g = smallGroups(facts, 2);
  assert.deepEqual(
    g.map((x) => x.facts),
    [
      ["f1", "f2", "f3"],
      ["f4", "f5"]
    ]
  );
});

await check("each chapter is led by a thread; no group twice; same matter waits", () => {
  const groups = [];
  for (let i = 0; i < 12; i++) {
    const a = i < 6 ? ["graph", "node", "edge", `w${i}`] : [`a${i}`, `b${i}`, `c${i}`, `d${i}`];
    groups.push(
      group(`t${i}`, "thread", a, [`s${i}a`, `s${i}b`], i * 5, { hold: i < 6 ? 0.9 : 0.4 })
    );
  }
  for (let i = 0; i < 20; i++)
    groups.push(group(`p${i}`, "session", [`a${i}`, `q${i}`], [`z${i}`], i * 3));
  const ch = selectTissueForBook(groups, 12);
  assert.equal(ch.flat().length, 12);
  assert.ok(ch.every((c) => c[0].type === "thread"));
  assert.equal(new Set(ch.flat().map((g) => g.id)).size, 12);
  const graph = ch.flat().filter((g) => g.about.includes("graph"));
  assert.equal(graph.length, 1); // six threads on one matter, all stronger, and the book tells it once
  assert.deepEqual(ch, selectTissueForBook(groups, 12)); // the same facts give the same plan
  const must = selectTissueForBook(groups, 4, { musts: [(g) => g.id === "t3"] });
  assert.equal(must[0][0].id, "t3");
});

await check("a story is worth more than a list of files that share words", () => {
  const files = {
    hold: 0.7,
    kinds: ["outcome"],
    projects: ["a", "b"],
    from: day(0),
    to: day(90),
    about: ["index.js", "export"]
  };
  const tale = {
    hold: 0.58,
    kinds: ["intent", "failure", "outcome"],
    projects: ["a"],
    from: day(0),
    to: day(9),
    about: ["lock"]
  };
  assert.ok(storyValue(tale) > storyValue(files) + 2);
  const calm = { ...tale, kinds: ["intent", "decision", "outcome"] }; // as many kinds, nothing went wrong
  assert.ok(storyValue(tale) > storyValue(calm));
  const scene = { ...tale, type: "session" };
  assert.ok(storyValue({ ...scene, rich: 20 }) > storyValue({ ...scene, rich: 6 }) + 1);
});

await check("few or no threads: the stories by date fill the era", () => {
  const stories = Array.from({ length: 8 }, (_, i) => group(`p${i}`, "session", [], [`z${i}`], i));
  const one = [group("t", "thread", ["x"], ["a", "b"], 2), ...stories];
  const ch = selectTissueForBook(one, 9);
  assert.equal(ch.flat().length, 9);
  const dates = ch.flat().map((g) => g.from);
  assert.deepEqual(dates, [...dates].sort());
  assert.equal(selectTissueForBook(stories, 6).flat().length, 6);
});

const facts = [
  {
    id: "a",
    sid: "aaaa1111xx",
    kind: "failure",
    n: 1,
    text: "The importer stopped at 512 files because the lock file was stale.",
    date: "2026-08-14",
    machine: "t480",
    project: "silo"
  },
  {
    id: "b",
    sid: "bbbb2222xx",
    kind: "decision",
    n: 1,
    text: "Decided to delete the lock file when its process is gone.",
    date: "2026-08-16",
    machine: "optimus",
    project: "silo"
  },
  {
    id: "c",
    sid: "bbbb2222xx",
    kind: "outcome",
    n: 2,
    text: "The importer finished all 2143 files in one run with lock.mjs.",
    date: "2026-08-16",
    machine: "optimus",
    project: "silo"
  },
  {
    id: "d",
    sid: "bbbb2222xx",
    kind: "outcome",
    n: 3,
    text: "Checks whether the process behind a lock file is alive.",
    date: "2026-08-16",
    machine: "optimus",
    project: "silo"
  },
  {
    id: "e",
    sid: "bbbb2222xx",
    kind: "outcome",
    n: 4,
    text: "Paints the garden fence green every single spring morning.",
    date: "2026-08-16",
    machine: "optimus",
    project: "silo"
  }
];
facts.push({
  ...facts[3],
  id: "plan",
  kind: "next",
  n: 5,
  text: "Write a report about stale importer runs every single Monday morning." // a plan, not an event
});
const ctx = { factById: new Map(facts.map((f) => [f.id, f])), factsOf: new Map() };
for (const f of facts) (ctx.factsOf.get(f.sid) || ctx.factsOf.set(f.sid, []).get(f.sid)).push(f);
const lines = sectionLines({ facts: ["a", "b", "c"], sessions: ["aaaa1111xx", "bbbb2222xx"] }, ctx);

await check("the model sees numbered facts, near background, and never a session id", () => {
  assert.deepEqual(
    lines.map((l) => l.id),
    ["a", "b", "c", "d"]
  ); // the fence has nothing to do with it
  assert.deepEqual(
    lines.map((l) => l.main),
    [true, true, true, false]
  );
  const once = sectionLines(
    { facts: ["a", "b", "c"], sessions: ["aaaa1111xx", "bbbb2222xx"] },
    { ...ctx, elsewhere: new Set(["d"]) }
  );
  assert.deepEqual(
    once.map((l) => l.id),
    ["a", "b", "c"]
  ); // d is another section's own fact
  const r = sectionRequest({
    book: "B",
    part: "P",
    lines,
    kind: "thread",
    lead: true,
    worn: ["of the session record"]
  });
  assert.ok(r.includes("[1] 14 August 2026 · t480 · silo · failure: The importer stopped"));
  assert.ok(r.includes("CHAPTER:") && r.includes("of the session record"));
  assert.ok(!/aaaa1111|bbbb2222/.test(r));
});

await check("a sentence may say only what its fact says", () => {
  const ok = checkSentence(
    "On 14 August the importer stopped at 512 files over a stale lock file [1].",
    lines
  );
  assert.deepEqual([ok.why, ok.marks], [undefined, [1]]);
  const why = (s) => checkSentence(s, lines).why;
  assert.equal(
    why("On August 14th the importer stopped at 512 files over a stale lock file [1]."),
    undefined
  );
  assert.match(why("The importer stopped at 900 files over a stale lock file [1]."), /number/);
  assert.match(
    why("The importer stopped at 512 files and Docker had a stale lock file [1]."),
    /name/
  );
  assert.match(
    why("The whole team lost a weekend and much of its courage that month [1]."),
    /beyond/
  );
  assert.match(why("It failed again at night in the long corridor [9]."), /does not exist/);
  assert.match(why("It took 77 minutes before anyone looked."), /no fact is named/);
  assert.equal(why("A lock is a promise that somebody is still working."), undefined);
});

await check("a fact told without its number gets it; a number that adds nothing goes", () => {
  const s = checkSentence("The importer finished all 2143 files in one run.", lines);
  assert.deepEqual([s.marks, s.why], [[3], undefined]);
  const t = checkSentence(
    "The importer finished all 2143 files in one run with lock.mjs [3][1].",
    lines
  );
  assert.ok(t.marks.includes(3));
});

await check(
  "a worn phrase goes, a broken sentence is told again from its fact, no fact is told twice",
  () => {
    const md = [
      "CHAPTER: **Stale Locks**",
      "### The Lock That Stayed",
      "",
      "The importer stopped at 512 files because the lock file was stale. [1] It was the quiet hunger of the machine that won. The team wept for 40 days [2]. All were sad for 12 weeks [1].",
      "",
      "It finished all 2143 files in one run with lock.mjs [3]."
    ].join("\n");
    const worn = ["quiet hunger of the"];
    const d = readDraft(md, lines, { worn });
    assert.deepEqual([d.title, d.chapter], ["The Lock That Stayed", "Stale Locks"]);
    assert.equal(badSentences(d).length, 3);
    const list = toRepair(d); // not the worn sentence (no fact), not fact 1 (already told)
    assert.deepEqual(
      list.map((x) => x.n),
      [2]
    );
    assert.equal(
      repairRequest(list, lines),
      "1 fact(s), so 1 sentence(s):\n1: Decided to delete the lock file when its process is gone."
    );
    assert.equal(applyRepair(d, list, "1: The team wept for 41 days.", lines, worn).left_out, 3);
    assert.equal(applyRepair(d, list, "", lines).left_out, 3); // no answer: all go
    const r = applyRepair(
      d,
      list,
      "1: An agent decided to delete the lock file when its process is gone.",
      lines,
      worn
    );
    assert.deepEqual([r.fixed, r.left_out], [1, 2]);
    const out = renderSection(r.draft, lines);
    assert.ok(out.startsWith("### The Lock That Stayed\n\n"));
    assert.ok(out.includes("the lock file was stale (sid: aaaa1111)."));
    assert.ok(out.includes("delete the lock file when its process is gone (sid: bbbb2222)."));
    assert.ok(!/wept|hunger|sad/.test(out));
    assert.ok(!/\[\d\]|CHAPTER/.test(out));
  }
);

await check("one draft when the gate is happy, a second one only when it is not", async () => {
  const draft = "### T\n\nThe importer stopped at 512 files because the lock file was stale [1].";
  const run = async (gates, answers) => {
    const asked = [];
    let i = 0;
    const r = await writeFactSection({
      lines,
      request: "R",
      fallback: "F",
      gate: () => ({ errs: gates[i++], cites: 1, words: 600 }),
      ask: async (kind, user) => {
        asked.push([kind, user]);
        return answers.shift();
      }
    });
    return { r, asked };
  };
  const good = await run([[]], [draft]);
  assert.equal(good.asked.length, 1);
  assert.deepEqual(good.r.facts, ["a"]);
  const twice = await run(
    [["too short", "x"], ["too short"]],
    [draft, draft.replace("### T", "### U")]
  );
  assert.equal(twice.asked.length, 2);
  assert.match(twice.asked[1][1], /previous draft[\s\S]*too short/);
  assert.equal(twice.r.title, "U");
  const kept = await run([["a"], ["a", "b"]], [draft, draft.replace("### T", "### U")]);
  assert.equal(kept.r.title, "T"); // the better one is kept, not the last one
});

await check("a short section gets what it left out, and the picture when it lacks it", async () => {
  const asked = [];
  const say = {
    draft:
      "### T\n\nThe importer stopped at 512 files because the lock file was stale [1].\n\nA lock is a promise that somebody is still working.",
    more: [
      "AFTER 1:",
      "We cried for 99 days [2]. A rule only helps when it is applied by a machine.",
      "",
      "AFTER 9:",
      "The importer finished all 2143 files in one run with lock.mjs [3].",
      "",
      "AFTER 2:",
      "Every engineer knows this kind of afternoon. It is long.",
      "",
      "AFTER 2:",
      "The importer stopped at 512 files because the lock file was stale [1]."
    ].join("\n"),
    repair: "1: An agent decided to delete the lock file when its process is gone.",
    theme: "AFTER 1:\nThe vampire fed on the hours nobody counted. It drained 77 people."
  };
  const r = await writeFactSection({
    lines,
    request: "R",
    fallback: "F",
    gate: (md) => ({
      errs: /vampire/.test(md) ? [] : ["tie this episode to the AI Vampire theme"],
      words: md.split(/\s+/).length
    }),
    ask: async (kind, user) => {
      asked.push([kind, user]);
      return say[kind];
    }
  });
  assert.deepEqual(
    asked.map((x) => x[0]),
    ["draft", "more", "repair", "theme"]
  ); // no second draft
  assert.ok(asked[1][1].includes("(2) A lock is a promise") && !asked[1][1].includes("[1]"));
  assert.ok(!asked[3][1].includes("Facts not told yet"));
  const p = r.md.trim().split("\n\n").slice(1);
  assert.deepEqual(
    p.map((x) => x.split(" ").slice(0, 3).join(" ")),
    [
      "The importer stopped",
      "The vampire fed",
      "An agent decided",
      "A lock is",
      "The importer finished"
    ]
  );
  assert.ok(!/cried|77|afternoon/.test(r.md)); // unproven, or only filling
  assert.deepEqual([r.facts.sort(), r.stats.added], [["a", "b", "c"], 3]);
});

await check("the book is told from outside", () => {
  const why = (s) => checkSentence(s, lines).why;
  assert.match(
    why("We found that the importer stopped at 512 files over a stale lock file [1]."),
    /we/
  );
  assert.match(why("Our patience with such a lock is short."), /we/);
  assert.equal(why('The script printed "we are done" and nobody read it.'), undefined);
});

await check("a section without a title gets one; a sermon is not a title", async () => {
  const run = (title) =>
    writeFactSection({
      lines,
      request: "R",
      fallback: "lock, file",
      gate: () => ({ errs: [] }),
      ask: async (kind) =>
        kind === "title"
          ? title
          : "The importer stopped at 512 files because the lock file was stale [1]."
    });
  const named = await run('Title: "The Lock That Stayed."');
  assert.equal(named.title, "The Lock That Stayed");
  assert.ok(named.md.startsWith("### The Lock That Stayed\n"));
  assert.equal((await run("a ".repeat(20))).title, "lock, file");
});

await check("worn phrases and the repeat rate are counted over sections", () => {
  const t = [
    "alpha beta gamma delta epsilon one.",
    "alpha beta gamma delta epsilon two.",
    "alpha beta gamma delta epsilon three."
  ];
  assert.deepEqual(wornPhrases(t), ["alpha beta gamma delta"]);
  assert.deepEqual(wornPhrases(t.slice(0, 2)), []);
  assert.deepEqual(repeatRate(t), { hits: 3, words: 18, per_10k: 1666.7 });
  assert.equal(repeatRate(["Same line here now ok. (sid: aaaa1111)"]).hits, 0);
});

await check("the plan keeps the fixed chapters; a trial holds only its eras", () => {
  const stories = Array.from({ length: 8 }, (_, i) =>
    group(`p${i}`, "session", ["lock"], [`z${i}`], i)
  );
  const all = stories.flatMap((g) =>
    Array.from({ length: 5 }, (_, k) => ({
      id: k ? `${g.id}-${k}` : g.facts[0],
      era: "ERA-3",
      kind: "outcome",
      sid: g.sessions[0],
      text: "x",
      n: k,
      date: g.from
    }))
  );
  const outline = {
    title: "B",
    parts: [
      { n: 0, title: "Before", genesis: true, chapters: [{ n: 1, sections: [{ id: "p0c1s1" }] }] },
      {
        n: 3,
        title: "Three",
        era: "ERA-3",
        chapters: [
          { n: "R3", recap: true, sections: [{ id: "r3" }] },
          { n: 2, title: "old" }
        ]
      }
    ]
  };
  const o = {
    isFixed: (c) => Boolean(c.recap),
    withIds: (ss, p, c) => ss.map((s, i) => ({ ...s, id: `p${p.n}c${c.n}s${i + 1}` }))
  };
  const layers = { facts: all, tissue: { "ERA-3": stories } };
  const whole = factOutline(outline, layers, o);
  assert.equal(whole.parts.length, 2);
  assert.deepEqual(
    whole.parts[1].chapters.map((c) => c.n),
    ["R3", 1, 2]
  );
  assert.equal(whole.parts[1].chapters.flatMap((c) => c.sections).filter((s) => s.facts).length, 8);
  const trial = factOutline(outline, layers, { ...o, trial: readTrial("ERA-3:3") });
  assert.deepEqual(
    trial.parts.map((p) => p.chapters.flatMap((c) => c.sections).length),
    [3]
  );
  assert.equal(readTrial(""), null);
  assert.throws(() => readTrial("ERA-3"), /cannot read/);
});

await check("the whole runner, with a model that only answers what it is asked", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t095-"));
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(
    process.execPath,
    [
      new URL("./fixtures/fact_book_run.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"),
      home
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        BENNY_HOME: home,
        PRIME_SILO_HOME: home,
        LONGVIEW_WORKSPACE: "ws",
        LONGVIEW_EDITION_ROLE: "challenger",
        LONGVIEW_OPUS_DIR: "trial",
        LONGVIEW_BOOK_TRIAL: "ERA-3:3",
        LONGVIEW_BOOK_SEED_DIR: ""
      }
    }
  );
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-1500));
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(out, {
    first: 3,
    again: 0,
    titles: true,
    chapter: "A Name",
    quarantined: 0,
    records: 3
  });
  fs.rmSync(home, { recursive: true });
});

console.log(`PASS longview_fact_book (${n})`);
