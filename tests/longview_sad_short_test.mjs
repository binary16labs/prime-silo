// T-094: the short SAD is made only from the full one; nothing it says may be missing there.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CHAPTERS,
  buildShortSad,
  compareSads,
  keepSupported,
  plannedTexts,
  readFullSad,
  sadNumbers,
  sha12,
  textKey,
  unsupported,
  writeTexts
} from "../scripts/longview/lib/sad_short.mjs";
import { copyShortSad } from "../scripts/longview/lib/edition.mjs";
import { printKind } from "../scripts/longview/lib/audience_scrub.mjs";
import { checkPhase } from "../scripts/longview/lib/phase_gate.mjs";

let n = 0;
const check = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};

const F = "```";
const full = ({
  sessions = 40,
  met = "MET",
  machine = "The hub runs Neo4j on port 7687. It keeps 12 backups."
} = {}) => `# TOGAF SAD
*Generated 2027-01-01T00:00:00 · 23 executions in the Execution Contract Register.*

## How to read this document
**Coverage.** 2143 classified objects, 80 components, 26 workflow contracts, 17 containers.

## Heritage — the Five Eras of the Estate
*Chapter index (inventoried, 1 sub-sections)*
${F}mermaid
flowchart LR
  ERA1["ERA-1 Genesis"]
${F}
| Era | Sessions | Cards | Raw | Code | Audit: commits |
|---|---|---|---|---|---|
| ERA-1 | ${sessions} (+52 other chats) | 5 | 4 | 3 | 73 |

### ERA-1 — Genesis

The first session was in 2025. [EV-ITEM]

## Network and Ports
A heading the model wrote inside its own text.

**References:** [EV-ITEM]

## The Estate — Machines, Roles and the Capture Loop
*Chapter index (inventoried, 1 sub-sections)*
${F}mermaid
flowchart LR
  CO["close-out receipts"]
${F}
### Machine — t480

${machine}

## Regulatory Control Mapping — TOGAF ADM
*Chapter index (inventoried, 1 sub-sections)*
| control | requirement | status | evidence | gap |
|---|---|---|---|---|
| T-1 | a | ${met} | e | — |
| T-2 | a | PARTIAL | e | No owner yet |

### TOGAF ADM — alignment and gaps

Most rules are met.

## Quality gates (per written section)

| section | words | citations | status |
|---|---|---|---|
| heritage/ERA-1 — Genesis | 300 | 2 | OK |
| estate/Machine — t480 | 300 | 2 | BELOW GATE |
| compliance/TOGAF ADM — alignment and gaps | 300 | 2 | OK (retried) |
`;
const sad = readFullSad(full());
const build = (o = {}) =>
  buildShortSad({ sad, source: "abc", generated: "2027-01-01T00:00:00Z", ...o });

await check("a heading the model wrote is not a chapter, and a fence is not read", () => {
  assert.deepEqual(
    sad.chapters.map((c) => c.title.split(" ")[0]),
    ["How", "Heritage", "The", "Regulatory", "Quality"]
  );
  const heritage = sad.chapters[1];
  assert.equal(heritage.diagrams.length, 1);
  assert.equal(heritage.sections[0].title, "ERA-1 — Genesis");
  assert.ok(!/EV-ITEM|References/.test(heritage.sections[0].text));
});

await check("the numbers are read from the full SAD; what is not there is left out", () => {
  const x = sadNumbers(sad);
  assert.equal(x.sessions, 40);
  assert.equal(x.objects, 2143);
  assert.equal(x.executions, 23);
  assert.deepEqual([x.controls, x.controls_met], [2, 1]);
  assert.deepEqual([x.sections, x.sections_below_gate], [3, 1]);
  assert.equal(x.systems, null);
  assert.ok(!build().md.includes("| working systems"));
});

await check("a sentence with a number or name from outside its passage is dropped", () => {
  const src = "The hub runs Neo4j on port 7687. `run.mjs` made 2143 objects in ERA-4.";
  assert.deepEqual(unsupported("It listens on 7687 and runs Neo4j.", src), []);
  assert.deepEqual(unsupported("`run.mjs` is used in ERA-4.", src), []);
  assert.deepEqual(unsupported("It holds 21 objects.", src), ["21"]);
  assert.deepEqual(unsupported("ERA-5 uses it.", src), ["ERA-5"]);
  assert.deepEqual(unsupported("It calls `stop.mjs`.", src).length > 0, true);
  assert.deepEqual(unsupported("The store is ChromaDB.", src), ["ChromaDB"]);
  const r = keepSupported("The hub runs Neo4j. It has 99 disks. It uses run.mjs.", src);
  assert.equal(r.text, "The hub runs Neo4j. It uses run.mjs.");
  assert.deepEqual(r.dropped[0].not_in_source, ["99"]);
});

await check("every text has one saved passage that stands in the full SAD", () => {
  const all = plannedTexts(sad);
  const t = all.find((x) => x.title === "Machine — t480");
  assert.equal(t.passage, "The hub runs Neo4j on port 7687. It keeps 12 backups.");
  assert.ok(t.from[0].startsWith("The Estate"));
  assert.equal(new Set(all.map((x) => x.id)).size, all.length);
});

