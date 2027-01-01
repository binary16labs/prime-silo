// T-091: fact nodes, spine and tissue. Every fact is kept, traceable and placed once; groups hold
// together; the public layers can only come from the public cards.
//   node tests/longview_layers_test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFacts,
  buildSpine,
  buildTissue,
  checkLayers,
  factId,
  wordWeights
} from "../scripts/longview/lib/layers.mjs";
import { cardFacts, cardLines } from "../scripts/longview/lib/citation_grounding.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const ERAS = [
  { era_id: "ERA-3", title: "Agents", date_span: "2026-04-07..2026-04-29" },
  { era_id: "ERA-4", title: "Estate", date_span: "2026-05-06..2026-10-31" }
];
const day = (d) => Date.parse(`${d}T10:00:00Z`);
const inventory = [
  { id: "aaaaaaaa-1", timestamp: day("2026-04-10"), host: "T480", project: "alpha" },
  { id: "bbbbbbbb-1", timestamp: day("2026-05-02"), host: "optimus", project: "beta" },
  { id: "cccccccc-1", host: "t480", project: "alpha" },
  { id: "dddddddd-1", timestamp: day("2026-04-09"), host: "t480", project: "alpha" }
];
const card = (o = {}) => ({
  project: "alpha",
  intent: "Work on alpha: move the backups to the second drive",
  outcomes: [
    "The backup drive holds every session now",
    "The backup drive holds every session now"
  ],
  decisions: ["Keep the old copies until the new ones are checked"],
  failures: ["None; every part of the plan worked"],
  capabilities: [],
  ...o
});
const cards = [
  { sid: "aaaaaaaa-1", card: card() },
  { sid: "bbbbbbbb-1", card: card({ project: "unknown" }) },
  { sid: "cccccccc-1", card: card() },
  { sid: "dddddddd-1", card: card() }
];
const build = (o = {}) => buildFacts({ cards, inventory, eras: ERAS, audience: "private", ...o });

check("the lines of a card are unchanged, and each now knows its field", () => {
  assert.deepEqual(
    cardFacts(card()),
    cardLines(card()).map((l) => l.text)
  );
  assert.deepEqual(
    cardLines(card()).map((l) => l.field),
    ["outcomes", "decisions", "intent"]
  );
});

check("a line found in two fields of a card is one fact, from the better field", () => {
  const same = "Keep the old copies until the new ones are checked";
  const lines = cardLines(card({ outcomes: [same], decisions: [same] })).filter(
    (l) => l.text === same
  );
  assert.deepEqual(lines, [{ text: same, field: "outcomes" }]);
});

check("a fact knows its session, date, era, machine, project and that it is only recorded", () => {
  const f = build().find((x) => x.sid === "aaaaaaaa-1" && x.kind === "decision");
  assert.equal(f.date, "2026-04-10");
  assert.equal(f.era, "ERA-3");
  assert.equal(f.machine, "t480");
  assert.equal(f.project, "alpha");
  assert.equal(f.audience, "private");
  assert.equal(f.status, "recorded");
  assert.equal(f.unplaced, undefined);
});

check("ids are fixed: same line and session same id, another session another id", () => {
  assert.equal(factId("s1", "x"), factId("s1", "x"));
  assert.notEqual(factId("s1", "x"), factId("s2", "x"));
  assert.deepEqual(
    build().map((f) => f.id),
    build({ cards: [...cards].reverse() }).map((f) => f.id)
  );
});

check("a quarantined session gives no fact", () => {
  const facts = build({ quarantined: new Set(["aaaaaaaa-1"]) });
  assert.ok(facts.length && !facts.some((f) => f.sid === "aaaaaaaa-1"));
});

check("nothing floats: on the spine once, or on the list with the reason", () => {
  const facts = build();
  const spine = buildSpine(facts);
  const r = checkLayers(facts, spine);
  assert.equal(r.on_spine + r.undated, facts.length);
  assert.equal(r.undated, 3);
  const why = (sid) => facts.find((f) => f.sid === sid).unplaced;
  assert.deepEqual(why("cccccccc-1"), ["no date"]);
  assert.deepEqual(why("bbbbbbbb-1"), ["no project"]);
  assert.equal(facts.find((f) => f.sid === "bbbbbbbb-1").project, null, '"unknown" is no project');
  assert.deepEqual(
    spine.map((e) => e.era),
    ["ERA-3", "between"]
  );
  assert.deepEqual(
    spine[0].days.map((d) => d.date),
    ["2026-04-09", "2026-04-10"]
  );
});

