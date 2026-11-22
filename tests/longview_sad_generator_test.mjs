// EP-Y Y5: the edition ROLE picks the SAD generator. Champion → togaf_epic_v7 (unchanged);
// challenger → togaf_epic_v8, which writes its own files and can never overwrite the champion's.
//   node tests/longview_sad_generator_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SAD_GENERATORS, sadGenerator, writeEdition } from "../scripts/longview/lib/edition.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

check("champion runs v7 exactly as before", () => {
  const g = sadGenerator("champion");
  assert.equal(g.flow, "togaf_epic_v7");
  assert.equal(g.script, "togaf_epic_v7.py");
  assert.equal(g.base, "TOGAF_EPIC_V7_SAD_binary16");
  assert.deepEqual(g.args, []);
});

check("challenger runs v8, seeded from the champion's state, into its own files", () => {
  const g = sadGenerator("challenger");
  assert.equal(g.flow, "togaf_epic_v8");
  assert.equal(g.base, "TOGAF_EPIC_V8_SAD_binary16");
  assert.deepEqual(g.args, ["--seed-from-v7", "--resume"]);
  assert.notEqual(g.base, sadGenerator("champion").base);
});

check("NEGATIVE: unknown role refused; every registered method has a generator", () => {
  assert.throws(() => sadGenerator("auditor"), /champion\|challenger/);
  for (const role of ["champion", "challenger"]) assert.ok(SAD_GENERATORS[sadGenerator(role).flow]);
});

check("default role comes from LONGVIEW_EDITION_ROLE", () => {
  const prev = process.env.LONGVIEW_EDITION_ROLE;
  try {
    process.env.LONGVIEW_EDITION_ROLE = "challenger";
    assert.equal(sadGenerator().flow, "togaf_epic_v8");
    delete process.env.LONGVIEW_EDITION_ROLE;
    assert.equal(sadGenerator().flow, "togaf_epic_v7");
  } finally {
    if (prev === undefined) delete process.env.LONGVIEW_EDITION_ROLE;
    else process.env.LONGVIEW_EDITION_ROLE = prev;
  }
});

check("writeEdition(challenger) copies the V8 files only; LATEST keeps the champion", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "y5-"));
  try {
    const dataOut = path.join(tmp, "data_out");
    fs.mkdirSync(dataOut, { recursive: true });
    for (const v of ["V7", "V8"]) for (const ext of ["md", "pdf"]) fs.writeFileSync(path.join(dataOut, `TOGAF_EPIC_${v}_SAD_binary16.${ext}`), `${v}.${ext}`);
    const base = { produced: ["sad"], inventory: [], cardsDir: path.join(tmp, "cards"), generated: "2026-11-22T00:00:00Z", release: { tag: "t" }, agent: {}, promptVersion: "p" };
    writeEdition({ ...base, dataOut, opusDir: "iterations/champ" });
    const { editionDir } = writeEdition({ ...base, dataOut, opusDir: "iterations/chal", role: "challenger" });
    const files = fs.readdirSync(editionDir).sort();
    assert.deepEqual(files.filter((f) => /SAD/.test(f)), ["TOGAF_EPIC_V8_SAD_binary16.md", "TOGAF_EPIC_V8_SAD_binary16.pdf"]);
    const latest = JSON.parse(fs.readFileSync(path.join(dataOut, "LATEST.json"), "utf8"));
    assert.equal(latest.sad.edition, "champ");
    assert.equal(latest.sad.challengers[0].edition, "chal");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`PASS ${pass} checks`);
