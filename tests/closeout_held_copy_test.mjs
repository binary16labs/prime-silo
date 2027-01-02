// T-101: "is this session fully stored?" A later file date is no proof of loss, and a date in the file is
// no proof of safety: only what was added since the proved copy decides. Made-up sessions only.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  heldCopy,
  provedSize,
  saysNothing,
  textBetween
} from "../scripts/estate_session_closeout.mjs";

const say = (o) => JSON.stringify(o) + "\n";
const before = say({ type: "user", timestamp: "2026-08-11T17:56:18Z" });
const copiedAt = Date.parse("2026-12-19T10:35:00Z");
const mtime = Date.parse("2026-12-23T08:03:00Z");
const check = (added, over = {}) => {
  const file = (over.before ?? before) + added;
  return heldCopy({
    copiedAt,
    mtime,
    size: file.length,
    sizeThen: (over.before ?? before).length,
    tail: (from) => file.slice(from),
    ...over
  });
};
const HELD = { captured: true, by: "nothing-said-since" };
const NOT = { captured: false };

test("a copy as new as the file is held, and the file is not read", () => {
  const tail = () => assert.fail("read");
  assert.deepEqual(check("", { mtime: copiedAt, tail }), { captured: true });
});

test("only the date changed, or only titles were added: held, and the receipt says by what", () => {
  assert.deepEqual(check(""), HELD);
  assert.deepEqual(check(say({ type: "last-prompt" }) + say({ type: "ai-title" })), HELD);
  const tail = () => assert.fail("read");
  assert.deepEqual(check("", { before: before.trimEnd(), tail }), HELD); // same length: nothing to read
});

test("anything said since the copy is missing from it, whatever date it carries", () => {
  const late = "2026-12-23T08:02:00Z";
  for (const o of [
    { type: "user", timestamp: late },
    { type: "assistant", timestamp: "2026-08-01T00:00:00Z" }, // added late with an old date
    { type: "user" }, // no date
    { type: "user", _audit_timestamp: late },
    { type: "queue-operation" },
    { type: "a-kind-of-tomorrow" },
    {}
  ])
    for (const added of [say(o), say({ type: "mode" }) + say(o), say(o) + say({ type: "mode" })])
      assert.deepEqual(check(added), NOT, added);
});

test("grown within one tick of the clock: the length tells", () => {
  const same = { mtime: copiedAt };
  assert.deepEqual(check(say({ type: "user" }), same), NOT);
  assert.deepEqual(check(say({ type: "mode" }), same), HELD);
  assert.deepEqual(check(say({ type: "user" }), { ...same, sizeThen: null }), { captured: true }); // no proof against it
});

test("a file that shrank while it was read is an error, never an empty rest", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "held-")), "t.jsonl");
  fs.writeFileSync(f, "abcé\n");
  assert.equal(textBetween(f, 2, 6), "cé\n");
  assert.throws(() => textBetween(f, 2, 9), /read 4 of 7/);
  fs.rmSync(path.dirname(f), { recursive: true });
});

test("one second newer is newer", () => {
  const added = say({ type: "user" });
  for (const ms of [1, 500, 1000]) assert.deepEqual(check(added, { mtime: copiedAt + ms }), NOT);
});

test("what is not known, or cannot be read, counts as not held", () => {
  const tail = () => {
    throw new Error("EBUSY");
  };
  for (const [added, over] of [
    [say({ type: "mode" }), { tail }],
    ["", { sizeThen: null }],
    ["", { copiedAt: 0 }],
    ["", { copiedAt: 0, mtime: 0 }],
    ["", { copiedAt: undefined }],
    ...[null, 0, "", undefined, NaN].map((mtime) => ["", { mtime }]),
    ["", { size: before.length - 1 }], // shorter than it was
    ['{"type":"mode"', {}], // torn
    ["null\n", {}],
    [say({ type: "mode" }), { before: before.trimEnd() }] // the copy ended inside a line
  ])
    assert.deepEqual(check(added, over), NOT, JSON.stringify([added, over]));
});

test("lines: blank ones say nothing, Windows line ends are read", () => {
  assert.equal(saysNothing('\r\n{"type":"mode"}\r\n\r\n'), true);
  assert.equal(saysNothing('\n{"type":"mode"}\n{"type":"user"}'), false);
});

test("the length comes only from a receipt that proved this very copy by its date", () => {
  const good = { transcript: "a", captured: true, memoray_last: 100, mtime: 100, size: 7 };
  const find = (...r) => provedSize(r, { transcript: "a", copiedAt: 100 });
  assert.equal(find(good), 7);
  assert.equal(find(good, { ...good, size: 9 }), 7); // the first proof, the shortest
  assert.equal(find(good, { ...good, captured: false, mtime: 200, size: 9 }), 7);
  for (const o of [
    { transcript: "b" },
    { captured: false },
    { captured: "parent" },
    { memoray_last: 90 }, // another copy
    { mtime: 99 }, // measured earlier: the copy may hold more
    { mtime: 200, captured_by: "entries" } // passed by the first rule of 2027-01-01, not by its date
  ])
    assert.equal(find({ ...good, ...o }), null, JSON.stringify(o));
});
