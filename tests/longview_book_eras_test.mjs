// EP-Y Y5 book challenger: The AI Vampire V3 — parts are the five eras, the machines and the
// dual brain are forced chapters, evidence is scoped to the era and tagged by machine.
//   node tests/longview_book_eras_test.mjs
import assert from "node:assert/strict";
import {
  BOOK_GENESIS_METHOD,
  ERA_BOOK_METHODS,
  eraRecordBlock,
  eraRecordFacts,
  genesisBlock,
  genesisFacts,
  loadEstateRecord,
  PROLOGUE_TITLE,
  withGenesis
} from "../scripts/longview/lib/genesis.mjs";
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
import {
  CHALLENGER_METHODS,
  namedBookMethod,
  METHODS,
  RETIRED_METHODS,
  methodFor
} from "../scripts/longview/lib/edition.mjs";
import { bookMethodFor, seedFromEdition } from "../scripts/longview/lib/opus.mjs";
import { GENESIS_BOOK_METHODS } from "../scripts/longview/lib/genesis.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TODAY = new Date("2026-11-22T12:00:00Z");
const ERAS = [
  {
    era_id: "ERA-1",
    title: "Genesis",
    date_span: "2025-12-06..2025-12-21",
    signature_organs: ["LivingAssemblage"],
    memory_substrates: ["aitk artifacts"]
  },
  {
    era_id: "ERA-4",
    title: "Explosion",
    date_span: "2026-05-06..2026-10-31",
    signature_organs: ["prime-silo"]
  },
  {
    era_id: "ERA-5",
    title: "Sovereign Factory",
    date_span: "2026-11-01..present",
    signature_organs: ["home_code"]
  }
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

check(
  "method registry: champion book is V3.4 (C6); the C7 challenger is V3.5 (T-095); V2, V3 + V3.3 retired",
  () => {
    assert.equal(METHODS.book.id, "ai_vampire_v3_4");
    assert.equal(methodFor("book", "champion").id, "ai_vampire_v3_4");
    assert.equal(CHALLENGER_METHODS.book.id, "ai_vampire_v3_5");
    assert.equal(methodFor("book", "challenger").id, "ai_vampire_v3_5");
    assert.ok(
      ERA_BOOK_METHODS.has("ai_vampire_v3_5") && GENESIS_BOOK_METHODS.has("ai_vampire_v3_5")
    );
    assert.ok(ERA_BOOK_METHODS.has(METHODS.book.id) && GENESIS_BOOK_METHODS.has(METHODS.book.id));
    assert.deepEqual(
      RETIRED_METHODS.book.map((m) => m.id),
      ["ai_vampire_v2", BOOK_ERA_METHOD, "ai_vampire_v3_3"]
    );
    // an older method can still be built by name; a wrong name is refused
    assert.equal(namedBookMethod("ai_vampire_v3_3").id, "ai_vampire_v3_3");
    assert.equal(namedBookMethod(""), null);
    assert.throws(() => namedBookMethod("ai_vampire_v9"), /no book method/);
  }
);

check(
  "opus era mode follows the ROLE's method (champion → V3.4; challenger → V3.5; none → null, refused)",
  () => {
    assert.equal(bookMethodFor("champion").id, "ai_vampire_v3_4");
    assert.equal(bookMethodFor("challenger").id, "ai_vampire_v3_5");
    assert.equal(bookMethodFor("challenger", METHODS, {}), null);
    assert.equal(bookMethodFor("challenger", METHODS, { book: { id: "x" } }).id, "x");
    // the old wiring (era mode only for a challenger) would have built the promoted champion as V2:
    assert.equal(bookMethodFor("champion", { book: { id: "ai_vampire_v2" } }).id, "ai_vampire_v2");
  }
);

check("eraOf: inclusive spans, 'present' runs to today, outside = null", () => {
  assert.equal(eraOf(ts("2025-12-06T00:00:00Z"), ERAS, TODAY), "ERA-1");
  assert.equal(eraOf(ts("2025-12-21T23:00:00Z"), ERAS, TODAY), "ERA-1");
  assert.equal(eraOf(ts("2026-11-22T10:00:00Z"), ERAS, TODAY), "ERA-5");
  assert.equal(eraOf(ts("2026-01-10"), ERAS, TODAY), null);
  assert.equal(eraOf(0, ERAS, TODAY), null);
});

check(
  "outline: one part per era ALWAYS (even an era with no sessions), forced chapters on the last",
  () => {
    const idx = sessionIndex(INV, ERAS, new Set(["eeeeeeee55"]), TODAY);
    const o = eraOutline(ERAS, eraCounts(idx));
    assert.deepEqual(
      o.parts.map((p) => p.era),
      ["ERA-1", "ERA-4", "ERA-5"]
    );
    assert.match(o.parts[0].theme, /none in the corpus — memory lives in aitk artifacts/);
    assert.match(o.parts[1].theme, /optimus 1, t480 1|t480 1, optimus 1/);
    assert.deepEqual(
      o.parts[2].forced_chapters.map((c) => c.forced),
      ["machines", "dual_brain"]
    );
    assert.ok(!o.parts[0].forced_chapters && !o.parts[1].forced_chapters);
    assert.throws(() => eraOutline([], {}), /needs home_code/);
  }
);

check("forced chapters name both machines and the dual brain in brief and query", () => {
  const all = JSON.stringify(FORCED_LAST_ERA_CHAPTERS).toLowerCase();
  for (const w of ["t480", "optimus", "home_code", "dual brain", "antigravity", "claude"])
    assert.ok(all.includes(w), w);
});

check("session index: quarantined sessions are never retrievable", () => {
  const idx = sessionIndex(INV, ERAS, new Set(["eeeeeeee55"]), TODAY);
  assert.equal(idx.has("eeeeeeee"), false);
  assert.deepEqual(idx.get("aaaaaaaa"), { era: "ERA-4", host: "t480" });
  assert.deepEqual(eraCounts(idx), {
    "ERA-4": { t480: 1, optimus: 1 },
    "ERA-5": { optimus: 1 },
    between: { t480: 1 }
  });
});

check(
  "scopeChunks: keeps the era when it has enough cards, tags the machine; thin era falls back, labelled",
  () => {
    const idx = sessionIndex(INV, ERAS, new Set(), TODAY);
    const chunks = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "zzzzzzzz"].map((s) => ({
      source: `longview_card_${s}.md`,
      text: s
    }));
    const r = scopeChunks(chunks, "ERA-4", idx);
    assert.equal(r.scoped, true);
    assert.deepEqual(
      r.chunks.map((c) => c.host),
      ["t480", "optimus"]
    );
    assert.equal(chunkTag(r.chunks[1]), "[machine: optimus · ERA-4]");
    const thin = scopeChunks(chunks, "ERA-1", idx);
    assert.equal(thin.scoped, false);
    assert.equal(thin.chunks.length, 4);
    assert.equal(chunkTag(thin.chunks[3]), "[machine: unknown]");
    assert.equal(sidOfSource("longview_card_6fad5187.md"), "6fad5187");
    assert.equal(sidOfSource("graph: x"), null);
  }
);

