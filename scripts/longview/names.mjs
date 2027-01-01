#!/usr/bin/env node
// T-097: one name for each skill, concept, system and tool, and the relations between them, as files.
// No model, no graphics card, no graph load. Prints counts only. Writes <workspace>/longview/layers/:
//   names.json              the names, with every other wording that joined them
//   relations-<ERA>.jsonl   { from, rel, to, strength, proof, date }
//   LONGVIEW_WORKSPACE=longview_v5 node scripts/longview/names.mjs build --audience private --era ERA-4
//        [--repo <folder with the commits>] [--dry-run]       (--era takes several: ERA-1,ERA-2)
//   skill-suggestions.json  skills the list does not hold yet, and skills gone quiet or too wide (T-098)
// The owner's answers are one file for the private and the public set, outside both workspaces
// (<workspaces>/../skill-decisions.json), and are written only by:
//   names.mjs decide --key "two words" --answer no | SK-<id of a skill> | "new name" [--in CRAFT-C]
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { config, stateDir, workspaceDir } from "./lib/config.mjs";
import {
  buildRelations,
  compileSkills,
  compileThings,
  sharedTerms,
  skillLine,
  reviewSkills,
  skillLines,
  skillsOf,
  suggestSkills
} from "./lib/names.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d = null) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const fail = (why) => {
  console.error(`[names] ${why}`);
  process.exit(2);
};
const read = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : d);
const decisionFile =
  process.env.LONGVIEW_SKILL_DECISIONS ||
  path.resolve(workspaceDir(), "../../skill-decisions.json");
const decisions = read(decisionFile, []);
if (args[0] === "decide") {
  const key = opt("--key");
  const answer = opt("--answer");
  if (!/^[a-z][a-z0-9-]+ [a-z][a-z0-9-]+$/.test(key || "") || !answer)
    fail('usage: names.mjs decide --key "two words" --answer no|SK-<id>|"new name" [--in CRAFT-C]');
  const { groups, skills: known } = JSON.parse(
    fs.readFileSync(path.join(HERE, "names", "skills.json"), "utf8")
  );
  const ids = new Set([...known.map((s) => s.id), ...decisions.map((d) => d.to).filter(Boolean)]);
  const d = { key, at: new Date().toISOString(), answer: "no" };
  if (/^SK-/.test(answer)) {
    if (!ids.has(answer)) fail(`no skill ${answer}`);
    Object.assign(d, { answer: "join", to: answer });
  } else if (answer !== "no") {
    if (!groups[opt("--in")]) fail(`--in must be one of ${Object.keys(groups).join(", ")}`);
    Object.assign(d, {
      answer: "new",
      to: `SK-${key.replace(" ", "-")}`,
      name: answer,
      in: opt("--in")
    });
  }
  const kept = [...decisions.filter((x) => x.key !== key), d];
  fs.writeFileSync(`${decisionFile}.tmp`, JSON.stringify(kept, null, 1) + "\n");
  fs.renameSync(`${decisionFile}.tmp`, decisionFile);
  console.log(JSON.stringify({ saved: d.answer, decisions: kept.length }));
  process.exit(0);
}
if (args[0] !== "build") fail("usage: names.mjs build --audience private|public --era ERA-4");
const audience = opt("--audience");
if (!["private", "public"].includes(audience)) fail("--audience private or public is required");
if (/public/i.test(config.WORKSPACE) !== (audience === "public"))
  fail(`workspace '${config.WORKSPACE}' does not hold ${audience} cards`);
const chosen = (opt("--era") || "").split(",");
if (!chosen.every((e) => /^ERA-\d$/.test(e))) fail("--era ERA-1 to ERA-5 is required");

