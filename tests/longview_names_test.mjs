// T-097: names and relations. No model, no network, made-up cards only.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  anchorsOf,
  buildRelations,
  doing,
  compileSkills,
  compileThings,
  confirmedBy,
  plainWords,
  reviewSkills,
  saysChanged,
  sharedTerms,
  skillLine,
  skillLines,
  skillsOf,
  suggestSkills,
  termKey,
  thingOf
} from "../scripts/longview/lib/names.mjs";

let n = 0;
const check = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const load = (f) =>
  JSON.parse(fs.readFileSync(new URL(`../scripts/longview/names/${f}`, import.meta.url), "utf8"));
const list = load("skills.json");
const skills = compileSkills(list);
const thingList = load("things.json");
const things = compileThings(thingList);

await check("the list holds 30 to 50 skills, each once and in a known group", () => {
  assert.ok(skills.length >= 30 && skills.length <= 50);
  assert.equal(new Set(skills.map((s) => s.name)).size, skills.length);
  const first = list.skills[0];
  assert.throws(() => compileSkills({ ...list, skills: [first, first] }), /twice/);
  assert.throws(() => compileSkills({ ...list, groups: {} }), /no group/);
});

await check("different wordings of one skill get one name", () => {
  for (const [line, id] of [
    ["Writing a dedicated mutation test suite", "SK-mutation"],
    ["breaking: apply-run-restore pattern", "SK-mutation"],
    ["diagnosing silent CI failures", "SK-root-cause"],
    ["Root cause analysis of false negatives", "SK-root-cause"],
    ["Secure remote access setup", "SK-privacy"],
    ["Writing unit tests for complex data", "SK-tests"],
    ["Cypher queries against the store", "SK-graph"],
    ["Implementation planning", "SK-planning"]
  ])
    assert.ok(skillsOf(line, skills).includes(id), `${line}: ${skillsOf(line, skills)}`);
  assert.ok(!skillsOf("Reading test suites to learn the flow", skills).includes("SK-tests"));
  assert.deepEqual(skillsOf("Being curious", skills), []);
});

await check("what was done decides the name, not a word in passing", () => {
  for (const [line, id] of [
    ["Debugging a stuck worker (stopping it without stopping Neo4j)", "SK-debug"],
    ["Reading the server API code for naming mistakes", "SK-code-reading"],
    ["Reading existing routes and schemas to add a field", "SK-code-reading"],
    ["Reproducing a broken gate in a clean worktree", "SK-reproduce"],
    ["Code search and replace with a tool", "SK-refactor"],
    ["Tuning agent system prompts for short answers", "SK-prompting"],
    ["Building a knowledge graph from cards", "SK-graph"],
    ["Verification of the packaged installer", "SK-verify"],
    ["Git worktree handling", "SK-git"]
  ])
    assert.deepEqual(skillsOf(line, skills), [id], line);
  // these do not show the skill whose word they hold, and nothing else either
  for (const [line, not] of [
    ["Reproducing a virtual environment inside a build", "SK-reproduce"],
    ["Load-bearing concurrency testing", "SK-processes"],
    ["Understanding the failure modes of a target", "SK-root-cause"],
    ["Building a helper for the knowledge graph", "SK-graph"],
    ["Executing Node.js scripts", "SK-scripting"],
    ["Creating an entry point for the user", "SK-docs"]
  ])
    assert.ok(!skillsOf(line, skills).includes(not), line);
  assert.equal(doing("state machine testing").act, "check");
  assert.equal(doing("Verification of the schema design").act, "check");
  assert.equal(doing("Careful reading of logs").act, "read");
});

