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
process.env.LONGVIEW_BOOK_METHOD = "ai_vampire_v3_4"; // T-095: V3.5 is the challenger now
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

const FACT = Object.fromEntries(Object.entries(cards).map(([id, c]) => [id, G.cardFacts(c)]));
const uncite = (t) => t.replace(/\s*\(sid:[^)]*\)/g, "");
/** Every cited sentence of a text must be backed by its own card. */
const allBacked = (md) => {
  for (const p of md.split(/\n\s*\n/))
    for (const s of G.sentences(p))
      for (const id of G.sidsIn(s)) assert.ok(G.backed(uncite(s), cards[id]), s);
};
/** A model that does as asked: each fact in its own marked sentence, with a line in between. */
const facts = (req) => [...req.matchAll(/^\[(\d+)\] (.+) \(project: .*\)$/gm)];
const good = async (req) =>
  `The vampire waited in the quiet house. ${facts(req)
    .map((m) => `${m[2]} [${m[1]}].`)
    .join(" ")} That is how the hunger was held in check that week.`;

await check("a paragraph whose citations are all backed is not touched or sent", async () => {
  const r = await G.groundSection(`Calm words first. ${GOOD}`, {
    cardOf,
    ask: async () => assert.fail("no call")
  });
  assert.equal(r.md, `Calm words first. ${GOOD}`);
  assert.equal(r.stats.kept, 1);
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

await check("verifier P1: a number must match whole, not as part of a longer one", () => {
  const claim = "The backup script copied 2 folders to the spare drive and verified every checksum";
  assert.equal(G.backed(claim, cards[A]), false);
  assert.match(G.rewriteProblem(claim, FACT[A][0], { period: "2026-12" }), /number/);
});

await check("words spread over many lines do not back a claim: one line must", () => {
  const spread = "Photos and a laptop copied to folders, a nightly weekend, a restore letter";
  assert.ok(G.covered(spread, G.cardText(cards[A])) > 0.5);
  assert.equal(G.backed(spread, cards[A]), false);
});

await check("a sentence that adds a number, name, cause, citation or story is refused", () => {
  const line = cards[A].outcomes[0];
  const why = (t) => G.rewriteProblem(t, line, cards[A]);
  assert.equal(
    why("The agent's backup script copied 42 folders and verified every checksum."),
    null
  );
  assert.match(why("The backup script copied 99 folders and verified every checksum."), /number/);
  assert.match(
    why("The backup script that Alice wrote copied 42 folders and verified them."),
    /name/
  );
  assert.match(
    why("The backup script copied 42 folders and verified every checksum because it was late."),
    /cause/
  );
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
});

await check("verifier P4: a number from ANOTHER line of the same card is refused", () => {
  const card = {
    outcomes: [cards[A].outcomes[0]],
    decisions: ["The service now listens on port 9999 only"]
  };
  assert.match(
    G.rewriteProblem(
      "The backup script copied 42 folders to the spare drive on port 9999.",
      card.outcomes[0],
      card
    ),
    /number/
  );
});

await check(
  "the section keeps its sessions, and each fact goes where the text talks about it",
  () => {
    const md = [
      `The outline of the book grew strange and wild over the eras (sid: ${A}).`,
      `Folders and drives and checksums sang in the dark (sid: ${B}).`
    ].join("\n\n");
    const p = G.planSection(md, cardOf);
    assert.deepEqual(
      p.jobs.map((j) => j.facts.map((f) => f.sid)),
      [[B], [A]]
    );
  }
);

await check(
  "a good answer: every fact told, cited and backed; the argument is the model's",
  async () => {
    const md = `### T\n\nEverything changed at once (sid: ${A}) and nobody noticed (sid: ${B}).`;
    const r = await G.groundSection(md, { cardOf, ask: good });
    assert.deepEqual(G.sidsIn(r.md).sort(), [A, B]);
    assert.deepEqual([r.stats.rewritten, r.stats.quoted, r.stats.retried], [2, 0, 0]);
    assert.match(r.md, /^### T\n\nThe vampire waited/);
    assert.doesNotMatch(r.md, /nobody noticed|\[\d\]/);
    allBacked(r.md);
  }
);

await check(
  "two asks at most; what is still wrong is quoted from the card, never shipped",
  async () => {
    const asked = [];
    const lies = async (req) => {
      asked.push(req);
      return "The sky fell on 900 people that day [1]. Then 77 dragons came over the hill.";
    };
    const r = await G.groundSection(BAD, { cardOf, ask: lies });
    assert.equal(asked.length, 3, "two tries, then one plain ask for the facts");
    assert.match(asked[1], /FIX THESE PROBLEMS/);
    assert.deepEqual([r.stats.rewritten, r.stats.quoted], [0, 1]);
    assert.doesNotMatch(r.md, /900|77|revenue/);
    allBacked(r.md);
  }
);

await check(
  "a fact the model leaves out is quoted; a fact told twice or two in one is refused",
  async () => {
    const md = `Everything changed at once (sid: ${A}) and nobody noticed (sid: ${B}).`;
    const r = await G.groundSection(md, {
      cardOf,
      ask: async () => "The house was quiet that night."
    });
    assert.deepEqual(G.sidsIn(r.md).sort(), [A, B]);
    assert.equal(r.stats.quoted, 2);
    const job = G.planSection(BAD, cardOf).jobs[0];
    const l = job.facts[0].line;
    assert.match(G.readAnswer(`${l} [1]. ${l} [1].`, job).problems.join(), /twice/);
    assert.match(G.readAnswer(`${l} [1] and more [2].`, job).problems.join(), /two facts/);
  }
);

await check(
  "a fact told wrongly gets one plain sentence before it is quoted; a bad one is not used",
  async () => {
    const ask = (line) => async (req, attempt) =>
      attempt === "facts"
        ? `[1] ${line}`
        : "The sky fell on everyone that day [1]. The house was still.";
    const plain = "The agent's backup script copied 42 folders and verified every checksum.";
    const r = await G.groundSection(BAD, { cardOf, ask: ask(plain) });
    assert.deepEqual([r.stats.rewritten, r.stats.quoted], [1, 0]);
    allBacked(r.md);
    const bad = await G.groundSection(BAD, {
      cardOf,
      ask: ask("The backup copied 900 folders and verified them all.")
    });
    assert.deepEqual([bad.stats.rewritten, bad.stats.quoted], [0, 1]);
  }
);

await check(
  "a session cited nowhere else stays; another may give way to one the search found",
  () => {
    const md = `Five eras of the home estate and an outline, all in one book (sid: ${A}).`;
    const pick = (o) => G.planSection(md, cardOf, o).jobs.flatMap((j) => j.facts.map((f) => f.sid));
    assert.deepEqual(pick({ found: [B], must: new Set() }), [B]);
    assert.ok(pick({ found: [B], must: new Set([A]) }).includes(A));
    assert.ok(pick({ found: [B], must: new Set(), oneOf: [A] }).includes(A), "the arc stays cited");
  }
);

await check("a session that must stay does not push out the source a paragraph is about", () => {
  const card = (line) => ({ outcomes: [line] });
  const by = {
    aaaaaaaa: card("Connected the OpenCode editor to a local Ollama model as a custom provider"),
    bbbbbbbb: card("Restarted the agent server after the project embeddings were updated")
  };
  // the 12-30 shape: the staying session suits the first paragraph better than its own
  const swap =
    "Connecting OpenCode with Ollama felt like giving our memory store some first real source of data, " +
    "yet every variable and address was still mapped by hand on the server (sid: aaaaaaaa).\n\n" +
    "Something else entirely happened that quiet evening (sid: bbbbbbbb).";
  const p = G.planSection(swap, (x) => by[x], { must: new Set(["bbbbbbbb"]) });
  assert.equal(p.jobs[0].facts[0].sid, "aaaaaaaa");
  assert.ok(p.jobs.some((j) => j.facts.some((f) => f.sid === "bbbbbbbb")));
  // "None; ..." in a card means there is nothing to tell
  const none = {
    outcomes: ["Copied the folders to the spare drive"],
    failures: ["None; all parts were built"]
  };
  assert.deepEqual(G.cardFacts(none), ["Copied the folders to the spare drive"]);
});

await check("loose notes are told only when the card has nothing better", () => {
  const note = "Maybe look at the backup folders and drives again some day";
  const near = `Perhaps the 3 backup folders and drives deserve a look some day (sid: ${A}).`;
  const of = (card) => G.planSection(near, () => card).jobs[0].facts.map((f) => f.line);
  assert.ok(!of({ ...cards[A], open_threads: [note] }).includes(note));
  assert.deepEqual(of({ project: "x", open_threads: [note] }), [note]);
});

await check("an empty answer: the old uncited sentences stay, the facts are quoted", async () => {
  const r = await G.groundSection(`A calm start to the day. ${BAD}`, {
    cardOf,
    ask: async () => ""
  });
  assert.match(r.md, /^A calm start to the day\. /);
  assert.equal(r.stats.quoted, 1);
  allBacked(r.md);
});

await check("headings, lists, tables, code and uncited prose are left alone", async () => {
  const md = [
    "### Title",
    "No citation here. It stays.",
    "- a list item",
    "```mermaid\nA --> B\n```",
    BAD
  ].join("\n\n");
  const r = await G.groundSection(md, { cardOf, ask: good });
  assert.ok(r.md.startsWith(md.split("\n\n").slice(0, 4).join("\n\n")));
});

await check("a session without a card loses its citation; nothing is invented for it", async () => {
  const md = `Something vague happened there once (sid: cccccccc) and once more (sid: ${A}).`;
  const r = await G.groundSection(md, { cardOf, ask: good });
  assert.equal(r.stats.removed, 1);
  assert.deepEqual(G.sidsIn(r.md), [A]);
});

await check(
  "the theme is asked for, and kept without a citation when the model drops it",
  async () => {
    const md = `The vampire fed on attention (sid: ${A}).`;
    const dull = async (req) => `${facts(req)[0][2]} [1]. ${"It was a plain day. ".repeat(3)}`;
    const r = await G.groundSection(md, { cardOf, ask: dull, mustKeep: /vampir/i });
    assert.equal(r.stats.retried, 1);
    assert.match(r.md, /^The vampire fed on attention\. /);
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
  const content = await good(user);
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
      assert.match(md, /The vampire waited/);
      allBacked(md);
      assert.doesNotMatch(md, /revenue/);
      assert.deepEqual(meta.cited_sids, [A]);
      assert.deepEqual(meta.evidence_sources, ["x.md"], "the evidence record is the champion's");
      assert.equal(meta.seed, "iterations/v33");
      assert.ok(meta.grounding.rewritten >= 1);
      assert.equal(meta.grounding.quoted, 0);
    }
    assert.ok(
      sent.every((u) => !u.includes("/api/rag/query")),
      "grounding needs no search"
    );
    assert.ok(fs.existsSync(path.join(out, "THE-AI-VAMPIRE.md")));
  }
);

await check("the last section that cites a session never gives it away", async () => {
  for (const n of [1, 2, 3]) {
    const f = path.join(seed, "sections", `p${n}s1.meta.json`);
    const m = JSON.parse(fs.readFileSync(f, "utf8"));
    fs.writeFileSync(f, JSON.stringify({ ...m, evidence_sources: [`longview_card_${B}.md`] }));
    fs.writeFileSync(
      f.replace(".meta.json", ".md"),
      `### T\n\nThe vampire read five eras of the home estate in the book outline (sid: ${A}).`
    );
    for (const x of [".md", ".meta.json"]) fs.rmSync(path.join(out, "sections", `p${n}s1${x}`));
  }
  await runOpus();
  const now = [1, 2, 3].map((n) =>
    G.sidsIn(fs.readFileSync(path.join(out, "sections", `p${n}s1.md`), "utf8"))
  );
  assert.deepEqual(now.slice(0, 2), [[B], [B]]);
  assert.ok(now[2].includes(A), "beside the best fit, the last citation of A stays");
});

await check("a rerun resumes: finished sections are not sent to the model again", async () => {
  fs.rmSync(path.join(out, "sections", "p2s1.md"));
  sent = [];
  await runOpus();
  assert.equal(sent.length, 1);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`longview_citation_grounding_test: ${pass}/${pass} ok`);
