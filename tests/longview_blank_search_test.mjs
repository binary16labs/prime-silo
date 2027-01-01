// T-080: a blank search stops the run. Replays the C5 night: the embedding model is not loaded,
// the server answers 200 with the same rows, and the book must not be written.
//   node tests/longview_blank_search_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t080-"));
process.env.BENNY_HOME = tmp;
process.env.LONGVIEW_WORKSPACE = "t080";
process.env.BENNY_API_KEY = "test-key";
process.env.LONGVIEW_OPUS_DIR = "iterations/t080";
process.env.LONGVIEW_BOOK_METHOD = "ai_vampire_v3_3"; // T-095: the last method that drafts from search
process.env.HOME_CODE_DIR = path.join(tmp, "home_code");

const R = await import("../scripts/longview/lib/retrieve.mjs");
const { needsEmbed, probeEmbed } = await import("../scripts/longview/lib/embed_probe.mjs");
const { stateDir, workspaceDir } = await import("../scripts/longview/lib/config.mjs");
const { BOOK_MEDIA_METHOD, MEDIA_SCHEMA } = await import("../scripts/longview/lib/media.mjs");
const { hasUnwrittenSections, runOpus, sectionIsBlind } =
  await import("../scripts/longview/lib/opus.mjs");
R.setRetryWaits([0, 0]);

let pass = 0;
const check = async (name, fn) => {
  R.resetSearchMemory();
  await fn();
  pass++;
  console.log(`  ok  ${name}`);
};
let calls = [];
const serve = (fn) => {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    const [status, json] = fn(String(url), body, calls.length);
    if (status === 0) throw new Error("ECONNREFUSED");
    return { ok: status < 300, status, json: async () => json };
  };
};
const rows = (tag, n = 40) =>
  Array.from({ length: n }, (_, i) => ({ text: `${tag} ${i}`, source: `s${i}.md` }));
const blank = () => [200, { results: rows("same") }];
const healthy = (_u, b) => [200, { results: rows(b?.query) }];
const down = () => [503, { detail: "Embedding provider unavailable" }];

await check(
  "a failed search is an error, never an empty list; the server's reason is kept",
  async () => {
    serve(down);
    await assert.rejects(R.ragQuery("q", 5), (e) => {
      assert.equal(e.code, "SEARCH_UNAVAILABLE");
      assert.match(e.message, /503 \(Embedding provider unavailable\)/);
      return true;
    });
    assert.equal(calls.length, 3, "tried three times");
    serve(() => [0]);
    await assert.rejects(R.ragQuery("q", 5), /ECONNREFUSED/);
  }
);

await check(
  "one dropped call does not end a run (T-073); a refused key is not retried",
  async () => {
    serve((u, b, n) => (n === 1 ? [0] : healthy(u, b)));
    assert.equal((await R.ragQuery("q", 5)).length, 40);
    serve(() => [401, { detail: "no key" }]);
    await assert.rejects(R.ragQuery("q", 5), /401/);
    assert.equal(calls.length, 1);
  }
);

await check(
  "the same answer to three different questions stops the run, even with status 200",
  async () => {
    serve(blank);
    await R.ragQuery("one", 14);
    await R.ragQuery("two", 40);
    await assert.rejects(
      R.ragQuery("three", 10),
      /3 different questions got exactly the same answer/
    );
  }
);

await check(
  "no false alarm: one question repeated, a different answer between, a tiny library",
  async () => {
    serve(blank);
    for (let i = 0; i < 5; i++) await R.ragQuery("one", 10);
    await R.ragQuery("two", 10);
    serve(healthy);
    await R.ragQuery("other", 10);
    serve(blank);
    await R.ragQuery("three", 10);
    await R.ragQuery("four", 10);
    R.resetSearchMemory();
    serve(() => [200, { results: rows("all there is", 6) }]);
    for (const q of ["a", "b", "c", "d"]) await R.ragQuery(q, 10);
  }
);

await check("the check before writing: healthy passes, blank and empty are refused", async () => {
  serve(healthy);
  await R.assertSearchWorks();
  serve(blank);
  await assert.rejects(R.assertSearchWorks(), /same answer/);
  serve(() => [200, { results: [], message: "Knowledge base is empty" }]);
  await assert.rejects(R.assertSearchWorks(), /is empty/);
});

await check(
  "evidence keeps failing loudly: the caller sees the error, not 'no retrieved evidence'",
  async () => {
    serve(down);
    await assert.rejects(R.evidenceFor("q"), /search is not working/);
  }
);

// The records the real writer asks for before it starts, as small as they can be.
const json = (file, o) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(o));
};
json(path.join(tmp, "home_code", "manifests", "estate-ontology.json"), {
  heritage_eras: [{ era_id: "ERA-0", name: "t", date_span: "2026-01-01..present" }]
});
json(stateDir("lineage", "estate-record.json"), { schema: "longview.estate-record/1" });
json(stateDir("media", "record.json"), { schema: MEDIA_SCHEMA });
const SESSION = "0a1b2c3d";
json(stateDir("inventory.json"), [{ id: SESSION.repeat(4), ts: 1780000000000 }]);

