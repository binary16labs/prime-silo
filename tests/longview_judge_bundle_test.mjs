// T-047 (v9 CTQ-5): the judge bundle pins the rubric AND the scorer's import closure under one hash.
// Every case replays a real way a judge drifts. Temp files only; the repo's own files are read, never written.
//   node tests/longview_judge_bundle_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  judgeBundle,
  judgeBundleStatus,
  relativeImports,
  scorerClosure,
  normalisedSha,
  signatureFileFor,
  REPO_ROOT
} from "../scripts/longview/lib/judge_bundle.mjs";
import { recommend } from "../scripts/longview/lib/scorecard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUBRIC = path.join(HERE, "..", "delivery", "rubrics", "longview-rubric-v1.json");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t047-"));
let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

// A miniature judge in a temp dir: rubric + entry scorer + one helper it imports.
const mini = (name) => {
  const d = path.join(tmp, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(d, "rubric.json"),
    JSON.stringify({ version: 1, metrics: [{ id: "M1", threshold: 0.9 }] })
  );
  fs.writeFileSync(
    path.join(d, "scorer.mjs"),
    'import { h } from "./helper.mjs";\n// see "./not-an-import.mjs"\nexport const s = h;\n'
  );
  fs.writeFileSync(path.join(d, "helper.mjs"), "export const h = 1;\n");
  return { d, rubric: path.join(d, "rubric.json"), entry: path.join(d, "scorer.mjs") };
};
const sign = (m, extra = {}) => {
  const b = judgeBundle(m.rubric, { entry: m.entry });
  fs.writeFileSync(
    signatureFileFor(m.rubric),
    JSON.stringify({
      signed_by: "owner",
      signed_quote: "sign the judge",
      judge_bundle_sha256: b.sha256,
      files: b.files,
      ...extra
    })
  );
  return b;
};

console.log("T-047 judge bundle");

check("the real bundle holds the signed rubric and the whole scorer import closure", () => {
  const b = judgeBundle(RUBRIC);
  const paths = b.files.map((f) => f.path);
  for (const p of [
    "delivery/rubrics/longview-rubric-v1.json",
    "scripts/longview/lib/scorecard.mjs",
    "scripts/longview/lib/carry.mjs",
    "scripts/longview/lib/eras.mjs",
    "scripts/longview/lib/judge_bundle.mjs"
  ])
    assert.ok(paths.includes(p), `missing ${p}`);
  assert.match(b.sha256, /^[0-9a-f]{64}$/);
  // Class guard: every relative import of every bundled module is itself in the bundle.
  for (const f of b.files.filter((x) => x.path.endsWith(".mjs"))) {
    const abs = path.join(REPO_ROOT, f.path);
    for (const spec of relativeImports(fs.readFileSync(abs, "utf8")))
      assert.ok(
        paths.includes(
          path
            .relative(REPO_ROOT, path.resolve(path.dirname(abs), spec))
            .split(path.sep)
            .join("/")
        ),
        `${f.path} imports ${spec}, which is not pinned`
      );
  }
});

check(
  "the rubric's entry hash equals the owner-signed Y2 rubric_sha256 (normalising changes nothing on LF files)",
  () => {
    const sig = JSON.parse(fs.readFileSync(RUBRIC.replace(/\.json$/, ".signature.json"), "utf8"));
    assert.equal(
      judgeBundle(RUBRIC).files.find((f) => f.path.endsWith("longview-rubric-v1.json")).sha256,
      sig.rubric_sha256
    );
  }
);

check("unsigned judge is DRAFT, never SIGNED", () => {
  const m = mini("unsigned");
  const st = judgeBundleStatus(m.rubric, { entry: m.entry });
  assert.equal(st.verdict, "DRAFT");
  assert.equal(st.signed, false);
});

check("comments are not imports; a transitive helper is pinned", () => {
  const m = mini("closure");
  const names = scorerClosure(m.entry)
    .map((p) => path.basename(p))
    .sort();
  assert.deepEqual(names, ["helper.mjs", "scorer.mjs"]);
});

