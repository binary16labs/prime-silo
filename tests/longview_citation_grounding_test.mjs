// T-070 (C6-B): a cited sentence says what the cited session's card says.
//   node tests/longview_citation_grounding_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t070-"));
process.env.BENNY_HOME = tmp;
process.env.LONGVIEW_WORKSPACE = "t070";
process.env.BENNY_API_KEY = "test-key";
process.env.LONGVIEW_OPUS_DIR = "iterations/v34";
process.env.LONGVIEW_BOOK_SEED_DIR = "iterations/v33";
process.env.LONGVIEW_EDITION_ROLE = "challenger";
process.env.HOME_CODE_DIR = path.join(tmp, "home_code");
process.env.LONGVIEW_LLM_RETRIES = "1";

const G = await import("../scripts/longview/lib/citation_grounding.mjs");
const { stateDir, workspaceDir } = await import("../scripts/longview/lib/config.mjs");
const { MEDIA_SCHEMA, BOOK_MEDIA_METHOD } = await import("../scripts/longview/lib/media.mjs");
const { methodFor } = await import("../scripts/longview/lib/edition.mjs");
const { runOpus } = await import("../scripts/longview/lib/opus.mjs");

let pass = 0;
const check = async (name, fn) => {
  await fn();
  pass++;
  console.log(`  ok  ${name}`);
};

const A = "aaaaaaaa",
  B = "bbbbbbbb";
const cards = {
  [A]: {
    project: "silo",
    intent: "Give the family photos a second home that survives a stolen laptop",
    outcomes: [
      "The backup script copied 42 folders to the spare drive and verified every checksum"
    ],
    decisions: ["Keep the nightly backup window at two hours instead of moving it to the weekend"],
    failures: ["The first restore test failed because the drive letter had changed overnight"]
  },
  [B]: {
    project: "book",
    outcomes: ["The book outline was rebuilt around five eras of the home estate"]
  }
};
const cardOf = (sid) => cards[sid] || null;
const GOOD = `The backup script copied 42 folders to the spare drive and checked every checksum (sid: ${A}).`;
const BAD = `The engineer felt the whole company tremble as revenue collapsed (sid: ${A}).`;

await check("A2: a supported claim is kept as it is; an unsupported one becomes a job", () => {
  const p = G.planSection(`${GOOD} ${BAD}`, cardOf);
  assert.equal(p.kept, 1);
  assert.equal(p.jobs.length, 1);
  assert.match(p.jobs[0].claim, /revenue collapsed/);
  assert.ok(G.renderSection(p, new Map()).md.startsWith(GOOD));
});

await check(
  "a claim is backed by its OWN card only, and never with a number the card lacks",
  () => {
    const claim = "The backup script copied 42 folders to the spare drive";
    assert.equal(G.backed(claim, cards[A]), true);
    assert.equal(G.backed(claim, cards[B]), false);
    assert.equal(G.backed(claim.replace("42", "77"), cards[A]), false);
    assert.equal(G.backed(`${claim} with sync_all.py`, cards[A]), false);
  }
);

await check("words spread over many lines do not back a claim: one line must", () => {
  const spread = "Photos and a laptop copied to folders, a nightly weekend, a restore letter";
  assert.ok(G.covered(spread, G.cardText(cards[A])) > 0.5);
  assert.equal(G.backed(spread, cards[A]), false);
});

await check(
  "a rewrite that adds a number, a citation, a second sentence or a story is refused",
  () => {
    const line = cards[A].outcomes[0];
    const why = (t) => G.rewriteProblem(t, line, cards[A]);
    assert.equal(
      why("The agent's backup script copied 42 folders and verified every checksum."),
      null
    );
    assert.match(why("The backup script copied 99 folders and verified every checksum."), /number/);
    assert.match(
      why(`The backup script copied 42 folders and verified them (sid: ${B}).`),
      /citation/
    );
    assert.match(
      why("The backup script copied 42 folders. Every checksum was verified."),
      /more than/
    );
    assert.match(
      why("The engineer trembled while the backup dreamed of colder and darker winters."),
      /beyond/
    );
    assert.match(why("Backup done."), /short/);
  }
);

await check(
  "two sessions in one sentence become one sentence each, with their own facts",
  async () => {
    const md = `Everything everywhere changed at once (sid: ${A}) and nobody noticed (sid: ${B}).`;
    const r = await G.groundSection(md, { cardOf, ask: async () => "" });
    const s = G.sentences(r.md);
    assert.deepEqual(s.map(G.sidsIn), [[A], [B]]);
    for (const x of s) assert.ok(G.backed(x.replace(/\(sid:[^)]*\)/g, ""), cards[G.sidsIn(x)[0]]));
  }
);

await check(
  "the model gets two tries; what stays wrong is quoted from the card, never shipped",
  async () => {
    let asks = 0;
    const lies = async (req) => {
      asks++;
      return [...req.matchAll(/^(\d+)\.$/gm)]
        .map((m) => `${m[1]}. The sky fell on 900 people.`)
        .join("\n");
    };
    const r = await G.groundSection(BAD, { cardOf, ask: lies });
    assert.equal(asks, 2);
    assert.equal(r.stats.quoted, 1);
    assert.doesNotMatch(r.md, /900|revenue/);
    assert.ok(G.backed(r.md.replace(/\(sid:[^)]*\)/g, ""), cards[A]));
  }
);

