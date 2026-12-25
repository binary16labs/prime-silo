// T-060: the SIGNED judge must stay signed on every branch. C3 scoring was refused
// (INVALID_JUDGE_TAMPER) because T-056 appended book helpers to eras.mjs, a file in the judge's
// import closure. judge_bundle_test proves the mechanism; this test proves THIS tree still matches
// the owner's signature, naming the changed file(s) so new code goes elsewhere.
//   node tests/longview_judge_signed_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { judgeBundleStatus, signatureFileFor } from "../scripts/longview/lib/judge_bundle.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rubricDir = path.join(ROOT, "delivery", "rubrics");
const rubrics = fs.readdirSync(rubricDir).filter((f) => /^longview-rubric-v\d+\.json$/.test(f));
assert.ok(rubrics.length, "no rubric found");
let checked = 0;
for (const r of rubrics) {
  const file = path.join(rubricDir, r);
  if (!fs.existsSync(signatureFileFor(file))) continue;
  const st = judgeBundleStatus(file);
  assert.equal(st.verdict, "SIGNED", `${r}: ${st.why} — put new code OUTSIDE the judge closure`);
  checked++;
}
assert.ok(checked > 0, "no signed judge to check");
console.log(`longview_judge_signed_test: ${checked} signed judge(s) intact`);
