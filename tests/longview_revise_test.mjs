// T-060: a revise must SHOW the draft it asks the model to fix (C3: 8 of 114 sections kept a
// failing draft because every "fix your previous draft" retry was a fresh draft).
//   node tests/longview_revise_test.mjs
import assert from "node:assert/strict";
import { reviseFeedback } from "../scripts/longview/lib/opus.mjs";

const draft = "The vampire fed on the queue (sid: abcdef12). ".repeat(20);
assert.equal(reviseFeedback(0, draft, { words: 300 }, ["x"]), "", "first attempt has no feedback");
assert.equal(reviseFeedback(1, draft, { words: 700 }, []), "", "nothing to fix, nothing to say");
const fb = reviseFeedback(1, draft, { words: 376 }, ["too short (376 words; need 650-950)"]);
assert.ok(fb.includes(draft), "the draft itself is in the revise prompt");
assert.match(fb, /Fix these problems[\s\S]*too short/);
assert.match(fb, /expand to 650-950/);
assert.ok(
  !reviseFeedback(2, draft, { words: 700 }, ["theme"]).includes("expand to"),
  "no expand ask when long enough"
);
console.log("longview_revise_test: 6 checks passed");
