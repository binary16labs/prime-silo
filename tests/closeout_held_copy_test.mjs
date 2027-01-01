// T-101: "is this session fully stored?" is answered by its entries, not by the file's date alone.
// Made-up sessions only.
import assert from "node:assert/strict";
import test from "node:test";
import { heldCopy, newestEntry } from "../scripts/estate_session_closeout.mjs";

const at = (s) => Date.parse(s);
const line = (timestamp, type = "user") =>
  JSON.stringify(timestamp ? { type, timestamp } : { type });
const old = [line("2026-08-10T10:00:00Z"), line("2026-08-11T17:56:18Z", "assistant")];
const text = (...l) => l.join("\n") + "\n";
const copiedAt = at("2026-12-19T10:35:00Z");
const mtime = at("2026-12-23T08:03:00Z");

test("a file not changed since the copy is held, and is not even read", () => {
  const read = () => assert.fail("read");
  assert.deepEqual(heldCopy({ copiedAt: mtime, mtime, read }), { captured: true });
});

test("only the file date is newer: held, and the receipt says by what", () => {
  const read = () => text(...old, line(null, "last-prompt"), line(null, "ai-title"));
  assert.deepEqual(heldCopy({ copiedAt, mtime, read }), { captured: true, by: "entries" });
});

test("an entry newer than the copy is missing from it, wherever it stands in the file", () => {
  const late = line("2026-12-23T08:02:00Z");
  for (const t of [text(...old, late), text(late, ...old), text(old[0], late, old[1])])
    assert.deepEqual(heldCopy({ copiedAt, mtime, read: () => t }), { captured: false });
});

test("when it cannot be known, it does not count as held", () => {
  for (const t of [
    "",
    text(line(null, "last-prompt")),
    text(...old, '{"type":"user","timest'),
    text(...old, line("no date"))
  ])
    assert.deepEqual(heldCopy({ copiedAt, mtime, read: () => t }), { captured: false });
  assert.deepEqual(heldCopy({ copiedAt: 0, mtime, read: () => text(...old) }), { captured: false });
});

test("the newest entry, not the last one", () => {
  assert.equal(newestEntry(text(old[1], old[0])), at("2026-08-11T17:56:18Z"));
});