await check("a file is changed only when the text says so", () => {
  for (const t of [
    "Added a timer to lock.mjs",
    "Created a.mjs and updated lib/lock.mjs with a timer",
    "lock.mjs updated to hold a timer",
    "Re-wrote lock.mjs for the new timer",
    "Committed the content-addressed timer (`lib/lock.mjs`) with its guard"
  ])
    assert.ok(saysChanged(t, "lock.mjs"), t);
  for (const t of [
    "Read lock.mjs through; the gate is green",
    "Use the existing timer (lock.mjs) instead of building one",
    "Added a test that reads lock.mjs",
    "Created a plan with proposed changes for lock.mjs",
    "Do not change lock.mjs",
    "Added a long and careful note on timers, clocks, holders and the order in which they start, lock.mjs",
    "The gate lock.mjs remains green",
    // third blind check: a word of change that is not about the file
    "The gate (lock.mjs) is now VERIFIED GREEN against the live server",
    "Found the two files that need fixing first: lock.mjs and clock.mjs",
    "Wrote a check for each of the twelve world-build steps in lock.mjs",
    "Added a tag to the lock.css link in index.html"
  ])
    assert.ok(!saysChanged(t, t.includes("lock.css") ? "lock.css" : "lock.mjs"), t);
});

await check("words inside code and file names name no skill", () => {
  assert.equal(
    plainWords("Replacing `read_install_key` in server/git/log.mjs now"),
    "Replacing in now"
  );
  assert.deepEqual(skillsOf("Replacing `install()` and read_install_key", skills), []);
  assert.deepEqual(skillLines({ skills_observed: ["one; two", "three"] }), ["one", "two", "three"]);
  assert.deepEqual(skillLines({}), []);
});

await check("our systems and outside tools have one name", () => {
  assert.equal(thingOf("Space Agent UI", things), "SY-prime-silo");
  assert.equal(thingOf("prime-silo backend", things), "SY-prime-silo");
  assert.equal(thingOf("memo-ray agent-os-dashboard", things), "SY-memo-ray");
  assert.equal(thingOf("Claude Code Review", things), "TL-claude-code");
  assert.equal(thingOf("a spreadsheet", things), undefined);
});