const dir = workspaceDir("data_out", "iterations", "t080");
const outline = (sections) => ({
  parts: [1, 2, 3].map((n) => ({
    n,
    title: `P${n}`,
    chapters: [{ n, title: `C${n}`, sections: sections(n) }]
  }))
});
const put = (o) => {
  fs.mkdirSync(path.join(dir, "sections"), { recursive: true });
  fs.writeFileSync(path.join(dir, "outline.json"), JSON.stringify(o));
};

await check("A1: with a blank search the book stops before any writing or model call", async () => {
  put(outline((n) => [{ id: `p${n}s1`, title: "t", brief: "b" }]));
  for (const server of [down, blank]) {
    R.resetSearchMemory();
    serve(server);
    await assert.rejects(runOpus(), /search is not working/);
    assert.ok(
      calls.every((c) => c.url.includes("/api/rag/query")),
      "only searches were sent"
    );
    assert.deepEqual(fs.readdirSync(path.join(dir, "sections")), []);
  }
});

await check(
  "search lost halfway: the run ends at that section and nothing later is tried",
  async () => {
    serve((u, b, n) => (n <= 3 ? healthy(u, b) : down()));
    put({
      ...outline((n) => [{ id: `p${n}s1`, title: "t", brief: "b", query: `q${n}` }]),
      method: BOOK_MEDIA_METHOD
    });
    json(path.join(dir, "arcs.json"), {
      arcs: [{ title: "a", thread: "t", sids: [], projects: [] }]
    });
    await assert.rejects(runOpus(), /search is not working/);
    const asked = new Set(calls.slice(3).map((c) => c.body?.query));
    assert.equal(asked.size, 1, "only the first unwritten section searched");
    assert.deepEqual(fs.readdirSync(path.join(dir, "sections")), []);
  }
);

await check("T-085: the writer's (id) and [id] citations are counted, not lost", async () => {
  const id = SESSION;
  json(path.join(dir, "arcs.json"), {
    arcs: [{ title: "a", thread: "t", sids: [id], projects: [] }]
  });
  const draft = `### t\n\n${"The vampire was hungry and it drained the quiet hours. ".repeat(50)}\nOne (${id}). Two [${id}]. Three [longview_card_${id}.md]. Four (sid: ${id}). Five ran (sid: ${id.slice(0, 5)}`;
  serve((u, b) =>
    u.includes("/chat/")
      ? [200, { choices: [{ message: { content: draft }, finish_reason: "stop" }], usage: {} }]
      : [200, { results: rows(`longview_card_${id} ${b?.query}`) }]
  );
  R.resetSearchMemory();
  await runOpus();
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "sections", "p1s1.meta.json"), "utf8"));
  assert.deepEqual([meta.gate.cites, meta.gate.errs, meta.cited_sids], [4, [], [id]]);
  assert.ok(meta.cite_fixes >= 3);
  const md = fs.readFileSync(path.join(dir, "sections", "p1s1.md"), "utf8");
  assert.ok(md.endsWith(`Four (sid: ${id}).`), "T-086: the cut-off end is trimmed by the writer");
  fs.rmSync(path.join(dir, "sections"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sections"));
});

await check("a finished book needs no search; a chapter without planned sections does", () => {
  put(outline((n) => [{ id: `p${n}s1` }]));
  assert.equal(hasUnwrittenSections(dir), true);
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, "sections", `p${n}s1.md`), "x");
  assert.equal(hasUnwrittenSections(dir), false);
  put(outline((n) => (n === 2 ? [] : [{ id: `p${n}s1` }])));
  assert.equal(hasUnwrittenSections(dir), true);
  assert.equal(hasUnwrittenSections(path.join(dir, "nowhere")), true);
});

await check("T-084: a section record with no search source is blind; an old record is not", () => {
  const meta = (id, o) => json(path.join(dir, "sections", `${id}.meta.json`), o);
  meta("blind", { evidence_sources: [] });
  meta("fine", { evidence_sources: ["a.md"] });
  meta("old", { gate: "ok" });
  assert.deepEqual(
    ["blind", "fine", "old", "nowhere"].map((id) => sectionIsBlind(id, dir)),
    [true, false, false, false]
  );
});

await check("pipeline: opus needs the embedder, and only a real vector counts", async () => {
  assert.deepEqual(["model", "enrich", "opus", "graph", "sad", "pdf"].map(needsEmbed), [
    true,
    true,
    true,
    false,
    false,
    false
  ]);
  const agent = { embed_model: "m", embed_base: "http://127.0.0.1:1/v1", benny_api: "http://b" };
  const probe = (vec, benny, a = agent) =>
    probeEmbed(a, {
      key: "k",
      fetchFn: async (u) =>
        String(u).includes("embed-check")
          ? { ok: benny < 300, status: benny }
          : { ok: true, status: 200, json: async () => ({ data: [{ embedding: vec }] }) }
    });
  assert.equal((await probe([0.1, 0], 200)).ok, true);
  assert.equal((await probe([0, 0], 200)).ok, false);
  assert.equal((await probe([], 200)).ok, false);
  assert.equal((await probe([1], 503)).ok, false, "Benny's own search path is down");
  assert.equal((await probe([1], 404)).ok, true, "an older Benny has no check route");
  assert.equal((await probe(null, 503, { ...agent, embed_model: "" })).ok, false, "no model set");
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`longview_blank_search_test: ${pass}/${pass} ok`);
