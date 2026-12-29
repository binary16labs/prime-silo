// T-031: a book citation names a session the writer was SHOWN and that exists.
// Replays the C1 failure shapes: 6-char ids copied from the old prompt example ("abc123"),
// random 8-hex ids (4-5 chars from any real id), quarantined ids, and ids from evidence.
import assert from "node:assert/strict";
import {
  knownSids,
  citedSids,
  shownSids,
  checkCitations,
  stripInvalidCitations,
  normaliseCitations,
  trimCutEnd,
  allowedBlock
} from "../scripts/longview/lib/citations.mjs";
import { sectionGate } from "../scripts/longview/lib/opus.mjs";

const REAL = [
  "059b4293793384e56047a7c3f77f68e6",
  "132d221837181e23489f6278e8f9be66",
  "7a1c0e55aa",
  "c0ffee12"
];
const known = knownSids({
  inventory: REAL.map((id) => ({ id })),
  quarantined: ["c0ffee12deadbeef"],
  superseded: ["99aa77bb.json"]
});

// ── known: 8-char prefixes, quarantine excluded, superseded copies included ──
assert.deepEqual([...known].sort(), ["059b4293", "132d2218", "7a1c0e55", "99aa77bb"]);
assert.ok(!known.has("c0ffee12"), "a quarantined session is never citable");

// ── shown: only known ids that appear in what the section was given ──
const evidence =
  "\n[longview_card_059b4293793384e5.json] [machine: t480]\nNotes about deadbeef and c0ffee12.\n";
const allowed = shownSids(evidence, known, ["7a1c0e55aa", "ffffffff"]);
assert.deepEqual(
  [...allowed].sort(),
  ["059b4293", "7a1c0e55"],
  "evidence + known arc sids; unknown hex and quarantined ignored"
);
assert.ok(
  !shownSids("a132d22183", known).has("132d2218"),
  "ids are matched from the start of a hex run, never mid-run"
);

// ── the C1 shapes ──
const draft =
  "The gate held (sid: 059b4293). It fed on context (sid: abc123), drained a night (sid: 5e2f9a10), " +
  "and the quarantined one (sid: c0ffee12). A real but un-shown session (sid: 132d2218). Arc (sid: 7A1C0E55).";
assert.deepEqual(citedSids(draft), [
  "059b4293",
  "abc123",
  "5e2f9a10",
  "c0ffee12",
  "132d2218",
  "7a1c0e55"
]);
const c = checkCitations(draft, allowed);
assert.deepEqual(c.valid.sort(), ["059b4293", "7a1c0e55"]);
assert.deepEqual(
  c.invalid.sort(),
  ["132d2218", "5e2f9a10", "abc123", "c0ffee12"],
  "malformed, invented, quarantined and un-shown all fail"
);

// ── strip: only citation tokens go, prose is untouched, nothing silent ──
const s = stripInvalidCitations(draft, allowed);
assert.equal(s.removed.length, 4);
assert.equal(
  s.text,
  "The gate held (sid: 059b4293). It fed on context, drained a night, and the quarantined one. A real but un-shown session. Arc (sid: 7A1C0E55)."
);
assert.equal(
  checkCitations(s.text, allowed).invalid.length,
  0,
  "after strip, nothing invalid remains"
);
assert.deepEqual(stripInvalidCitations(s.text, allowed).removed, [], "idempotent");

