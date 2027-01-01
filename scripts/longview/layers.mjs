#!/usr/bin/env node
// T-091: facts, spine and tissue of one LONGVIEW workspace, as files. No model, no network, no
// graphics card. Prints counts only. Writes <workspace>/longview/layers/, nothing else.
//   LONGVIEW_WORKSPACE=longview_v5 node scripts/longview/layers.mjs build --audience private
//   LONGVIEW_WORKSPACE=longview_public node scripts/longview/layers.mjs build --audience public
//        [--tissue ERA-3[,ERA-4]]  [--dry-run]
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { config, stateDir } from "./lib/config.mjs";
import { loadEras } from "./lib/eras.mjs";
import { buildFacts, buildSpine, buildTissue, checkLayers, wordWeights } from "./lib/layers.mjs";

const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
const fail = (why) => {
  console.error(`[layers] ${why}`);
  process.exit(2);
};
const read = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : d);

if (args[0] !== "build") fail("usage: layers.mjs build --audience private|public [--tissue ERA-3]");
const audience = opt("--audience");
if (!["private", "public"].includes(audience)) fail("--audience private or public is required");
// The name of the workspace is the only thing that says which cards these are: never mix them up.
if (/public/i.test(config.WORKSPACE) !== (audience === "public"))
  fail(`workspace '${config.WORKSPACE}' does not hold ${audience} cards`);
const { eras, why } = loadEras();
if (!eras.length) fail(`no eras: ${why}`);
const cardsDir = stateDir("cards");
const names = fs.existsSync(cardsDir)
  ? fs.readdirSync(cardsDir).filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"))
  : [];
if (!names.length) fail(`no cards in '${config.WORKSPACE}'`);

const input = crypto.createHash("sha256");
const cards = names.sort().map((f) => {
  const raw = fs.readFileSync(path.join(cardsDir, f), "utf8");
  input.update(f).update(raw);
  return { sid: f.slice(0, -5), card: JSON.parse(raw) };
});
const quarantined = new Set(read(stateDir("quarantine.json"), {}).sids || []);
const facts = buildFacts({
  cards,
  inventory: read(stateDir("inventory.json"), []),
  eras,
  quarantined,
  audience
});
const spine = buildSpine(facts);
const placed = checkLayers(facts, spine);
const count = (list, key) =>
  list.reduce((m, x) => ((m[x[key] ?? "none"] = (m[x[key] ?? "none"] || 0) + 1), m), {});
const unplaced = facts.filter((f) => f.unplaced);
const summary = {
  made_at: new Date().toISOString(),
  workspace: config.WORKSPACE,
  audience,
  input_sha256: input.digest("hex"),
  cards: cards.length,
  quarantined: cards.filter((c) => quarantined.has(c.sid)).length,
  facts: facts.length,
  ...placed,
  between_eras: facts.filter((f) => f.ts && !f.era).length,
  not_placed: unplaced.length,
  by_era: count(facts, "era"),
  by_kind: count(facts, "kind"),
  by_machine: count(facts, "machine"),
  projects: new Set(facts.map((f) => f.project)).size,
  tissue: {}
};
const files = {
  "facts.jsonl": facts.map((f) => JSON.stringify(f)).join("\n") + "\n",
  "spine.json": JSON.stringify(spine, null, 1),
  "not-placed.json": JSON.stringify(
    unplaced.map(({ id, unplaced: u }) => ({ id, why: u })),
    null,
    1
  )
};
const concepts = cards.flatMap(({ card }) => card.concepts || []).map(String);
let weights = null;
for (const era of (opt("--tissue") || "").split(",").filter(Boolean)) {
  if (!eras.some((e) => e.era_id === era)) fail(`unknown era ${era}`);
  weights ||= wordWeights(facts, concepts);
  const t = buildTissue(
    facts.filter((f) => f.era === era),
    { weights, concepts }
  );
  files[`tissue-${era}.json`] = JSON.stringify(t, null, 1);
  const hold = t.groups.map((g) => g.hold).sort((a, b) => a - b);
  summary.tissue[era] = {
    groups: t.groups.length,
    threads: t.groups.filter((g) => g.type === "thread").length,
    facts: t.pool,
    in_a_group: t.used,
    sessions: new Set(t.groups.flatMap((g) => g.sessions)).size,
    hold_middle: hold[Math.floor(hold.length / 2)] ?? null
  };
}
files["layers.json"] = JSON.stringify(summary, null, 2);
if (!args.includes("--dry-run")) {
  const dir = stateDir("layers");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, `${name}.tmp`), text);
    fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name));
  }
}
console.log(JSON.stringify(summary, null, 2));
