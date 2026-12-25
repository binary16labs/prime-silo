// EP-Y Y2: scorecard + frozen, owner-signed rubric. Temp files only.
//   node tests/longview_scorecard_test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  judgeStable,
  recommend,
  rubricStatus,
  sameInputs,
  scoreMetrics
} from "../scripts/longview/lib/scorecard.mjs";
import { buildCycle } from "../scripts/longview/lib/cycle.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUBRIC = path.join(HERE, "..", "delivery", "rubrics", "longview-rubric-v1.json");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "y2-"));
let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const ERAS = [
  { era_id: "ERA-1", title: "Genesis & LivingAssemblage", date_span: "2025-12-06..2025-12-21" },
  { era_id: "ERA-4", title: "The Prime-Silo Explosion", date_span: "2026-05-06..2026-10-31" }
];
const INV = [
  { id: "aaaaaaaa1", host: "t480", timestamp: Date.parse("2026-06-01") },
  { id: "bbbbbbbb2", host: "optimus", timestamp: Date.parse("2026-07-01") },
  { id: "qqqqqqqq9", host: "t480", timestamp: Date.parse("2026-07-02") }
];
const goodBook = {
  text: "# Part 1: Era 1: Genesis & LivingAssemblage\n# Part 2: Era 4: The Prime-Silo Explosion\nt480 t480 t480 optimus optimus optimus dual brain Antigravity antigravity home_code home_code home repository",
  metas: [{ cited_sids: ["aaaaaaaa", "bbbbbbbb"] }, { cited_sids: ["aaaaaaaa"] }],
  coverageText: "- sections: 2 pass gate, 0 gate-fail"
};
const ctx = (over = {}) => ({
  eras: ERAS,
  inventory: INV,
  quarantined: new Set(["qqqqqqqq9"]),
  book: goodBook,
  sad: null,
  carded: 4,
  ...over
});
const byId = (ms) => Object.fromEntries(ms.map((m) => [m.id, m]));