await check(
  "terms: three sessions make one, longer wordings join, single words collect nothing",
  () => {
    const item = (sid, ...terms) => ({ sid, terms });
    const items = [
      item("s1", "Mutation Testing", "graph", "State Machine (scenes)", "lone idea"),
      item("s2", "mutation-testing", "graph", "state machines"),
      item("s3", "mutation testing", "graph", "State Machine", "graph theory of everything"),
      item("s4", "mutation testing harness", "old words", "noise term"),
      item("s5", "noise term"),
      item("s6", "noise term")
    ];
    const t = sharedTerms(items, {
      prefix: "CO",
      join: { "old words": "state machine" },
      drop: ["noise term"]
    });
    assert.deepEqual(
      t.terms.map((x) => [x.id, x.sessions]),
      [
        ["CO-mutation-testing", 4],
        ["CO-state-machine", 4],
        ["CO-graph", 3]
      ]
    );
    assert.equal(t.of.get(termKey("Mutation testing harness")), "CO-mutation-testing");
    assert.equal(t.of.get(termKey("graph theory of everything")), undefined);
    assert.equal(t.of.get(termKey("noise term")), undefined);
    assert.ok(!t.terms.some((x) => /\(/.test(x.name)));
    const again = sharedTerms([...items].reverse(), {
      prefix: "CO",
      join: { "old words": "state machine" },
      drop: ["noise term"]
    });
    assert.deepEqual(
      again.terms.map((x) => [x.id, x.sessions]),
      t.terms.map((x) => [x.id, x.sessions])
    );
  }
);

const D = (d) => Date.parse(`${d}T10:00:00Z`);
const fact = (id, sid, kind, date, text, project = "prime-silo") => ({
  id,
  sid,
  kind,
  n: 1,
  text,
  ts: D(date),
  date,
  project
});

await check("names in a fact: files, tickets and long identifiers", () => {
  assert.deepEqual(anchorsOf("see T-093 in lock.mjs and camelCaseName, plain words"), [
    "lock.mjs",
    "T-093",
    "camelCaseName"
  ]);
});

await check("a broad word alone gives no name (second blind check)", () => {
  const not = [
    ["reproducible gate execution", "SK-gates"],
    ["Synthesizing design migration strategy", "SK-distil"],
    ["Writing reusable utility modules for core components", "SK-refactor"],
    ["Adversarial testing of system invariants", "SK-independent"],
    ["Incremental refactoring of a live dispatch block", "SK-git"],
    ["careful handling of URL encoding in dynamic inputs", "SK-windows"],
    ["Executing headless HTTP server with multiple fold inputs", "SK-browser"],
    ["Dependency resolution via ticket state", "SK-environment"],
    ["network client writing (http.request)", "SK-network"],
    ["Reading multiple ticket files for state checks", "SK-tickets"],
    ["Writing an API client with retries", "SK-api"],
    ["Mapping endpoint names to handlers", "SK-api"],
    ["Refactoring of the environment setup", "SK-environment"]
  ];
  for (const [line, id] of not) assert.ok(!skillsOf(line, skills).includes(id), line);
  const yes = [
    ["Knowledge synthesis from multiple sources", "SK-distil"],
    ["Refining existing guard scripts to cover more edge cases", "SK-gates"],
    ["Independent verification of a closed contract", "SK-independent"],
    ["Using network discovery techniques", "SK-network"],
    ["Modularizing code for reusability", "SK-refactor"],
    ["Dependency installation into a venv", "SK-environment"]
  ];
  for (const [line, id] of yes) assert.deepEqual(skillsOf(line, skills), [id], line);
});

await check(
  "only a commit on that day or two later confirms, and it proves a change, no more",
  () => {
    const f = fact("o", "s", "outcome", "2026-06-10", "Updated lock.mjs");
    const go = (day, x = f, ours = () => true) =>
      confirmedBy([x], new Map([["lock.mjs", [day]]]), ours);
    assert.equal(go("2026-06-12")[0].strength, "confirmed");
    assert.match(go("2026-06-12")[0].proof, /not proven/);
    assert.equal(go("2026-06-09").length, 0);
    assert.equal(go("2026-06-13").length, 0);
    assert.equal(go("2026-06-10", { ...f, kind: "next" }).length, 0);
    assert.equal(go("2026-06-10", f, () => false).length, 0);
    assert.equal(go("2026-06-10", { ...f, text: "Read lock.mjs through" }).length, 0);
  }
);

await check("a skill over time is dates, with the moments it came back", () => {
  const s = skillLine("SK-x", [
    { date: "2026-06-01" },
    { date: "2026-06-01" },
    { date: "2026-06-20" },
    { date: "2026-09-01" }
  ]);
  assert.deepEqual(
    [s.first, s.last, s.sessions, s.back],
    ["2026-06-01", "2026-09-01", 4, ["2026-09-01"]]
  );
  assert.deepEqual(s.months, { "2026-06": 3, "2026-09": 1 });
});

await check(
  "relations: every one has a strength and a proof; a video is close in time, never a cause",
  () => {
    const cards = Array.from({ length: 24 }, (_, i) => ({
      sid: `s${i}`,
      date: "2026-06-10",
      card: {
        skills_observed: ["Debugging", ...(i === 1 ? ["Cypher queries"] : [])],
        concepts: i < 3 ? ["drift detection"] : [],
        applications: i === 2 ? ["Neo4j", "space agent"] : []
      }
    }));
    const concepts = sharedTerms(
      cards.map((c) => ({ sid: c.sid, terms: c.card.concepts })),
      { prefix: "CO" }
    );
    const video = (sid, ...ideas) => ({
      video_id: `v-${sid}`,
      sid,
      lag_h: 50,
      watched_at: "2026-06-08T10:00:00Z",
      concepts: ideas
    });
    const r = buildRelations({
      cards,
      facts: [],
      skills,
      concepts,
      things,
      commits: new Map(),
      ours: () => true,
      moments: [
        video("s0", "drift detection"),
        video("s1", "building a knowledge graph"),
        video("s2", "what is neo4j"),
        video("s3", "debugging tricks"), // everybody debugs: says nothing
        video("s4", "cooking"),
        video("zz", "knowledge graph")
      ]
    });
    const seen = r.filter((x) => x.rel === "watched_before");
    assert.deepEqual(
      seen.map((x) => [x.to, x.strength]),
      [["s0", "time"]],
      "a shared concept is a subject; one skill (s1) or one tool (s2) in common is not"
    );
    assert.ok(seen.every((x) => /not a cause/.test(x.proof)));
    assert.ok(r.every((x) => x.proof && ["confirmed", "recorded", "time"].includes(x.strength)));
    assert.deepEqual(
      r.filter((x) => x.from === "s2").map((x) => x.rel),
      ["practised", "used_concept", "used_tool", "worked_on"]
    );
  }
);

await check(
  "a new skill is suggested once, from five sessions on, and never again once answered",
  () => {
    const line = (i) => `Pattern extraction ${i}`;
    const items = Array.from({ length: 5 }, (_, i) => ({
      sid: `s${i}`,
      lines: [line(i), "Debugging"]
    }));
    const ask = (list, decided = [], known = skills) =>
      suggestSkills(list, known, decided).suggestions;
    const [one, ...rest] = ask(items);
    assert.deepEqual([one.key, one.sessions, rest.length], ["pattern extraction", 5, 0]);
    assert.equal(one.examples.length, 3);
    assert.deepEqual(ask(items.slice(1)), [], "four sessions are not enough");
    const twice = items.slice(1).concat({ sid: "s1", lines: [line(9)] });
    assert.deepEqual(ask(twice), [], "the same session twice counts once");
    assert.deepEqual(ask(items, [{ key: "pattern extraction", answer: "no" }]), []);
    assert.equal(suggestSkills(items, skills).unnamed, 5, "a named line is never suggested");
    const long = Array.from({ length: 12 }, (_, i) => ({
      sid: `s${i}`,
      lines: ["Colour palette harmony"]
    }));
    assert.equal(ask(long).length, 1, "two phrases of one line are one suggestion");
    const known = items.map(({ sid }) => ({ sid, lines: ["Colour palette choices for neo4j"] }));
    assert.deepEqual(ask(known), [], "a line on a known subject is no new skill");
  }
);

await check(
  "the owner's answer joins a phrase to a skill, or makes one; the list itself stays",
  () => {
    const key = "pattern extraction";
    const join = compileSkills(list, [{ key, answer: "join", to: list.skills[0].id }]);
    assert.deepEqual(skillsOf("Pattern extraction twice", join), [list.skills[0].id]);
    const made = compileSkills(list, [
      { key, answer: "new", to: "SK-pattern-extraction", name: "Finding patterns", in: "CRAFT-A" }
    ]);
    assert.equal(made.length, list.skills.length + 1);
    assert.deepEqual(skillsOf("Extracting a pattern; pattern extraction", made), [
      "SK-pattern-extraction"
    ]);
    assert.deepEqual(skillsOf("Cooking", made), [], "the new skill takes only its own phrase");
    assert.equal(compileSkills(list).length, list.skills.length);
    assert.throws(
      () => compileSkills(list, [{ key, answer: "join", to: "SK-nowhere" }]),
      /not in the list/
    );
  }
);

await check("the list shows what went quiet and what is too wide", () => {
  const s = (id, sessions, last) => ({ id, sessions, last });
  assert.deepEqual(
    reviewSkills([s("a", 50, "2026-12-30"), s("b", 4, "2026-09-01"), s("c", 0, null)], {
      sessions: 100,
      today: "2026-12-31"
    }),
    { quiet: ["b"], wide: ["a"] }
  );
});

console.log(`PASS longview_names (${n})`);
