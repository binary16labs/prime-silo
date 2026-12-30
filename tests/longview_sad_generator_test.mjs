// EP-Y Y5: the edition ROLE picks the SAD generator. T-068 (2026-12-27): the owner promoted the C4
// challenger, so the champion runs togaf_epic_v8_1 on a FRESH V7 base, and there is no challenger until
// C6 registers one (a challenger run is refused).
//   node tests/longview_sad_generator_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CHALLENGER_METHODS,
  RETIRED_METHODS,
  SAD_GENERATORS,
  sadForLookup,
  sadGenerator,
  moveStaleSeed,
  staleSeedState,
  writeEdition,
  foldEditionManifest
} from "../scripts/longview/lib/edition.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

check("T-068: champion runs v8.1 with a fresh V7 base step (no V7 PDF) and a fresh V8 seed", () => {
  const g = sadGenerator("champion");
  assert.equal(g.flow, "togaf_epic_v8_1");
  assert.equal(g.script, "togaf_epic_v8.py");
  assert.equal(g.base, "TOGAF_EPIC_V8_SAD_binary16");
  assert.deepEqual(g.args, ["--seed-from-v7", "--resume", "--repair-below-gate"]);
  assert.deepEqual(g.chain, {
    pre: { script: "togaf_epic_v7.py", args: ["--no-pdf"], state: "togaf_epic_v7_state.json" },
    freshSeed: "togaf_epic_v8_state.json"
  });
  assert.equal(g.champion, undefined, "the registry's champion block is not leaked as a field");
});

check("T-070: C6 registers a book challenger only — a challenger SAD run is refused", () => {
  assert.deepEqual(Object.keys(CHALLENGER_METHODS), ["book"]);
  assert.throws(() => sadGenerator("challenger"), /no challenger method for sad/);
  // retired + earlier generators stay registered exactly as they ran (lineage + one-line rollback)
  assert.deepEqual(SAD_GENERATORS.togaf_epic_v7.args, []);
  assert.deepEqual(SAD_GENERATORS.togaf_epic_v8.args, ["--seed-from-v7", "--resume"]);
  assert.equal(RETIRED_METHODS.sad[0].id, "togaf_epic_v7");
  assert.equal(RETIRED_METHODS.sad[0].by, "C4 promotion");
});

check(
  "T-070: a book-only challenger can look up the SAD files, and still cannot make a SAD",
  () => {
    assert.equal(sadForLookup("challenger").base, sadGenerator("champion").base);
    assert.equal(sadForLookup("champion").flow, sadGenerator("champion").flow);
    assert.throws(() => sadForLookup("auditor"), /champion\|challenger/);
    assert.throws(() => sadGenerator("challenger"), /no challenger method for sad/);
    // the C6 stop of 2026-12-30: the pipeline asked for the generator just to name a file
    const pipeline = fs.readFileSync(
      new URL("../scripts/longview/pipeline.mjs", import.meta.url),
      "utf8"
    );
    assert.ok(!/sadGenerator\(/.test(pipeline));
  }
);

check("NEGATIVE: unknown role refused; the champion method has a generator", () => {
  assert.throws(() => sadGenerator("auditor"), /champion\|challenger/);
  assert.ok(SAD_GENERATORS[sadGenerator("champion").flow]);
});

check("default role comes from LONGVIEW_EDITION_ROLE", () => {
  const prev = process.env.LONGVIEW_EDITION_ROLE;
  try {
    process.env.LONGVIEW_EDITION_ROLE = "challenger";
    assert.throws(() => sadGenerator(), /no challenger method/);
    delete process.env.LONGVIEW_EDITION_ROLE;
    assert.equal(sadGenerator().flow, "togaf_epic_v8_1");
  } finally {
    if (prev === undefined) delete process.env.LONGVIEW_EDITION_ROLE;
    else process.env.LONGVIEW_EDITION_ROLE = prev;
  }
});

check("T-068: the V8 state is moved aside only when it is OLDER than the fresh V7 state", () => {
  assert.equal(staleSeedState(100, 200), true, "C4's old V8 state, V7 just rebuilt → move");
  assert.equal(staleSeedState(300, 200), false, "seeded from this V7 (a resumed run) → keep");
  assert.equal(staleSeedState(200, 200), false);
  assert.equal(staleSeedState(NaN, 200), false, "no V8 state → nothing to move");
  assert.equal(staleSeedState(100, NaN), false, "no fresh V7 state → keep what there is");
});

check(
  "T-068: moveStaleSeed moves an old V8 state into the history (never deletes); keeps a fresh one",
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t068-"));
    try {
      const chain = sadGenerator("champion").chain;
      const v7 = path.join(tmp, chain.pre.state);
      const v8 = path.join(tmp, chain.freshSeed);
      fs.writeFileSync(v8, '{"sections":{"old":1}}');
      fs.writeFileSync(v7, '{"sections":{"new":1}}');
      fs.utimesSync(v8, new Date("2026-12-25T00:00:00Z"), new Date("2026-12-25T00:00:00Z"));
      fs.utimesSync(v7, new Date("2026-12-27T00:00:00Z"), new Date("2026-12-27T00:00:00Z"));
      const r = moveStaleSeed(tmp, chain, new Date("2026-12-27T05:00:00Z"));
      assert.equal(r.moved, true);
      assert.equal(fs.existsSync(v8), false, "V8 seeds from the fresh V7 next");
      assert.equal(fs.readFileSync(path.join(tmp, r.to), "utf8"), '{"sections":{"old":1}}');
      assert.match(
        r.to,
        /^togaf_epic_evidence[\\/]history[\\/]2026-12-27T05-00-00-000Z-togaf_epic_v8_state\.json$/
      );
      // a resumed run: V8 seeded after this V7 → kept
      fs.writeFileSync(v8, '{"sections":{"seeded":1}}');
      assert.deepEqual(moveStaleSeed(tmp, chain), { moved: false });
      assert.equal(fs.readFileSync(v8, "utf8"), '{"sections":{"seeded":1}}');
      // never overwrites an earlier copy
      fs.utimesSync(v8, new Date("2026-12-25T00:00:00Z"), new Date("2026-12-25T00:00:00Z"));
      assert.throws(
        () => moveStaleSeed(tmp, chain, new Date("2026-12-27T05:00:00Z")),
        /refusing to overwrite/
      );
      assert.ok(fs.existsSync(v8));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);

check("writeEdition(champion) copies the V8.1 SAD only (the V7 base is not a deliverable)", () => {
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
    const { editionDir } = writeEdition({ ...base, dataOut, opusDir: "iterations/champ" });
    const files = fs.readdirSync(editionDir).sort();
    assert.deepEqual(
      files.filter((f) => /SAD/.test(f)),
      ["TOGAF_EPIC_V8_SAD_binary16.md", "TOGAF_EPIC_V8_SAD_binary16.pdf"]
    );
    assert.throws(
      () => writeEdition({ ...base, dataOut, opusDir: "iterations/chal", role: "challenger" }),
      /no challenger method/
    );
    const latest = JSON.parse(fs.readFileSync(path.join(dataOut, "LATEST.json"), "utf8"));
    assert.equal(latest.sad.edition, "champ");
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
      fs.writeFileSync(path.join(dataOut, `TOGAF_EPIC_V8_SAD_binary16.${ext}`), `v8.${ext}`);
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
    assert.ok(m.files.some((f) => f.name === "TOGAF_EPIC_V8_SAD_binary16.pdf"));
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