check(
  "NEGATIVE loadEras: missing file, online-only file, bad JSON → no eras + a reason, nothing read",
  () => {
    let reads = 0;
    const read = () => {
      reads++;
      return "{}";
    };
    assert.match(loadEras({ file: null, read }).why, /not found/);
    assert.match(loadEras({ file: "C:\\x.json", onlineOnly: () => true, read }).why, /online-only/);
    assert.equal(reads, 0, "an online-only ontology must never be read");
    assert.match(
      loadEras({ file: "C:\\x.json", onlineOnly: () => false, read: () => "{nope" }).why,
      /unreadable/
    );
    assert.equal(
      loadEras({
        file: "C:\\x.json",
        onlineOnly: () => false,
        read: () => JSON.stringify({ heritage_eras: ERAS })
      }).eras.length,
      3
    );
  }
);

check("isOnlineOnly parses the attrib flag column only (a path containing O is not a flag)", () => {
  const fake = (out) => () => ({ stdout: out });
  const p = "C:\\Users\\nsdha\\OneDrive\\x.json";
  if (process.platform === "win32") {
    assert.equal(isOnlineOnly(p, fake(`A                    ${p}\r\n`)), false);
    assert.equal(isOnlineOnly(p, fake(`A    O               ${p}\r\n`)), true);
  }
});