// ── the section gate rejects invented ids and never demands an unknown arc sid ──
const words = (n) => Array.from({ length: n }, () => "vampire hunger drained").join(" ");
const body = `### S\n${words(260)} (concept: gate) (doc: ledger) (sid: 059b4293) (sid: 7a1c0e55)`;
let g = sectionGate(body + " (sid: 5e2f9a10)", ["7a1c0e55"], allowed);
assert.ok(
  g.errs.some((e) => /NOT in your evidence.*5e2f9a10/.test(e)),
  "an invented id is a gate error the retry sees"
);
assert.deepEqual(g.invalid_sids, ["5e2f9a10"]);
g = sectionGate(body, ["ffffffff"], allowed);
assert.ok(
  !g.errs.some((e) => /arc sids/.test(e)),
  "an arc sid the section may not cite is never demanded"
);
g = sectionGate(body, ["7a1c0e55"], allowed);
assert.ok(
  !g.errs.some((e) => /NOT in your evidence|arc sids/.test(e)),
  "clean draft: no citation errors"
);
assert.ok(!g.errs.some((e) => /abc123/.test(e)), "the gate no longer shows the 6-char example id");

// ── the prompt block writes the ids out, and says what to do when there are none ──
assert.match(allowedBlock(allowed), /059b4293.*7a1c0e55|7a1c0e55.*059b4293/);
assert.match(allowedBlock(new Set()), /never write a \(sid: …\)/);

// ── T-085: a real citation in the wrong brackets counts; nothing else is touched ──
{
  const k = new Set(["059b4293", "7a1c0e55", "132d2218"]);
  const n = (t) => normaliseCitations(t, k).text;
  assert.equal(n("It ran (059b4293)."), "It ran (sid: 059b4293).");
  assert.equal(n("It ran [059b4293]."), "It ran (sid: 059b4293).");
  assert.equal(n("It ran [sid: 059b4293]."), "It ran (sid: 059b4293).");
  assert.equal(n("It ran [longview_card_059b4293.md]."), "It ran (sid: 059b4293).");
  assert.equal(n("It ran (059b4293793384e56047a7c3f77f68e6)."), "It ran (sid: 059b4293).");
  assert.equal(
    n("Both (059b4293, 7a1c0e55) and [132d2218]."),
    "Both (sid: 059b4293) (sid: 7a1c0e55) and (sid: 132d2218)."
  );
  const right = "Fine (sid: 059b4293) (concept: Gate).";
  assert.deepEqual(normaliseCitations(right, k), { text: right, changed: 0 });
  // a commit hash, a link, a remark, a list with one unknown id: left exactly as written
  for (const t of [
    "Fixed in (5224d4c9).",
    "See [059b4293](https://example.com/x).",
    "The run (059b4293 was slow) ended.",
    "Two (059b4293, 5224d4c9) runs."
  ])
    assert.equal(n(t), t);
  // known, but not in this section's evidence: now seen, and removed like any other
  const shown = new Set(["059b4293"]);
  assert.deepEqual(checkCitations("x [7a1c0e55]", shown).invalid, [], "the old blind spot");
  assert.deepEqual(checkCitations(n("x [7a1c0e55]"), shown).invalid, ["7a1c0e55"]);
}

// ── T-086: a draft cut off by the length limit ends at its last full sentence ──
{
  const a = "### T\n\nOne ran (sid: 059b4293). Two ran";
  assert.equal(trimCutEnd(`${a} (sid: 05`), "### T\n\nOne ran (sid: 059b4293).");
  assert.equal(trimCutEnd(a), "### T\n\nOne ran (sid: 059b4293).");
  assert.equal(trimCutEnd("### T\n\nFull one.\n\nNo end here"), "### T\n\nFull one.");
  assert.equal(trimCutEnd("Full. - x\n\n- item (sid: 05"), "Full. - x");
  for (const whole of [
    "All good. The end (sid: 059b4293)",
    "All good. The end (sid: 059b4293).",
    'He said "stop."',
    "**What held it?**",
    "Text.\n\n- a list item",
    "Text.\n\n| a | b |",
    "Text.\n\n```\ncode\n```"
  ])
    assert.equal(trimCutEnd(whole), whole);
  const two = `${trimCutEnd("A (sid: 059b")}\n\nNext (concept: X).`;
  assert.equal(
    checkCitations(two, new Set()).invalid.length,
    0,
    "no bracket runs into the next part"
  );
}

console.log("longview_citations_test: all assertions passed");