check("a lost or doubled fact is refused, not reported as fine", () => {
  const facts = build();
  const spine = buildSpine(facts);
  const first = spine[0].days[0].sessions[0].facts;
  const lost = first.pop();
  assert.throws(() => checkLayers(facts, spine), /on the spine/);
  first.push(lost, lost);
  assert.throws(() => checkLayers(facts, spine), /twice/);
  first.pop();
  assert.throws(() => checkLayers([...facts, facts[0]], spine), /not unique/);
});

check("an audience must be named", () => {
  assert.throws(() => build({ audience: undefined }), /audience/);
});

// Two matters told in several sessions, in a crowd of lines that only share everyday words.
let n = 0;
const fact = (sid, text, kind = "outcome", date = "2026-06-01") => ({
  id: `f${++n}`,
  sid,
  kind,
  n,
  text,
  ts: day(date),
  date,
  project: "alpha",
  machine: "t480"
});
const filler = Array.from({ length: 400 }, (_, i) =>
  fact(`x${i}`, `implement the existing feature and update plan number${i} thing${i} part${i}`)
);
const junction = [
  fact(
    "s1",
    "Create a junction from the worktree to node_modules because copying packages over OneDrive is slow",
    "decision",
    "2026-06-02"
  ),
  fact(
    "s1",
    "The junction to node_modules was ready at once and saved four minutes",
    "outcome",
    "2026-06-02"
  ),
  fact(
    "s2",
    "Removing the worktree followed the junction and emptied the shared node_modules folder",
    "failure",
    "2026-07-02"
  ),
  fact(
    "s3",
    "Delete the junction first, so cleaning a worktree leaves node_modules alone",
    "decision",
    "2026-07-09"
  ),
  fact(
    "s4",
    "The independent gate booted a server from its worktree through a junction to node_modules",
    "outcome",
    "2026-08-02"
  )
];
const all = [...filler, ...junction];
const tissue = (facts, o = {}) => buildTissue(facts, { weights: wordWeights(facts), ...o });

check("a thread joins the same matter across sessions, in time order, and nothing else", () => {
  const t = tissue(all);
  const threads = t.groups.filter((g) => g.type === "thread");
  assert.equal(threads.length, 1);
  assert.deepEqual(
    threads[0].facts,
    junction.map((f) => f.id)
  );
  assert.deepEqual([threads[0].from, threads[0].to], ["2026-06-02", "2026-08-02"]);
  assert.equal(threads[0].sessions.length, 4);
  assert.equal(t.used + t.alone.length, t.pool, "facts that fit nowhere are listed");
});

check("everyday words tie nothing together", () => {
  const w = wordWeights(all);
  for (const x of ["implement", "exist", "updat", "feature", "plan"]) assert.ok(!w.has(x), x);
  assert.ok(w.get("node_modul") || w.get("node_modules"));
  assert.equal(tissue(filler).groups.length, 0);
});

check("the opening words of an intent are not evidence of a shared matter", () => {
  const facts = Array.from({ length: 8 }, (_, i) =>
    fact(`w${i}`, `Work on Benny Studio: wrote chapter${i} of book${i}`, "intent")
  );
  assert.equal(tissue([...filler, ...facts]).groups.length, 0);
});

check("one session with a whole story is a group of its own; each fact is in one group", () => {
  const story = [
    fact("s9", "Make the nightly printer survive a restart", "intent"),
    fact("s9", "Printer queue emptied after the restart", "failure"),
    fact("s9", "Store the queue on disk instead", "decision"),
    fact("s9", "Queue is read back when it starts", "outcome"),
    fact("s9", "Three restarts lost no page", "outcome")
  ];
  const t = tissue([...all, ...story]);
  const s = t.groups.filter((g) => g.type === "session");
  assert.equal(s.length, 1);
  assert.equal(s[0].facts.length, 5);
  const ids = t.groups.flatMap((g) => g.facts);
  assert.equal(new Set(ids).size, ids.length);
});

