// EP-Y Y5 book challenger: The AI Vampire V3 — parts are the five eras, the machines and the
// dual brain are forced chapters, evidence is scoped to the era and tagged by machine.
//   node tests/longview_book_eras_test.mjs
import assert from "node:assert/strict";
import {
  BOOK_ERA_METHOD,
  chunkTag,
  eraCounts,
  eraOf,
  eraOutline,
  FORCED_LAST_ERA_CHAPTERS,
  isOnlineOnly,
  loadEras,
  scopeChunks,
  sessionIndex,
  sidOfSource
} from "../scripts/longview/lib/eras.mjs";
import { CHALLENGER_METHODS, METHODS, RETIRED_METHODS, methodFor } from "../scripts/longview/lib/edition.mjs";
import { bookMethodFor } from "../scripts/longview/lib/opus.mjs";

const TODAY = new Date("2026-11-22T12:00:00Z");
const ERAS = [
  { era_id: "ERA-1", title: "Genesis", date_span: "2025-12-06..2025-12-21", signature_organs: ["LivingAssemblage"], memory_substrates: ["aitk artifacts"] },
  { era_id: "ERA-4", title: "Explosion", date_span: "2026-05-06..2026-10-31", signature_organs: ["prime-silo"] },
  { era_id: "ERA-5", title: "Sovereign Factory", date_span: "2026-11-01..present", signature_organs: ["home_code"] }
];
const ts = (d) => Date.parse(d);
const INV = [
  { id: "aaaaaaaa11", host: "t480", timestamp: ts("2026-06-01") },
  { id: "bbbbbbbb22", host: "optimus", timestamp: ts("2026-07-01") },
  { id: "cccccccc33", host: "optimus", timestamp: ts("2026-11-20") },
  { id: "dddddddd44", host: "t480", timestamp: ts("2026-01-10") }, // between eras
  { id: "eeeeeeee55", host: "t480", timestamp: ts("2026-06-02") } // quarantined
];
let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

check("method registry (T-052, C2 promotion): champion book is V3; no book challenger; V2 retired", () => {
  assert.equal(METHODS.book.id, BOOK_ERA_METHOD);
  assert.equal(methodFor("book", "champion").id, "ai_vampire_v3");
  assert.equal(CHALLENGER_METHODS.book, undefined);
  assert.throws(() => methodFor("book", "challenger"), /no challenger method for book/);
  assert.equal(RETIRED_METHODS.book[0].id, "ai_vampire_v2");
});

check("opus era mode follows the ROLE's method (champion → V3; challenger with none → null, refused)", () => {
  assert.equal(bookMethodFor("champion").id, BOOK_ERA_METHOD);
  assert.equal(bookMethodFor("challenger"), null);
  // the old wiring (era mode only for a challenger) would have built the promoted champion as V2:
  assert.equal(bookMethodFor("champion", { book: { id: "ai_vampire_v2" } }).id, "ai_vampire_v2");
});

check("eraOf: inclusive spans, 'present' runs to today, outside = null", () => {
  assert.equal(eraOf(ts("2025-12-06T00:00:00Z"), ERAS, TODAY), "ERA-1");
  assert.equal(eraOf(ts("2025-12-21T23:00:00Z"), ERAS, TODAY), "ERA-1");
  assert.equal(eraOf(ts("2026-11-22T10:00:00Z"), ERAS, TODAY), "ERA-5");
  assert.equal(eraOf(ts("2026-01-10"), ERAS, TODAY), null);
  assert.equal(eraOf(0, ERAS, TODAY), null);
});

check("outline: one part per era ALWAYS (even an era with no sessions), forced chapters on the last", () => {
  const idx = sessionIndex(INV, ERAS, new Set(["eeeeeeee55"]), TODAY);
  const o = eraOutline(ERAS, eraCounts(idx));
  assert.deepEqual(o.parts.map((p) => p.era), ["ERA-1", "ERA-4", "ERA-5"]);
  assert.match(o.parts[0].theme, /none in the corpus — memory lives in aitk artifacts/);
  assert.match(o.parts[1].theme, /optimus 1, t480 1|t480 1, optimus 1/);
  assert.deepEqual(o.parts[2].forced_chapters.map((c) => c.forced), ["machines", "dual_brain"]);
  assert.ok(!o.parts[0].forced_chapters && !o.parts[1].forced_chapters);
  assert.throws(() => eraOutline([], {}), /needs home_code/);
});

check("forced chapters name both machines and the dual brain in brief and query", () => {
  const all = JSON.stringify(FORCED_LAST_ERA_CHAPTERS).toLowerCase();
  for (const w of ["t480", "optimus", "home_code", "dual brain", "antigravity", "claude"]) assert.ok(all.includes(w), w);
});

check("session index: quarantined sessions are never retrievable", () => {
  const idx = sessionIndex(INV, ERAS, new Set(["eeeeeeee55"]), TODAY);
  assert.equal(idx.has("eeeeeeee"), false);
  assert.deepEqual(idx.get("aaaaaaaa"), { era: "ERA-4", host: "t480" });
  assert.deepEqual(eraCounts(idx), { "ERA-4": { t480: 1, optimus: 1 }, "ERA-5": { optimus: 1 }, between: { t480: 1 } });
});

check("scopeChunks: keeps the era when it has enough cards, tags the machine; thin era falls back, labelled", () => {
  const idx = sessionIndex(INV, ERAS, new Set(), TODAY);
  const chunks = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "zzzzzzzz"].map((s) => ({ source: `longview_card_${s}.md`, text: s }));
  const r = scopeChunks(chunks, "ERA-4", idx);
  assert.equal(r.scoped, true);
  assert.deepEqual(r.chunks.map((c) => c.host), ["t480", "optimus"]);
  assert.equal(chunkTag(r.chunks[1]), "[machine: optimus · ERA-4]");
  const thin = scopeChunks(chunks, "ERA-1", idx);
  assert.equal(thin.scoped, false);
  assert.equal(thin.chunks.length, 4);
  assert.equal(chunkTag(thin.chunks[3]), "[machine: unknown]");
  assert.equal(sidOfSource("longview_card_6fad5187.md"), "6fad5187");
  assert.equal(sidOfSource("graph: x"), null);
});

check("NEGATIVE loadEras: missing file, online-only file, bad JSON → no eras + a reason, nothing read", () => {
  let reads = 0;
  const read = () => {
    reads++;
    return "{}";
  };
  assert.match(loadEras({ file: null, read }).why, /not found/);
  assert.match(loadEras({ file: "C:\\x.json", onlineOnly: () => true, read }).why, /online-only/);
  assert.equal(reads, 0, "an online-only ontology must never be read");
  assert.match(loadEras({ file: "C:\\x.json", onlineOnly: () => false, read: () => "{nope" }).why, /unreadable/);
  assert.equal(loadEras({ file: "C:\\x.json", onlineOnly: () => false, read: () => JSON.stringify({ heritage_eras: ERAS }) }).eras.length, 3);
});

check("isOnlineOnly parses the attrib flag column only (a path containing O is not a flag)", () => {
  const fake = (out) => () => ({ stdout: out });
  const p = "C:\\Users\\nsdha\\OneDrive\\x.json";
  if (process.platform === "win32") {
    assert.equal(isOnlineOnly(p, fake(`A                    ${p}\r\n`)), false);
    assert.equal(isOnlineOnly(p, fake(`A    O               ${p}\r\n`)), true);
  }
});

console.log(`PASS ${pass} checks`);