// ---- T-056: V3.2 genesis + era record ----
const REC = {
  schema: "longview.estate-record/1",
  eras: [
    { era_id: "ERA-1", title: "Genesis", date_span: "2025-12-06..2025-12-21" },
    { era_id: "ERA-5", title: "Sovereign Factory", date_span: "2026-11-01..present" }
  ],
  records: {
    "ERA-1": {
      sessions: 3,
      cards: 2,
      other_chats: 40,
      other_chats_by_tool: { "Open WebUI (optimus)": 16 },
      code_commits: 73,
      audit_executions: 0,
      audit_ledger_events: 0,
      lineage_runs: 0,
      gaps: ["no OpenLineage runs in this span"]
    }
  },
  genesis: {
    genesis: {
      first_commit: { repo: "code/old", date: "2024-06-16" },
      first_session: {
        date: "2025-12-06",
        time_utc: "20:07",
        agent: "opencode",
        machine: "optimus"
      },
      genesis_event: "commit"
    },
    spine: [
      { key: "code/old", first: "2024-06-16", last: "2025-01-02", commits: 12, parent: null },
      {
        key: "code/benny",
        first: "2026-02-01",
        last: "2026-04-30",
        commits: 154,
        parent: "code/old",
        parent_shared_files: 9
      }
    ],
    commits_by_era: { "BEFORE-ERA-1": 12, "ERA-1": 73 },
    other_chats: {
      earliest_chat: {
        date: "2025-12-06",
        time_utc: "19:16",
        tool: "Open WebUI Desktop",
        machine: "optimus"
      },
      before: 2,
      between: 5,
      total: 113
    }
  }
};

check(
  "V3.2 genesis facts: first commit, pre-era commits, earliest chat, first session, the repo line",
  () => {
    const f = genesisFacts(REC).join("\n");
    for (const want of [
      "2024-06-16",
      "12 commits were made before Era 1",
      "Open WebUI Desktop on optimus",
      "opencode on optimus",
      "113 AI chats",
      "code/old → code/benny"
    ])
      assert.ok(f.includes(want), want);
    const b = genesisBlock(REC);
    assert.match(b, /\| code\/benny \| 2026-02-01 \| 2026-04-30 \| 154 \| code\/old \(9\) \|/);
    assert.match(b, /BEFORE-ERA-1 12 · ERA-1 73/);
    assert.equal(genesisBlock({}), "");
  }
);

check("V3.2 era record: counted row + tools + gaps; missing era → empty (never invented)", () => {
  const b = eraRecordBlock("ERA-1", REC);
  assert.match(b, /\| 3 \| 40 \| 2 \| 73 \| 0 \| 0 \| 0 \|/);
  assert.match(b, /Open WebUI \(optimus\) 16/);
  assert.match(b, /Gaps: no OpenLineage runs/);
  assert.equal(eraRecordBlock("ERA-5", REC), "");
  assert.match(eraRecordFacts("ERA-1", REC), /do not cite these as sessions/);
});

check("V3.2 outline: prologue first, era parts untouched, idempotent", () => {
  const v3 = eraOutline(ERAS, {});
  const o = withGenesis(v3, REC);
  assert.equal(o.parts[0].title, PROLOGUE_TITLE);
  assert.equal(o.parts[0].n, 0);
  assert.deepEqual(o.parts.slice(1), v3.parts);
  assert.equal(o.method, BOOK_GENESIS_METHOD);
  assert.deepEqual(
    o.parts[0].chapters[0].sections.map((s) => s.id),
    ["p0c0s1", "p0c0s2", "p0c0s3"]
  );
  assert.equal(withGenesis(o, REC).parts.length, o.parts.length);
});

check("V3.2 estate record loader: schema checked, missing file explained", () => {
  assert.equal(
    loadEstateRecord("x", () => JSON.stringify(REC)).rec.genesis.commits_by_era["ERA-1"],
    73
  );
  assert.match(
    loadEstateRecord("x", () => JSON.stringify({ schema: "other" })).why,
    /unexpected schema/
  );
  assert.match(
    loadEstateRecord("x", () => {
      const e = new Error("no");
      e.code = "ENOENT";
      throw e;
    }).why,
    /run the V8.1 SAD first/
  );
});

check(
  "V3.2 seed: copies outline, arcs and written sections once; never over an existing outline",
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "v32-"));
    const a = path.join(root, "a"),
      b = path.join(root, "b");
    fs.mkdirSync(path.join(a, "sections"), { recursive: true });
    fs.writeFileSync(path.join(a, "outline.json"), "{}");
    fs.writeFileSync(path.join(a, "arcs.json"), "{}");
    fs.writeFileSync(path.join(a, "sections", "p1c1s1.md"), "x");
    fs.writeFileSync(path.join(a, "sections", "p1c1s1.meta.json"), "{}");
    assert.equal(seedFromEdition(a, b), 1);
    assert.ok(
      fs.existsSync(path.join(b, "arcs.json")) &&
        fs.existsSync(path.join(b, "sections", "p1c1s1.meta.json"))
    );
    assert.equal(seedFromEdition(a, b), 0);
    assert.throws(
      () => seedFromEdition(path.join(root, "none"), path.join(root, "c")),
      /no outline.json/
    );
    fs.rmSync(root, { recursive: true, force: true });
  }
);

console.log(`PASS ${pass} checks`);
