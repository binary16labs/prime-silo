#!/usr/bin/env node
// T-057: build / check the PUBLIC LONGVIEW workspace. Counts only on stdout.
//   node scripts/longview/audience.mjs public [--from longview_v5] [--to longview_public]
//     copies the allow-listed cards (redacted; never re-mapped — derived-work rule), a public
//     inventory, the public media view; the public pipeline then builds graph → SAD → book there.
//   node scripts/longview/audience.mjs check [--workspace longview_public]
//     fail-closed scan of the public deliverables (exit 2 on any hit; kinds + line numbers only).
//   node scripts/longview/audience.mjs scrub [--workspace longview_public] [--withheld-to longview_v5] [--dry-run]
//     T-067: scrub every public deliverable, move originals to the private workspace, reprint PDFs.
//   node scripts/longview/audience.mjs prune-index [--workspace longview_public] [--dry-run]
//     T-082: withdraw sessions that are no longer public from data_in, graph, vectors and rollups
//     (moved, with a journal of every cut link in the private workspace). `public` runs it by itself.
import fs from "fs";
import os from "os";
import path from "path";
import { config, projectRoot, subprocessEnv } from "./lib/config.mjs";
import { hostRole, publicSlice, redact, redactDeep, scanPublic } from "./lib/audience.mjs";
import { publicMediaView } from "./lib/media.mjs";
import { scrubWorkspace } from "./lib/audience_scrub.mjs";
import { writeAddendum } from "./lib/edition_addendum.mjs";
import { trustedLibrary, withoutLibrary } from "./lib/vendored.mjs";
import { pruneIndex, staleFiles, withdrawnArea } from "./lib/public_index.mjs";
import { runtimeEnv, runtimePython } from "./lib/runtime_py.mjs";
import { mdToHtml, htmlToPdf } from "./lib/book_pdf.mjs";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const wsDir = (name, ...p) => path.join(config.BENNY_HOME, "workspaces", name, ...p);
const read = (p, d) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};
const write = (p, x) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof x === "string" ? x : JSON.stringify(x, null, 1));
};

/** Every session of the private workspace that is not in the public one. Refuses an empty inventory. */
const privateSidsOf = (ws, from) => {
  const all = read(wsDir(from, "longview", "inventory.json"), []).map((i) => i.id);
  if (!all.length) throw new Error(`no inventory in ${from}: private sessions cannot be checked`);
  const pub = new Set(read(wsDir(ws, "longview", "inventory.json"), []).map((i) => i.id));
  // quarantined sessions are no longer in the inventory, and are the most private of all
  const held = (read(wsDir(from, "longview", "quarantine.json"), {}) || {}).sids || [];
  return [...new Set([...all.filter((id) => !pub.has(id)), ...held])];
};

