#!/usr/bin/env node
// T-094: write the short SAD from the finished full one.
//   node scripts/longview/sad_short.mjs [--no-model] [--no-pdf] [--only 2,4,9] [--full a.md] [--out b.md] [--prev c.md|none]
// Texts whose passage did not change are reused. Exit 1 when the document has a hole or does not print.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { config, workspaceDir } from "./lib/config.mjs";
import { chat } from "./lib/llm.mjs";
import { sadForLookup } from "./lib/edition.mjs";
import {
  buildShortSad,
  plannedTexts,
  readFullSad,
  sha12,
  shortName,
  writeTexts
} from "./lib/sad_short.mjs";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(`--${f}`);
const opt = (f) => (has(f) ? argv[argv.indexOf(`--${f}`) + 1] : null);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { base } = sadForLookup();
const dataOut = workspaceDir("data_out");
const fullPath = opt("full") || path.join(dataOut, `${base}.md`);
const outPath = opt("out") || path.join(path.dirname(fullPath), `${shortName(base)}.md`);
const fail = (why) => {
  console.error(`[sad-short] ${why}`);
  process.exit(1);
};
if (!fs.existsSync(fullPath)) fail(`no full SAD at ${fullPath}`);
if (path.resolve(outPath) === path.resolve(fullPath)) fail("--out is the full SAD itself");

/** The newest champion edition whose full SAD is not the one we are reading. */
function previousSad(full) {
  const dir = path.join(dataOut, "iterations");
  const all = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((d) => !/challenger/.test(d))
    .map((d) => {
      const md = path.join(dir, d, `${base}.md`);
      let at = "";
      try {
        at =
          JSON.parse(fs.readFileSync(path.join(dir, d, "MANIFEST.json"), "utf8")).generated || "";
      } catch {
        /* no manifest: cannot be placed in time */
      }
      return { name: d, md, at };
    })
    .filter((e) => e.at && fs.existsSync(e.md))
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  const made = /\*Generated (\S+)/.exec(full)?.[1];
  return all.find((e) => /\*Generated (\S+)/.exec(fs.readFileSync(e.md, "utf8"))?.[1] !== made);
}

const full = fs.readFileSync(fullPath, "utf8");
const sad = readFullSad(full);
const p = opt("prev");
const prev =
  p === "none"
    ? null
    : p
      ? { name: path.basename(path.dirname(path.resolve(p))), md: p }
      : previousSad(full);
const only = opt("only")?.split(",").map(Number) || null;
const planned = plannedTexts(sad).filter((t) => !only || only.includes(t.chapter));

// What each text was written from: the blind check reads this file, and the next run reuses it.
const statePath = outPath.replace(/\.md$/, ".evidence.json");
let saved = {};
try {
  saved = JSON.parse(fs.readFileSync(statePath, "utf8")).texts || {};
} catch {
  /* first short SAD here */
}
const write = (texts) =>
  fs.writeFileSync(
    statePath,
    JSON.stringify({ schema: "longview.sad-short/1", full_sha: sha12(full), texts }, null, 1)
  );
const started = Date.now();
const texts = has("no-model")
  ? saved
  : await writeTexts(planned, {
      model: config.LONGVIEW_MODEL,
      saved,
      log: console.log,
      save: (done) => write({ ...saved, ...done }),
      ask: async (system, user) => (await chat({ system, user, maxTokens: 700 })).content
    });
if (!has("no-model")) write(only ? { ...saved, ...texts } : texts);

const { md, problems, numbers } = buildShortSad({
  sad,
  prev: prev ? readFullSad(fs.readFileSync(prev.md, "utf8")) : null,
  prevName: prev?.name,
  texts,
  only,
  source: sha12(full),
  generated: new Date().toISOString()
});
fs.writeFileSync(outPath, md);
const holes = has("no-model") ? problems.filter((x) => !/no opening text/.test(x)) : problems;
const result = {
  ok: !holes.length,
  out: outPath,
  words: md.split(/\s+/).length,
  texts: planned.length,
  written: Object.values(texts).filter((t) => !t.reused).length,
  dropped: Object.values(texts).reduce((a, t) => a + (t.dropped?.length || 0), 0),
  minutes: +((Date.now() - started) / 60000).toFixed(1),
  previous: prev?.name || null,
  problems: holes,
  numbers
};
if (!has("no-pdf")) {
  const r = spawnSync(
    process.execPath,
    [
      path.join(repo, "runtime", "scripts", "togaf_epic_pdf.mjs"),
      outPath,
      outPath.replace(/\.md$/, ".pdf")
    ],
    { encoding: "utf8", timeout: 600000, maxBuffer: 16 * 1024 * 1024 }
  );
  try {
    const v = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    result.pdf = { ok: v.ok, diagrams: v.mermaid_blocks, errors: v.svg_errors, bytes: v.pdf_bytes };
    const pdf = fs.readFileSync(outPath.replace(/\.md$/, ".pdf"), "latin1");
    result.pdf.pages = (pdf.match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
  } catch {
    result.pdf = { ok: false, error: (r.stderr || r.stdout || "").slice(-200) };
  }
  result.ok &&= !!result.pdf.ok;
}
console.log(JSON.stringify(result, null, 1));
process.exit(result.ok ? 0 : 1);
