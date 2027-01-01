// Used by longview_fact_book_test.mjs: a tiny workspace, a pretend model, and the real book runner.
import fs from "node:fs";
import path from "node:path";

const home = process.argv[2];
const put = (p, v) => {
  const f = path.join(home, p);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v));
};
process.env.HOME_CODE_DIR = path.join(home, "hc");
put("hc/manifests/estate-ontology.json", {
  heritage_eras: [
    { era_id: "ERA-3", title: "Three", name: "Three", date_span: "2026-05-01..2026-06-30" }
  ]
});
const sid = (i) => `${String(i).repeat(4)}abcd-0000-4000-8000-000000000000`;
const ws = "workspaces/ws/longview";
const sessions = [1, 2, 3, 4, 5, 6];
put(
  `${ws}/inventory.json`,
  sessions.map((i) => ({ session_id: sid(i), id: sid(i), sid: sid(i), ts: "2026-05-10T00:00:00Z" }))
);
put(`${ws}/quarantine.json`, { sids: [sid(3)] }); // the plan would choose it
for (const i of sessions) put(`${ws}/cards/${sid(i)}.json`, { session_id: sid(i) });
const kinds = ["intent", "failure", "decision", "outcome", "outcome"];
const facts = sessions.flatMap((i) =>
  kinds.map((kind, k) => ({
    id: `f${i}${k}`,
    sid: sid(i),
    kind,
    n: k,
    era: "ERA-3",
    date: `2026-05-1${i}`,
    machine: "t480",
    project: "silo",
    text: `The worker number ${i}${k} wrote report ${i}${k}.json into the shared folder.`
  }))
);
// enough facts to be a real era, all from a session that tells nothing else
for (let k = 5; k < 40; k++) facts.push({ ...facts[0], id: `x${k}`, n: k, text: `Filler ${k}.` });
put(`${ws}/layers/facts.jsonl`, facts.map((f) => JSON.stringify(f)).join("\n"));
put(`${ws}/layers/tissue-ERA-3.json`, {
  groups: sessions.map((i) => ({
    id: `g${i}`,
    type: "session",
    facts: kinds.map((_, k) => `f${i}${k}`),
    sessions: [sid(i)],
    projects: ["silo"],
    about: ["worker", "report", "folder"],
    from: `2026-05-1${i}`,
    to: `2026-05-1${i}`,
    hold: 0.5
  }))
});
put(`${ws}/lineage/estate-record.json`, {
  schema: "longview.estate-record/1",
  records: {},
  genesis: {}
});
const { MEDIA_SCHEMA } = await import("../../scripts/longview/lib/media.mjs");
put(`${ws}/media/record.json`, { schema: MEDIA_SCHEMA, buckets: {}, moments: [] });

let calls = 0;
globalThis.fetch = async (url, o) => {
  if (!/chat\/completions$/.test(String(url))) throw new Error(`the test reaches for ${url}`);
  calls++;
  const user = JSON.parse(o.body).messages.at(-1).content;
  const told = [...user.matchAll(/^\[(\d+)\] [^:]*: (.+)\.$/gm)].map((m) => `${m[2]} [${m[1]}].`);
  const own =
    "A vampire waits at the edge of every long job, and it feeds on whatever attention is left over when nobody is counting the cost of one more step. ";
  const content = [
    user.includes("CHAPTER:") ? "CHAPTER: A Name" : "",
    `### Story ${calls}`,
    "",
    ...told.map((t) => `${t} ${own.repeat(3)}`),
    ""
  ].join("\n\n");
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }
    }),
    { status: 200 }
  );
};
const log = console.log;
console.log = (...a) => console.error(...a);
const { runOpus } = await import("../../scripts/longview/lib/opus.mjs");
await runOpus();
const first = calls;
await runOpus();
const dir = path.join(home, "workspaces/ws/data_out/trial");
const outline = JSON.parse(fs.readFileSync(path.join(dir, "outline.json"), "utf8"));
const all = outline.parts.flatMap((p) => p.chapters.flatMap((c) => c.sections));
const book = fs.readFileSync(path.join(dir, "THE-AI-VAMPIRE.md"), "utf8");
const meta = all.map((s) =>
  JSON.parse(fs.readFileSync(path.join(dir, "sections", `${s.id}.meta.json`), "utf8"))
);
log(
  JSON.stringify({
    first,
    again: calls - first,
    titles: all.every((s) => /^Story \d$/.test(s.title) && book.includes(`### ${s.title}`)),
    chapter: outline.parts[0].chapters[0].title,
    quarantined: (book.match(/worker number 3\d/g) || []).length,
    records: meta.filter(
      (m) => m.cited_sids.length && m.evidence_sources.length && m.gate.errs.length === 0
    ).length
  })
);