check("signed judge with unchanged files is SIGNED", () => {
  const m = mini("signed");
  sign(m);
  assert.equal(judgeBundleStatus(m.rubric, { entry: m.entry }).verdict, "SIGNED");
});

check(
  "INCIDENT: a threshold edited after signing -> INVALID_JUDGE_TAMPER naming the rubric",
  () => {
    const m = mini("threshold");
    sign(m);
    fs.writeFileSync(
      m.rubric,
      JSON.stringify({ version: 1, metrics: [{ id: "M1", threshold: 0.5 }] })
    );
    const st = judgeBundleStatus(m.rubric, { entry: m.entry });
    assert.equal(st.verdict, "INVALID_JUDGE_TAMPER");
    assert.ok(st.changed.some((p) => p.endsWith("rubric.json")));
  }
);

check(
  "INCIDENT: the scorer's helper edited (rubric untouched) -> INVALID_JUDGE_TAMPER naming the helper",
  () => {
    const m = mini("helper");
    sign(m);
    fs.writeFileSync(path.join(m.d, "helper.mjs"), "export const h = 2;\n");
    const st = judgeBundleStatus(m.rubric, { entry: m.entry });
    assert.equal(st.verdict, "INVALID_JUDGE_TAMPER");
    assert.deepEqual(
      st.changed.map((p) => path.basename(p)),
      ["helper.mjs"]
    );
  }
);

check(
  "INCIDENT: a new module slipped into the scorer -> INVALID_JUDGE_TAMPER (the closure grew)",
  () => {
    const m = mini("grew");
    sign(m);
    fs.writeFileSync(path.join(m.d, "extra.mjs"), "export const e = 0;\n");
    fs.writeFileSync(
      m.entry,
      'import { h } from "./helper.mjs";\nimport { e } from "./extra.mjs";\nexport const s = h + e;\n'
    );
    const st = judgeBundleStatus(m.rubric, { entry: m.entry });
    assert.equal(st.verdict, "INVALID_JUDGE_TAMPER");
    assert.ok(st.changed.some((p) => p.endsWith("extra.mjs")));
  }
);

check("CRLF checkout of the same commit hashes the same (no false tamper across nodes)", () => {
  assert.equal(normalisedSha(Buffer.from("a\r\nb\r\n")), normalisedSha(Buffer.from("a\nb\n")));
  const m = mini("crlf");
  sign(m);
  fs.writeFileSync(path.join(m.d, "helper.mjs"), "export const h = 1;\r\n");
  assert.equal(judgeBundleStatus(m.rubric, { entry: m.entry }).verdict, "SIGNED");
});

check("a signature without the owner's words is DRAFT, not SIGNED", () => {
  const m = mini("noquote");
  sign(m, { signed_quote: "" });
  assert.equal(judgeBundleStatus(m.rubric, { entry: m.entry }).verdict, "DRAFT");
  sign(m, { signed_by: "claude" });
  assert.equal(judgeBundleStatus(m.rubric, { entry: m.entry }).verdict, "DRAFT");
});

check("a corrupt signature file fails closed", () => {
  const m = mini("corrupt");
  fs.writeFileSync(signatureFileFor(m.rubric), "{not json");
  assert.equal(judgeBundleStatus(m.rubric, { entry: m.entry }).verdict, "INVALID_JUDGE_TAMPER");
});

check(
  "recommend refuses when either side was scored by a tampered judge, even with a signed rubric",
  () => {
    const side = (verdict) => ({
      metrics: [{ id: "M1", verdict: "pass", hard: true }],
      judge: { verdict, why: "judge changed after signing" }
    });
    const r = recommend(side("SIGNED"), side("INVALID_JUDGE_TAMPER"), { signed: true });
    assert.equal(r.recommend, false);
    assert.match(r.why, /INVALID_JUDGE_TAMPER/);
  }
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`T-047 judge bundle: ${pass} passed`);