const layers = (f) => stateDir("layers", f);
if (!fs.existsSync(layers("facts.jsonl"))) fail("no facts: run layers.mjs build first");
const facts = fs
  .readFileSync(layers("facts.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));
if (facts.some((f) => f.audience !== audience)) fail(`the facts are not all ${audience}`);
const at = new Map(facts.map((f) => [f.sid, f]));

const sha = crypto.createHash("sha256");
const load = (f) => {
  const raw = fs.readFileSync(path.join(HERE, "names", f), "utf8");
  sha.update(raw);
  return JSON.parse(raw);
};
const skillList = load("skills.json");
sha.update(JSON.stringify(decisions.map(({ at: _, ...d }) => d)));
const skills = compileSkills(skillList, decisions);
const thingList = load("things.json");
const things = compileThings(thingList);

// a card whose facts are not in the layers (quarantined) gives no names either
const cards = fs
  .readdirSync(stateDir("cards"))
  .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json") && at.has(f.slice(0, -5)))
  .sort()
  .map((f) => {
    const raw = fs.readFileSync(stateDir("cards", f), "utf8");
    sha.update(f).update(raw);
    const { date, era: e } = at.get(f.slice(0, -5));
    return { sid: f.slice(0, -5), card: JSON.parse(raw), date, era: e };
  });
const concepts = sharedTerms(
  cards.map((c) => ({ sid: c.sid, terms: c.card.concepts || [] })),
  { prefix: "CO", ...thingList.concepts }
);

// the days on which a commit touched a file of that name; names that occur in many folders say nothing
const repo = opt("--repo", path.resolve(HERE, "../.."));
const commits = new Map();
const where = new Map();
let day = "";
for (const l of execFileSync(
  "git",
  ["-C", repo, "log", "origin/main", "--name-only", "--date=short", "--pretty=format:@%ad"],
  { encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true }
).split("\n"))
  if (l[0] === "@") day = l.slice(1);
  else if (l) {
    const b = l.split("/").pop();
    (where.get(b) || where.set(b, new Set()).get(b)).add(l);
    (commits.get(b) || commits.set(b, []).get(b)).push(day);
  }
for (const [b, p] of where) if (p.size > 3) commits.delete(b);

const media = read(stateDir("media", "record.json"), {});
const moments = (media.moments || []).filter((m) => audience === "private" || m.public_eligible);
const videoDir = path.join(process.env.YT_WATCH_HOME || "F:/knowledge/yt-watch", "concepts");
const withConcepts = moments
  .filter((m) => m.sid && m.video_id)
  .map((m) => ({
    ...m,
    concepts: (read(path.join(videoDir, `${m.video_id}.json`), {}).concepts || []).map((c) =>
      typeof c === "string" ? c : c.name || c.concept || ""
    )
  }));

const relations = {};
for (const era of chosen)
  relations[era] = buildRelations({
    cards: cards.filter((c) => c.era === era),
    facts: facts.filter((f) => f.era === era),
    skills,
    concepts,
    things,
    moments: withConcepts,
    commits,
    ours: (f) => /prime.?silo|space.?agent/i.test(f.project || "")
  });
const lines = new Map(skills.map((s) => [s.id, []]));
for (const c of cards.filter((x) => x.date))
  for (const k of new Set(skillLines(c.card).flatMap((l) => skillsOf(l, skills))))
    lines.get(k).push(c);
const names = {
  schema: "longview.names/1",
  audience,
  input_sha256: sha.digest("hex"),
  groups: skillList.groups,
  // a skill the owner added later shows only where it was practised: public never lists a private one
  skills: skills
    .filter((s) => !s.added || lines.get(s.id).length)
    .map(({ id, name, in: group }) => ({ name, group, ...skillLine(id, lines.get(id)) })),
  concepts: concepts.terms,
  systems: thingList.systems.map(({ id, name }) => ({ id, name })),
  tools: thingList.tools.map(({ id, name }) => ({ id, name }))
};
const all = cards.flatMap((c) => skillLines(c.card));
const found = suggestSkills(
  cards.map((c) => ({ sid: c.sid, lines: skillLines(c.card) })),
  skills,
  decisions
);
// the public cards are copies of private ones, so only the private set asks
if (audience === "public") found.suggestions = [];
const review = reviewSkills(names.skills, {
  sessions: cards.filter((c) => skillLines(c.card).length).length,
  today: cards
    .map((c) => c.date)
    .filter(Boolean)
    .sort()
    .at(-1)
});
const count = (list, k) => list.reduce((m, x) => ((m[x[k]] = (m[x[k]] || 0) + 1), m), {});
console.log(
  JSON.stringify(
    {
      workspace: config.WORKSPACE,
      cards: cards.length,
      skills: names.skills.filter((s) => s.sessions).length,
      skill_lines: all.length,
      skill_lines_named: all.length - found.unnamed,
      concepts: names.concepts.length,
      suggestions: found.suggestions.length,
      quiet: review.quiet.length,
      wide: review.wide.length,
      relations: Object.values(relations).reduce((a, x) => a + x.length, 0),
      eras: Object.fromEntries(
        Object.entries(relations).map(([e, x]) => [
          e,
          { relations: x.length, by_kind: count(x, "rel"), by_strength: count(x, "strength") }
        ])
      )
    },
    null,
    1
  )
);
if (!args.includes("--dry-run")) {
  const put = (f, text) => {
    fs.writeFileSync(`${layers(f)}.tmp`, text);
    fs.renameSync(`${layers(f)}.tmp`, layers(f));
  };
  put("names.json", JSON.stringify(names, null, 1) + "\n");
  put("skill-suggestions.json", JSON.stringify({ ...found, ...review }, null, 1) + "\n");
  for (const [era, x] of Object.entries(relations))
    put(`relations-${era}.jsonl`, x.map((y) => JSON.stringify(y) + "\n").join(""));
}
