#!/usr/bin/env node
// T-097: one name for each skill, concept, system and tool, and the relations between them, as files.
// No model, no graphics card, no graph load. Prints counts only. Writes <workspace>/longview/layers/:
//   names.json              the names, with every other wording that joined them
//   relations-<ERA>.jsonl   { from, rel, to, strength, proof, date }
//   LONGVIEW_WORKSPACE=longview_v5 node scripts/longview/names.mjs build --audience private --era ERA-4
//        [--repo <folder with the commits>] [--dry-run]
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { config, stateDir } from "./lib/config.mjs";
import {
  buildRelations,
  compileSkills,
  compileThings,
  sharedTerms,
  skillLine,
  skillLines,
  skillsOf
} from "./lib/names.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d = null) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const fail = (why) => {
  console.error(`[names] ${why}`);
  process.exit(2);
};
const read = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : d);
if (args[0] !== "build") fail("usage: names.mjs build --audience private|public --era ERA-4");
const audience = opt("--audience");
if (!["private", "public"].includes(audience)) fail("--audience private or public is required");
if (/public/i.test(config.WORKSPACE) !== (audience === "public"))
  fail(`workspace '${config.WORKSPACE}' does not hold ${audience} cards`);
const era = opt("--era");
if (!/^ERA-\d$/.test(era || "")) fail("--era ERA-1 to ERA-5 is required");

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
const skills = compileSkills(skillList);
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

const mine = cards.filter((c) => c.era === era);
const relations = buildRelations({
  cards: mine,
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
  skills: skillList.skills.map(({ id, name, in: group }) => ({
    name,
    group,
    ...skillLine(id, lines.get(id))
  })),
  concepts: concepts.terms,
  systems: thingList.systems.map(({ id, name }) => ({ id, name })),
  tools: thingList.tools.map(({ id, name }) => ({ id, name }))
};
const all = cards.flatMap((c) => skillLines(c.card));
const count = (k) => relations.reduce((m, x) => ((m[x[k]] = (m[x[k]] || 0) + 1), m), {});
console.log(
  JSON.stringify(
    {
      workspace: config.WORKSPACE,
      era,
      sessions: mine.length,
      skills: names.skills.filter((s) => s.sessions).length,
      skill_lines: all.length,
      skill_lines_named: all.filter((l) => skillsOf(l, skills).length).length,
      concepts: names.concepts.length,
      relations: relations.length,
      by_kind: count("rel"),
      by_strength: count("strength"),
      failures: facts.filter((f) => f.era === era && f.kind === "failure").length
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
  put(`relations-${era}.jsonl`, relations.map((x) => JSON.stringify(x)).join("\n") + "\n");
}