try {
  check("the shipped rubric parses, has the T-021 metrics, and HARD = B6, S1, P1", () => {
    const r = JSON.parse(fs.readFileSync(RUBRIC, "utf8"));
    assert.equal(r.version, 1);
    assert.deepEqual(
      r.metrics
        .filter((m) => m.hard)
        .map((m) => m.id)
        .sort(),
      ["B6", "P1", "S1"]
    );
    for (const id of ["B1", "B2", "B3", "B4", "B5", "C1", "C2", "C3"])
      assert.ok(
        r.metrics.find((m) => m.id === id),
        id
      );
  });

  check(
    "signature: none → DRAFT; owner words + matching sha → signed; any edit afterwards → unsigned",
    () => {
      const f = path.join(tmp, "r.json");
      fs.writeFileSync(f, fs.readFileSync(RUBRIC));
      assert.equal(rubricStatus(f).signed, false);
      assert.match(rubricStatus(f).why, /unsigned/);
      const sig = (o) =>
        fs.writeFileSync(f.replace(/\.json$/, ".signature.json"), JSON.stringify(o));
      sig({ signed_by: "claude", signed_quote: "x", rubric_sha256: sha(fs.readFileSync(f)) });
      assert.match(rubricStatus(f).why, /owner's words/);
      sig({
        signed_by: "owner",
        signed_quote: "Signed approved",
        rubric_sha256: sha(fs.readFileSync(f))
      });
      assert.equal(rubricStatus(f).signed, true);
      fs.appendFileSync(f, " ");
      assert.equal(rubricStatus(f).signed, false);
      assert.match(rubricStatus(f).why, /changed after signing/);
    }
  );

  check("a good edition scores the book metrics as pass; P1 catches nothing", () => {
    const m = byId(scoreMetrics(ctx()));
    for (const id of ["B1", "B2", "B3", "B4", "B6", "B7", "B8", "P1"])
      assert.equal(m[id].verdict, "pass", `${id}: ${m[id].detail}`);
    assert.equal(m.B5.verdict, "pass"); // 2 of 4 carded = 0.5
  });

  check(
    "NEGATIVE B6/P1: invented ids fail validity; a quarantined id in text or citations fails privacy",
    () => {
      const m = byId(
        scoreMetrics(
          ctx({
            book: { ...goodBook, metas: [{ cited_sids: ["aaaaaaaa", "deadbeef", "notahex!"] }] }
          })
        )
      );
      assert.equal(m.B6.verdict, "fail");
      assert.match(m.B6.detail, /2 cited ids exist nowhere/);
      const p = byId(
        scoreMetrics(ctx({ book: { ...goodBook, text: goodBook.text + " see qqqqqqqq" } }))
      );
      assert.equal(p.P1.verdict, "fail");
      assert.doesNotMatch(p.P1.detail, /qqqqqqqq/); // counted, never named
      const c = byId(
        scoreMetrics(ctx({ book: { ...goodBook, metas: [{ cited_sids: ["qqqqqqqq"] }] } }))
      );
      assert.equal(c.P1.verdict, "fail");
    }
  );

  check("NEGATIVE: 0 citations is not validity; superseded copies are valid", () => {
    assert.equal(
      byId(scoreMetrics(ctx({ book: { ...goodBook, metas: [{ cited_sids: [] }] } }))).B6.verdict,
      "fail"
    );
    const s = byId(
      scoreMetrics(
        ctx({
          supersededSid8: ["cccccccc"],
          book: { ...goodBook, metas: [{ cited_sids: ["cccccccc"] }] }
        })
      )
    );
    assert.equal(s.B6.verdict, "pass");
  });

  check("NEGATIVE B1/B3/B4: C0's shape (4 non-era parts, no machines, no home) fails", () => {
    const m = byId(
      scoreMetrics(
        ctx({
          book: {
            ...goodBook,
            text: "# Part 1: Hunger\n# Part 2: Teeth\n# Part 3: Dawn\n# Part 4: Ash"
          }
        })
      )
    );
    assert.equal(m.B1.verdict, "fail");
    assert.equal(m.B3.verdict, "fail");
    assert.equal(m.B4.verdict, "fail");
  });

  check("missing pieces are n/a, never pass (no SAD, no cycle, no run record)", () => {
    const m = byId(scoreMetrics(ctx()));
    for (const id of ["S1", "S2", "S3", "S4", "S5", "C1", "C2", "C3"])
      assert.equal(m[id].verdict, "n/a", id);
  });

  check("SAD metrics: era headings, BELOW GATE ratio, gate verdict", () => {
    const sadText =
      "### ERA-1 — Genesis\n### ERA-4 — Boom\nt480 t480 t480 optimus optimus optimus dual brain dual brain dual brain home_code home_code home_code\n## Quality gates (per written section)\n| a | 300 | 2 | y | 0 | n | none | OK |\n| b | 10 | 0 | n | 0 | n | none | BELOW GATE |\n";
    const m = byId(scoreMetrics(ctx({ sad: { text: sadText, pdf: true }, sadVerdict: "warn" })));
    assert.equal(m.S1.verdict, "pass");
    assert.equal(m.S4.verdict, "pass");
    assert.equal(m.S2.value, 0.5);
    assert.equal(m.S2.verdict, "fail");
    assert.equal(
      byId(scoreMetrics(ctx({ sad: { text: sadText, pdf: false }, sadVerdict: "pass" }))).S1
        .verdict,
      "fail"
    );
  });

  check("C2: an item still open two cycles after it was raised is debt rotting", () => {
    const L = (o) => JSON.stringify({ ts: "2026-11-22T00:00:00Z", ...o });
    const text = [
      L({ id: "C0-01", cycle: "C0", state: "open", item: "a" }),
      L({ id: "C0-01", cycle: "C1", state: "carried" }),
      L({ id: "C0-01", cycle: "C2", state: "carried" })
    ].join("\n");
    assert.equal(byId(scoreMetrics(ctx({ carry: { cycle: "C1", text } }))).C2.verdict, "pass");
    assert.equal(byId(scoreMetrics(ctx({ carry: { cycle: "C2", text } }))).C2.verdict, "fail");
  });

  check(
    "recommend: unsigned → no recommendation; hard fail, worse, or no better → keep the champion",
    () => {
      const mk = (v) => ({
        metrics: Object.entries(v).map(([id, verdict]) => ({
          id,
          verdict,
          hard: ["B6", "S1", "P1"].includes(id)
        }))
      });
      const champ = mk({ B1: "fail", B6: "pass", S1: "pass", P1: "pass", B3: "fail" });
      const chal = mk({ B1: "pass", B6: "pass", S1: "pass", P1: "pass", B3: "pass" });
      assert.match(recommend(champ, chal, { signed: false }).why, /DRAFT/);
      assert.equal(recommend(champ, chal, { signed: true }).recommend, true);
      assert.equal(
        recommend(champ, mk({ B1: "pass", B6: "fail", S1: "pass", P1: "pass", B3: "pass" }), {
          signed: true
        }).recommend,
        false
      );
      assert.match(
        recommend(champ, mk({ B1: "pass", B6: "pass", S1: "pass", P1: "pass", B3: "fail" }), {
          signed: true
        }).why,
        /better on B1/
      );
      assert.match(
        recommend(
          mk({ B1: "pass", B6: "pass", S1: "pass", P1: "pass" }),
          mk({ B1: "fail", B6: "pass", S1: "pass", P1: "pass" }),
          { signed: true }
        ).why,
        /worse on B1/
      );
      assert.match(recommend(champ, champ, { signed: true }).why, /no better/);
    }
  );

  check("same inputs or refuse; the judge never moves with the judged", () => {
    assert.equal(sameInputs({ inputs: { carded: 1 } }, { inputs: { carded: 1 } }).ok, true);
    assert.equal(sameInputs({ inputs: { carded: 1 } }, { inputs: { carded: 2 } }).ok, false);
    assert.equal(
      judgeStable(
        { rubric_sha256: "a", methods: { sad: 7 } },
        { rubric_sha256: "b", methods: { sad: 8 } }
      ).ok,
      false
    );
    assert.equal(
      judgeStable(
        { rubric_sha256: "a", methods: { sad: 7 } },
        { rubric_sha256: "b", methods: { sad: 7 } }
      ).ok,
      true
    );
    assert.equal(
      judgeStable(
        { rubric_sha256: "a", methods: { sad: 7 } },
        { rubric_sha256: "a", methods: { sad: 8 } }
      ).ok,
      true
    );
  });

  check("the cycle manifest records the rubric in force (sha + signed)", () => {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(ws, "longview", "pipeline"), { recursive: true });
    const rec = path.join(ws, "longview", "pipeline", "r.json");
    fs.writeFileSync(
      rec,
      JSON.stringify({
        tag: "t",
        startedAt: "2026-11-22T00:00:00Z",
        phases: [{ id: "sad", ok: true, gate: { verdict: "pass" } }]
      })
    );
    const f = path.join(tmp, "rubric-v1.json");
    fs.writeFileSync(f, fs.readFileSync(RUBRIC));
    const { manifest } = buildCycle({
      workspace: ws,
      runFiles: [rec],
      rubricFile: f,
      write: false
    });
    assert.equal(manifest.rubric.sha256, sha(fs.readFileSync(f)));
    assert.equal(manifest.rubric.signed, false);
  });

  console.log(`PASS ${pass} checks`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
