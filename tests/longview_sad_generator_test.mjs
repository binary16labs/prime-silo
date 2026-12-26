// EP-Y Y5: the edition ROLE picks the SAD generator. Champion → togaf_epic_v7 (unchanged);
// challenger → togaf_epic_v8_1 (V8 + section gate repair), which writes its own files and can never overwrite the champion's.
//   node tests/longview_sad_generator_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SAD_GENERATORS,
  sadGenerator,
  writeEdition,
  foldEditionManifest
} from "../scripts/longview/lib/edition.mjs";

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

check(
  "challenger runs v8.1 (T-053: section gate repair), seeded from the champion's state, into its own files",
  () => {
    const g = sadGenerator("challenger");
    assert.equal(g.flow, "togaf_epic_v8_1");
    assert.equal(g.script, "togaf_epic_v8.py");
    assert.equal(g.base, "TOGAF_EPIC_V8_SAD_binary16");
    assert.deepEqual(g.args, ["--seed-from-v7", "--resume", "--repair-below-gate"]);
    assert.notEqual(g.base, sadGenerator("champion").base);
    // the C2 V8 generator stays registered exactly as it ran (lineage of the C2 challenger)
    assert.deepEqual(SAD_GENERATORS.togaf_epic_v8.args, ["--seed-from-v7", "--resume"]);
  }
);

check("NEGATIVE: unknown role refused; every registered method has a generator", () => {
  assert.throws(() => sadGenerator("auditor"), /champion\|challenger/);
  for (const role of ["champion", "challenger"]) assert.ok(SAD_GENERATORS[sadGenerator(role).flow]);
});

check("default role comes from LONGVIEW_EDITION_ROLE", () => {
  const prev = process.env.LONGVIEW_EDITION_ROLE;
  try {
    process.env.LONGVIEW_EDITION_ROLE = "challenger";
    assert.equal(sadGenerator().flow, "togaf_epic_v8_1");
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
    for (const v of ["V7", "V8"])
      for (const ext of ["md", "pdf"])
        fs.writeFileSync(path.join(dataOut, `TOGAF_EPIC_${v}_SAD_binary16.${ext}`), `${v}.${ext}`);
    const base = {
      produced: ["sad"],
      inventory: [],
      cardsDir: path.join(tmp, "cards"),
      generated: "2026-11-22T00:00:00Z",
      release: { tag: "t" },
      agent: {},
      promptVersion: "p"
    };
    writeEdition({ ...base, dataOut, opusDir: "iterations/champ" });
    const { editionDir } = writeEdition({
      ...base,
      dataOut,
      opusDir: "iterations/chal",
      role: "challenger"
    });
    const files = fs.readdirSync(editionDir).sort();
    assert.deepEqual(
      files.filter((f) => /SAD/.test(f)),
      ["TOGAF_EPIC_V8_SAD_binary16.md", "TOGAF_EPIC_V8_SAD_binary16.pdf"]
    );
    const latest = JSON.parse(fs.readFileSync(path.join(dataOut, "LATEST.json"), "utf8"));
    assert.equal(latest.sad.edition, "champ");
    assert.equal(latest.sad.challengers[0].edition, "chal");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// T-032: the C1 replay. The SAD passed in one run (stopped before its end) and the book in a
// later run; the edition must hold both, each with the code that made it.
check("T-032: two runs fold into ONE edition — methods + per-deliverable lineage kept", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t032-"));
  try {
    const dataOut = path.join(tmp, "data_out");
    fs.mkdirSync(dataOut, { recursive: true });
    for (const ext of ["md", "pdf"])
      fs.writeFileSync(path.join(dataOut, `TOGAF_EPIC_V7_SAD_binary16.${ext}`), `v7.${ext}`);
    const base = {
      inventory: [],
      cardsDir: path.join(tmp, "cards"),
      agent: { model: "m" },
      promptVersion: "p",
      dataOut,
      opusDir: "iterations/c1"
    };
    writeEdition({
      ...base,
      produced: ["sad"],
      generated: "2026-11-23T14:00:00Z",
      release: { tag: "t", head: "aaa" }
    });
    const { editionDir } = writeEdition({
      ...base,
      produced: ["book"],
      generated: "2026-11-23T18:24:00Z",
      release: { tag: "t", head: "bbb" }
    });
    const m = JSON.parse(fs.readFileSync(path.join(editionDir, "MANIFEST.json"), "utf8"));
    assert.deepEqual(
      Object.keys(m.methods).sort(),
      ["book", "sad"],
      "the book run must not erase the SAD"
    );
    assert.equal(m.deliverables.sad.code.head, "aaa");
    assert.equal(m.deliverables.book.code.head, "bbb");
    assert.ok(m.files.some((f) => f.name === "TOGAF_EPIC_V7_SAD_binary16.pdf"));
    const latest = JSON.parse(fs.readFileSync(path.join(dataOut, "LATEST.json"), "utf8"));
    assert.equal(latest.sad.edition, "c1");
    assert.equal(latest.book.edition, "c1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check("T-032 NEGATIVE: a challenger deliverable never folds into a champion edition", () => {
  assert.throws(
    () =>
      foldEditionManifest(
        { edition: "e", role: "champion", methods: {} },
        { edition: "e", role: "challenger", methods: {} },
        ["sad"]
      ),
    /champion edition/
  );
  const m = foldEditionManifest(
    { edition: "old", role: "champion", methods: { sad: 1 } },
    { edition: "new", role: "champion", methods: { book: 2 } },
    ["book"]
  );
  assert.deepEqual(m.methods, { book: 2 }, "a different edition never inherits another's methods");
});

console.log(`PASS ${pass} checks`);