const publicIdsOf = (ws) => read(wsDir(ws, "longview", "inventory.json"), []).map((i) => i.id);
/** T-082: the graph + vector half, in the runtime python. The id list is a temp file; counts come back. */
const runPublicIndex = ({ ws, ids, journal, dryRun }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-index-"));
  const idsFile = path.join(dir, "public-ids.json");
  fs.writeFileSync(idsFile, JSON.stringify(ids));
  const runtime = path.join(projectRoot, "runtime");
  const rp = runtimePython();
  const a = [
    path.join(projectRoot, "scripts", "longview", "public_index.py"),
    ...["--workspace", ws, "--target", withdrawnArea(ws, process.env.LONGVIEW_CYCLE)],
    ...["--public-ids", idsFile, "--journal", journal]
  ];
  try {
    const r = spawnSync(rp.py, dryRun ? [...a, "--dry-run"] : a, {
      cwd: runtime,
      encoding: "utf8",
      timeout: 1800000,
      maxBuffer: 64 * 1024 * 1024,
      env: runtimeEnv(runtime, rp, subprocessEnv())
    });
    try {
      return JSON.parse((r.stdout || "").trim().split("\n").pop());
    } catch {
      return { ok: false, errors: [`no result from public_index.py (exit ${r.status})`] };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const prune = (ws, from, dryRun = false) =>
  pruneIndex({ ws, root: wsDir(ws), privateRoot: wsDir(from), dryRun, runIndex: runPublicIndex });

if (args[0] === "public") {
  const from = opt("--from", "longview_v5");
  const to = opt("--to", "longview_public");
  if (from === to) throw new Error("--from and --to must differ");
  const src = (...p) => wsDir(from, "longview", ...p);
  const dst = (...p) => wsDir(to, "longview", ...p);
  const inventory = read(src("inventory.json"), []);
  const quarantined = new Set((read(src("quarantine.json"), {}) || {}).sids || []);
  const cardFiles = fs
    .readdirSync(src("cards"))
    .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"));
  const cards = cardFiles.map((f) => read(src("cards", f), null)).filter(Boolean);
  const slice = publicSlice(inventory, cards, quarantined);
  // A rebuild replaces the public card set (a session can leave it); nothing else in the workspace is touched.
  fs.rmSync(dst("cards"), { recursive: true, force: true });
  for (const { sid, card } of slice.cards) {
    const file = cardFiles.find((f) => f.startsWith(sid)) || `${sid}.json`;
    write(dst("cards", file), card);
    const meta = read(src("cards", file.replace(/\.json$/, ".meta.json")), null);
    if (meta) write(dst("cards", file.replace(/\.json$/, ".meta.json")), redactDeep(meta));
  }
  write(dst("inventory.json"), slice.inventory);
  write(dst("quarantine.json"), {
    sids: [],
    note: "public workspace: only allow-listed sessions were copied in"
  });
  const media = read(src("media", "record.json"), null);
  let moments = 0;
  if (media) {
    const pub = publicMediaView(media, { isPublicSid: (s) => slice.sids.has(s), redact });
    moments = pub.moments.length;
    write(dst("media", "record.json"), pub);
  }
  const privateSids = inventory.map((i) => i.id).filter((id) => !slice.sids.has(id));
  write(dst("audience.json"), {
    audience: "public",
    from,
    built_at: new Date().toISOString(),
    public_sessions: slice.sids.size,
    excluded: slice.excluded,
    media_moments: moments,
    owner_scope:
      "Prime-Silo + Benny + how it was built (machine names allowed since T-068) + public_eligible AI learning; shareable, not published"
  });
  // private sids stay in the PRIVATE workspace (the check reads them from there)
  for (const f of ["manifest.yaml", ".gitignore"])
    if (fs.existsSync(wsDir(from, f)) && !fs.existsSync(wsDir(to, f)))
      fs.copyFileSync(wsDir(from, f), wsDir(to, f));
  fs.mkdirSync(wsDir(to, "data_out"), { recursive: true });
  console.log(
    JSON.stringify(
      {
        to,
        public_sessions: slice.sids.size,
        private_sessions: privateSids.length,
        excluded: slice.excluded,
        media_moments: moments,
        hosts: [...new Set(slice.inventory.map((i) => i.host))]
      },
      null,
      1
    )
  );
  // T-082: a session that left the public set must leave the search and the graph too, before anything is written
  const pruned = prune(to, from);
  console.log(JSON.stringify({ prune_index: pruned }, null, 1));
  if (!pruned.ok) process.exit(4);
} else if (args[0] === "prune-index") {
  const ws = opt("--workspace", "longview_public");
  const from = read(wsDir(ws, "longview", "audience.json"), {})?.from || "longview_v5";
  if (from === ws) throw new Error("the public workspace has no private source workspace");
  const res = prune(ws, from, args.includes("--dry-run"));
  console.log(JSON.stringify(res, null, 1));
  process.exit(res.ok ? 0 : 4);
} else if (args[0] === "check") {
  const ws = opt("--workspace", "longview_public");
  const from = read(wsDir(ws, "longview", "audience.json"), {})?.from || "longview_v5";
  const privateSids = privateSidsOf(ws, from);
  const library = trustedLibrary();
  const root = wsDir(ws, "data_out");
  const files = [];
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|html|json|txt)$/i.test(e.name)) files.push(p);
    }
  };
  walk(root);
  const hits = [];
  for (const f of files)
    for (const h of scanPublic(withoutLibrary(f, fs.readFileSync(f, "utf8"), library), privateSids))
      hits.push({ file: path.relative(root, f), ...h });
  // T-082: a private session still indexed here is a hit, even when no file prints its code
  hits.push(
    ...staleFiles(wsDir(ws), publicIdsOf(ws)).map(() => ({
      file: "(card, name withheld)",
      line: 0,
      kind: "private session still in the public search"
    }))
  );
  const kinds = {};
  for (const h of hits) kinds[h.kind] = (kinds[h.kind] || 0) + 1;
  console.log(
    JSON.stringify(
      { workspace: ws, files: files.length, hits: hits.length, kinds, first: hits.slice(0, 20) },
      null,
      1
    )
  );
  process.exit(hits.length ? 2 : 0);
} else if (args[0] === "scrub") {
  // T-067: the public output choke point (lib/audience_scrub.mjs). Originals move to the PRIVATE
  // workspace; book + SAD PDFs are printed again from the scrubbed markdown. Run `check` after it:
  // the scrub never decides "clean" itself.
  const ws = opt("--workspace", "longview_public");
  const to = opt(
    "--withheld-to",
    read(wsDir(ws, "longview", "audience.json"), {})?.from || "longview_v5"
  );
  if (to === ws) throw new Error("--withheld-to must be the private workspace, not the public one");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const print = ({ kind, md, html, pdf }) => {
    if (kind === "book") {
      fs.writeFileSync(html, mdToHtml(fs.readFileSync(md, "utf8"), { title: "The AI Vampire" }));
      return htmlToPdf(html, pdf);
    }
    const r = spawnSync(
      process.execPath,
      [path.join(repo, "runtime", "scripts", "togaf_epic_pdf.mjs"), md, pdf, "--html", html],
      {
        cwd: repo,
        encoding: "utf8",
        timeout: 900000
      }
    );
    const ok = fs.existsSync(pdf) && fs.statSync(pdf).size > 10000;
    return { ok, status: r.status };
  };
  const res = scrubWorkspace({
    root: wsDir(ws, "data_out"),
    withheldRoot: wsDir(to, "data_out", "withheld-public", stamp),
    print,
    privateSids: privateSidsOf(ws, to),
    library: trustedLibrary(),
    dryRun: args.includes("--dry-run")
  });
  console.log(
    JSON.stringify(
      { workspace: ws, withheld_to: `${to}/data_out/withheld-public/${stamp}`, ...res },
      null,
      1
    )
  );
  process.exit(res.print_failed ? 3 : 0);
} else if (args[0] === "fingerprints") {
  // T-077: record what the scrub did to each edition's files, beside MANIFEST.json. Exit 4 if any
  // change cannot be proven to be the scrub. Counts only.
  const ws = opt("--workspace", "longview_public");
  const from = opt(
    "--withheld-from",
    read(wsDir(ws, "longview", "audience.json"), {})?.from || "longview_v5"
  );
  if (from === ws) throw new Error("--withheld-from must be the private workspace");
  const root = wsDir(ws, "data_out", "iterations");
  const only = opt("--edition", null);
  const privateSids = privateSidsOf(ws, from);
  let bad = 0;
  for (const e of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
    if ((only && e !== only) || !fs.existsSync(path.join(root, e, "MANIFEST.json"))) continue;
    const r = writeAddendum({
      editionDir: path.join(root, e),
      withheldRoot: wsDir(from, "data_out", "withheld-public"),
      privateSids,
      dryRun: args.includes("--dry-run")
    });
    bad += r.unexplained.length;
    console.log(
      `${e}: ${r.same} unchanged, ${r.proven.length} proven, ${r.unexplained.length} unexplained`
    );
    for (const u of r.unexplained) console.log(`  ${u.name}: ${u.why}`);
  }
  process.exit(bad ? 4 : 0);
} else {
  console.error(
    "usage: audience.mjs public [--from ws] [--to ws] | check [--workspace ws] | scrub [--workspace ws] [--withheld-to ws] [--dry-run] | prune-index [--workspace ws] [--dry-run] | fingerprints [--workspace ws] [--withheld-from ws] [--edition name] [--dry-run]"
  );
  process.exit(2);
}
