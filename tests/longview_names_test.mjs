// T-097: names and relations. No model, no network, made-up cards only.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  anchorsOf,
  answeredBy,
  buildRelations,
  compileSkills,
  compileThings,
  confirmedBy,
  plainWords,
  sharedTerms,
  skillLine,
  skillLines,
  skillsOf,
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
  assert.ok(skillsOf("Debugging git merge tests on windows with docker logs", skills).length === 2);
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

await check("a failure is answered only by something that names the same rare thing, later", () => {
  const fail = fact("f", "s1", "failure", "2026-06-10", "The importer died in lock.mjs");
  const ids = (...more) => answeredBy([fail, ...more]).map((x) => x.to);
  assert.deepEqual(ids(fact("o", "s2", "outcome", "2026-06-12", "Rebuilt lock.mjs with a timer")), [
    "o"
  ]);
  assert.deepEqual(
    ids(fact("o", "s2", "outcome", "2026-06-02", "Rebuilt lock.mjs with a timer")),
    []
  );
  assert.deepEqual(
    ids(fact("o", "s2", "outcome", "2026-09-12", "Rebuilt lock.mjs with a timer")),
    []
  );
  assert.deepEqual(ids(fact("o", "s2", "next", "2026-06-12", "Rebuild lock.mjs with a timer")), []);
  assert.deepEqual(
    ids(fact("o", "s2", "outcome", "2026-06-12", "Rebuilt lock.mjs", "memo-ray")),
    []
  );
  assert.deepEqual(ids(fact("o", "s2", "outcome", "2026-06-12", "The importer runs again")), []);
  const common = Array.from({ length: 9 }, (_, i) =>
    fact(`c${i}`, `c${i}`, "intent", "2026-06-11", "Look at lock.mjs")
  );
  assert.deepEqual(
    ids(...common, fact("o", "s2", "outcome", "2026-06-12", "Rebuilt lock.mjs with a timer")),
    []
  );
  const words = fact(
    "w",
    "s1",
    "failure",
    "2026-06-10",
    "ffmpeg stitching of narrated chapters broke"
  );
  const two = fact("o", "s2", "outcome", "2026-06-11", "Use wave for stitching chapters");
  const three = fact("p", "s2", "outcome", "2026-06-12", "ffmpeg stitching for chapters works");
  assert.equal(answeredBy([words, two]).length, 0); // two shared words are too few
  assert.deepEqual(
    answeredBy([words, two, three]).map((x) => [x.to, x.strength]),
    [["p", "recorded"]]
  );
  assert.deepEqual(anchorsOf("see T-093 in lock.mjs and camelCaseName, plain words"), [
    "lock.mjs",
    "T-093",
    "camelCaseName"
  ]);
});

await check(
  "only a commit on that day or two later confirms, and it proves a change, no more",
  () => {
    const f = fact("o", "s", "outcome", "2026-06-10", "Rebuilt lock.mjs");
    const go = (day, x = f, ours = () => true) =>
      confirmedBy([x], new Map([["lock.mjs", [day]]]), ours);
    assert.equal(go("2026-06-12")[0].strength, "confirmed");
    assert.match(go("2026-06-12")[0].proof, /not proven/);
    assert.equal(go("2026-06-09").length, 0);
    assert.equal(go("2026-06-13").length, 0);
    assert.equal(go("2026-06-10", { ...f, kind: "next" }).length, 0);
    assert.equal(go("2026-06-10", f, () => false).length, 0);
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
    const cards = Array.from({ length: 8 }, (_, i) => ({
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
      [
        ["s1", "time"],
        ["s2", "time"]
      ]
    );
    assert.ok(seen.every((x) => /not a cause/.test(x.proof)));
    assert.ok(r.every((x) => x.proof && ["confirmed", "recorded", "time"].includes(x.strength)));
    assert.deepEqual(
      r.filter((x) => x.from === "s2").map((x) => x.rel),
      ["practised", "used_concept", "used_tool", "worked_on"]
    );
  }
);

console.log(`PASS longview_names (${n})`);