check("the same decision in other words does not fill a group", () => {
  const again = [1, 2, 3].map((i) =>
    fact(
      `r${i}`,
      `Create a junction from the worktree to node_modules because copying packages is slow again${i}`,
      "decision",
      `2026-06-1${i}`
    )
  );
  const t = tissue([...all, ...again]).groups.find((g) => g.type === "thread");
  const repeats = t.facts.filter((id) => again.some((f) => f.id === id) || id === junction[0].id);
  assert.equal(repeats.length, 1);
});

check("words of the work itself tie nothing, also when a card calls them a concept", () => {
  const vague = Array.from({ length: 8 }, (_, i) =>
    fact(
      `v${i}`,
      `verification attempt${"abcdefgh"[i]} pending for matter${i}a of item${i}b and spawn`
    )
  );
  const facts = [...filler, ...vague];
  const concepts = ["verification pending", "spawn"];
  const run = (o) => buildTissue(facts, { weights: wordWeights(facts, concepts), concepts, ...o });
  assert.equal(run({ plain: 9 }).groups.length, 0);
});

check("plans and abilities are not events: they are never in a group", () => {
  const plans = junction.map((f) => ({ ...f, id: `${f.id}p`, kind: "next" }));
  assert.equal(tissue([...filler, ...plans]).groups.length, 0);
});

check("same input, same groups, in any order", () => {
  const a = tissue(all).groups;
  assert.deepEqual(
    tissue([...all].reverse()).groups.map((g) => g.id),
    a.map((g) => g.id)
  );
});

check("the command refuses to call private cards public, and writes nothing then", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t091-"));
  const lv = (ws) => path.join(home, "workspaces", ws, "longview");
  const ontology = path.join(home, "hc", "manifests");
  fs.mkdirSync(ontology, { recursive: true });
  fs.writeFileSync(
    path.join(ontology, "estate-ontology.json"),
    JSON.stringify({ heritage_eras: ERAS })
  );
  for (const ws of ["lv_private_x", "lv_public"]) {
    fs.mkdirSync(path.join(lv(ws), "cards"), { recursive: true });
    fs.writeFileSync(path.join(lv(ws), "inventory.json"), JSON.stringify(inventory));
    for (const c of cards)
      fs.writeFileSync(path.join(lv(ws), "cards", `${c.sid}.json`), JSON.stringify(c.card));
  }
  const run = (ws, audience, ...more) =>
    spawnSync(
      process.execPath,
      [path.join(REPO, "scripts/longview/layers.mjs"), "build", "--audience", audience, ...more],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          BENNY_HOME: home,
          LONGVIEW_WORKSPACE: ws,
          HOME_CODE_DIR: path.join(home, "hc")
        }
      }
    );
  for (const [ws, audience] of [
    ["lv_private_x", "public"],
    ["lv_public", "private"],
    ["lv_public", "both"]
  ]) {
    assert.equal(run(ws, audience).status, 2, `${ws} as ${audience}`);
    assert.ok(!fs.existsSync(path.join(lv(ws), "layers")));
  }
  assert.equal(run("lv_public", "public", "--dry-run").status, 0);
  assert.ok(!fs.existsSync(path.join(lv("lv_public"), "layers")), "a dry run writes nothing");
  const ok = run("lv_public", "public", "--tissue", "ERA-3");
  assert.equal(ok.status, 0, ok.stderr);
  const made = fs.readdirSync(path.join(lv("lv_public"), "layers")).sort();
  assert.deepEqual(made, [
    "facts.jsonl",
    "layers.json",
    "not-placed.json",
    "spine.json",
    "tissue-ERA-3.json"
  ]);
  const facts = fs.readFileSync(path.join(lv("lv_public"), "layers", "facts.jsonl"), "utf8");
  assert.equal(facts.trim().split("\n").length, JSON.parse(ok.stdout).facts);
  assert.ok(!ok.stdout.includes("backup"), "the output is counts only");
  fs.rmSync(home, { recursive: true });
});

console.log(`PASS longview_layers (${pass})`);