await check("the model is asked once per text, again only when its passage changed", async () => {
  const asked = [];
  const ask = async (_, user) => {
    asked.push(user);
    return "It is the hub.\n\nIt matters.";
  };
  const one = plannedTexts(sad);
  const first = await writeTexts(one, { ask, model: "m" });
  assert.equal(asked.length, one.length);
  const again = await writeTexts(one, { ask, model: "m", saved: first });
  assert.equal(asked.length, one.length);
  assert.ok(Object.values(again).every((t) => t.reused));
  const moved = plannedTexts(readFullSad(full({ machine: "The hub sleeps." })));
  await writeTexts(moved, { ask, model: "m", saved: first });
  assert.equal(asked.length, one.length + 2); // the machine and its chapter opening
  assert.notEqual(textKey(one[0], "m"), textKey(one[0], "other"));
});

await check("a bad answer gets a second try and the better one is kept", async () => {
  const answers = ["It has 99 disks. It is the hub.", "It is the hub."];
  let i = 0;
  const t = plannedTexts(sad).filter((x) => x.title === "Machine — t480");
  const r = await writeTexts(t, { ask: async () => answers[i++], model: "m" });
  assert.equal(r[t[0].id].text, "It is the hub.");
  assert.equal(r[t[0].id].dropped.length, 0);
  const none = await writeTexts(t, {
    ask: async () => {
      throw new Error("gone");
    },
    model: "m"
  });
  assert.deepEqual(none, {});
});

await check("what changed is counted by code; a renamed planned section is not called new", () => {
  const prev = readFullSad(full({ sessions: 30, met: "PARTIAL" }));
  const d = compareSads(prev, sad);
  assert.deepEqual(
    d.numbers.find((x) => x.key === "sessions"),
    { key: "sessions", before: 30, now: 40 }
  );
  const { md } = build({ prev, prevName: "c5" });
  assert.match(md, /- work sessions read: 30 → 40/);
  assert.match(md, /- rules met: 0 → 1/);
  assert.match(md, /- 1 of 1 texts in the full SAD are word for word the same/);
  assert.ok(!md.includes("New:"));
  const planned = (t) =>
    readFullSad(
      full()
        .replace(
          "*Chapter index (inventoried, 1 sub-sections)*\n| control",
          `*Chapter index (${t}, 1 sub-sections)*\n| control`
        )
        .replaceAll("TOGAF ADM — alignment and gaps", "Other — alignment and gaps")
    );
  assert.match(build({ sad: planned("inventoried"), prev: sad }).md, /New: Other/);
  assert.ok(!build({ sad: planned("planned"), prev: sad }).md.includes("New:"));
});

await check("twelve chapters, each says where the full text is, a hole is reported", () => {
  assert.equal(CHAPTERS.length, 12);
  const { md, problems } = build();
  assert.equal((md.match(/^## \d+\. /gm) || []).length, 12);
  assert.match(md, /More in the full SAD: The Estate/);
  assert.ok(problems.some((p) => p === "chapter 10: its full chapter is missing"));
  assert.ok(problems.some((p) => p === "chapter 1: no opening text"));
  const one = build({ only: [2] }).md;
  assert.equal((one.match(/^## \d+\. /gm) || []).length, 1);
});

await check("the short SAD enters an edition only with the full one it was made from", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "t094-"));
  const ed = path.join(d, "ed");
  fs.mkdirSync(ed);
  const base = "TOGAF_EPIC_V8_SAD_binary16";
  fs.writeFileSync(path.join(d, `${base}.md`), full());
  const put = (source) => {
    fs.writeFileSync(path.join(d, `${base}_SHORT.md`), build({ source }).md);
    fs.writeFileSync(path.join(d, `${base}_SHORT.pdf`), "pdf");
    return copyShortSad(d, ed, base);
  };
  assert.equal(put("0123456789ab"), false);
  assert.deepEqual(fs.readdirSync(ed), []);
  assert.equal(put(sha12(full())), true);
  assert.deepEqual(fs.readdirSync(ed).sort(), [`${base}_SHORT.md`, `${base}_SHORT.pdf`]);
  fs.rmSync(d, { recursive: true });
});

await check(
  "the judge never takes the short SAD for the full one; the public cleaning does see it",
  () => {
    const name = "TOGAF_EPIC_V8_SAD_binary16_SHORT.md";
    assert.ok(!/^TOGAF_EPIC_V\d+_SAD_binary16\.md$/.test(name));
    assert.equal(printKind(name), "sad");
  }
);

await check("a short SAD that failed warns, it does not stop the run", () => {
  const ok = { size: 99999, mtimeMs: 2e12 };
  const gate = (extra) =>
    checkPhase("sad", {
      exitOk: true,
      ledger: [
        { ts: "2027-01-01T00:00:00Z", phase: "sad", flow: "f", exit: 0 },
        ...extra.map((e) => ({ ts: "2027-01-01T00:00:00Z", phase: "sad", ...e }))
      ],
      stat: () => ok,
      paths: { sadMd: "a", sadPdf: "b", sadFlow: "f" },
      startedMs: 0
    });
  assert.equal(gate([{ artifact: "short", ok: true }]).verdict, "pass");
  assert.equal(gate([{ artifact: "short", ok: false, error: "x" }]).verdict, "warn");
  assert.equal(gate([]).verdict, "warn");
});

console.log(`PASS longview_sad_short (${n})`);