await check(
  "headings, lists, tables, code and uncited prose are left alone; other citations stay",
  async () => {
    const md = [
      "### Title",
      "No citation here. It stays.",
      "- a list item",
      "```mermaid\nA --> B\n```",
      `The grid sang of (concept: Backup) forever (sid: ${A}).`
    ].join("\n\n");
    const r = await G.groundSection(md, { cardOf, ask: async () => "" });
    assert.ok(r.md.startsWith(md.split("\n\n").slice(0, 4).join("\n\n")));
    assert.match(r.md, /\(concept: Backup\) \(sid: aaaaaaaa\)\.$/);
  }
);

await check("a session without a card loses its citation; nothing is invented for it", async () => {
  const r = await G.groundSection(`Something vague happened there once (sid: cccccccc).`, {
    cardOf,
    ask: async () => "1. Something."
  });
  assert.equal(r.stats.removed, 1);
  assert.doesNotMatch(r.md, /cccccccc/);
});

await check(
  "a theme sentence can stay, but only without its citation and without numbers",
  async () => {
    const md = `The vampire fed on 12 tokens (sid: ${A}). The vampire fed on attention (sid: ${A}).`;
    const r = await G.groundSection(md, { cardOf, ask: async () => "", keepProse: () => true });
    const alt = r.withProse();
    assert.equal(alt.stats.uncited, 1);
    assert.match(alt.md, /The vampire fed on attention\. /);
    assert.doesNotMatch(alt.md, /12 tokens/);
  }
);

// ---- the whole book, with a fake model ----
const json = (file, o) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof o === "string" ? o : JSON.stringify(o));
};
json(path.join(tmp, "home_code", "manifests", "estate-ontology.json"), {
  heritage_eras: [{ era_id: "ERA-0", name: "t", date_span: "2026-01-01..present" }]
});
json(stateDir("lineage", "estate-record.json"), { schema: "longview.estate-record/1" });
json(stateDir("media", "record.json"), { schema: MEDIA_SCHEMA });
json(
  stateDir("inventory.json"),
  [A, B].map((id) => ({ id: id.repeat(4), ts: 1780000000000 }))
);
for (const id of [A, B]) json(stateDir("cards", `${id.repeat(4)}.json`), cards[id]);
const seed = workspaceDir("data_out", "iterations", "v33");
const out = workspaceDir("data_out", "iterations", "v34");
json(path.join(seed, "outline.json"), {
  title: "T",
  method: BOOK_MEDIA_METHOD,
  parts: [1, 2, 3].map((n) => ({
    n,
    title: `P${n}`,
    era: null,
    genesis: n === 1,
    chapters: [{ n, title: `C${n}`, sections: [{ id: `p${n}s1`, title: "t" }] }]
  }))
});
json(path.join(seed, "arcs.json"), { arcs: [] });
const seedText = `### T\n\nThe vampire was hungry. ${BAD} ${GOOD}`;
const writeSeed = (n) => {
  json(path.join(seed, "sections", `p${n}s1.md`), seedText);
  json(path.join(seed, "sections", `p${n}s1.meta.json`), {
    id: `p${n}s1`,
    evidence_sources: ["x.md"],
    arcs: [],
    arc_sids: [],
    cited_sids: [A]
  });
};
let sent = [];
globalThis.fetch = async (url, init) => {
  sent.push(String(url));
  const user = JSON.parse(init.body).messages.at(-1).content;
  const content = [...user.matchAll(/^(\d+)\.$/gm)]
    .map((m) => `${m[1]}. The engineer chose to keep the nightly backup window at two hours.`)
    .join("\n");
  const body = { choices: [{ message: { content }, finish_reason: "stop" }], usage: {} };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};

await check("V3.4 is the registered book challenger; the SAD has none", () => {
  assert.equal(methodFor("book", "challenger").id, G.BOOK_GROUNDED_METHOD);
  assert.throws(() => methodFor("sad", "challenger"), /no challenger method for sad/);
});

await check("an unfinished champion book is refused before the model is called", async () => {
  writeSeed(1);
  await assert.rejects(runOpus(), /is not finished/);
  assert.equal(sent.length, 0);
  assert.equal(fs.existsSync(path.join(out, "sections")), false);
});

await check(
  "the book: champion untouched, same sessions cited, every citation backed",
  async () => {
    writeSeed(2);
    writeSeed(3);
    await runOpus();
    for (const n of [1, 2, 3]) {
      const md = fs.readFileSync(path.join(out, "sections", `p${n}s1.md`), "utf8");
      const meta = JSON.parse(fs.readFileSync(path.join(out, "sections", `p${n}s1.meta.json`)));
      assert.equal(fs.readFileSync(path.join(seed, "sections", `p${n}s1.md`), "utf8"), seedText);
      assert.match(md, /The engineer chose to keep the nightly backup window/);
      assert.equal(md.match(/42 folders/g).length, 1, "a fact already told is not told twice");
      assert.doesNotMatch(md, /revenue/);
      assert.deepEqual(meta.cited_sids, [A]);
      assert.deepEqual(meta.evidence_sources, ["x.md"], "the evidence record is the champion's");
      assert.equal(meta.seed, "iterations/v33");
      assert.deepEqual([meta.grounding.kept, meta.grounding.rewritten], [1, 1]);
    }
    assert.ok(
      sent.every((u) => !u.includes("/api/rag/query")),
      "grounding needs no search"
    );
    assert.ok(fs.existsSync(path.join(out, "THE-AI-VAMPIRE.md")));
  }
);

await check("a rerun resumes: finished sections are not sent to the model again", async () => {
  fs.rmSync(path.join(out, "sections", "p2s1.md"));
  sent = [];
  await runOpus();
  assert.equal(sent.length, 1);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`longview_citation_grounding_test: ${pass}/${pass} ok`);
