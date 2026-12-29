// T-067 (2026-12-26) — the PUBLIC output choke point.
//
// C4: the fail-closed public check withheld the public edition — 1042 hits in 92 of 601 files. The cards
// were clean (redacted at the slice); the leaks came from everything else that writes into a public
// deliverable: the signed era outline and opus prompt name the machines (the signed judge's B3/S3 count
// those mentions), the SAD reads addresses and paths from the code scan and pipeline state, and the model
// repeats what its sources say. Fixing each writer is a class of fixes that never ends; this module is
// ONE seam every public deliverable passes before it is handed over:
//
//   1. every text file under the public data_out is scrubbed (machine names → roles only while audience.mjs forbids them; addresses / paths /
//      emails / user folder → placeholders, private topics → "[private topic]");
//   2. the original of every changed file is MOVED to the private workspace (withheld-public/<stamp>/),
//      never deleted, and never left in the public workspace;
//   3. every book / SAD PDF is printed again from its scrubbed markdown (the old PDF and HTML are moved
//      with the originals) — a PDF printed from leaky text is never left behind;
//   4. the caller then runs the unchanged fail-closed check: the scrub never decides "clean" itself.
//
// Counts only on stdout (R31): no file content, no hit text.
import fs from "fs";
import path from "path";
import { MACHINE_RULES, PUBLIC_FORBIDDEN, privateSidPattern, scanPublic } from "./audience.mjs";
import { withoutLibrary } from "./vendored.mjs";

// Same targets as REDACTIONS in audience.mjs, but path matches stop at markup (<, >) and markdown
// emphasis (*) so a scrub never swallows a closing tag or a mermaid label.
const SCRUB = [
  // paths first: a machine name inside a path must not split the path match
  [/\b[A-Za-z]:\\[^\s"'`|)\]<>*]*/g, "[path]"],
  [/\/(?:c|d|f)\/[^\s"'`|)\]<>*]*/gi, "[path]"],
  [/\\\\[A-Za-z0-9.-]+\\[^\s"'`|)\]<>*]*/g, "[path]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[address]"],
  // T-068: machine names follow the one switch in audience.mjs (allowed in public since 2026-12-27)
  ...MACHINE_RULES,
  [/\bnsdha\b/gi, "[user]"],
  [/\btailscale\b/gi, "the private network"],
  [/\btailnet\b/gi, "the private network"],
  [new RegExp(PUBLIC_FORBIDDEN.source, "gi"), "[private topic]"]
];

/** `sids`: the pattern from privateSidPattern(ids, "gi") (T-081), or null. */
export function scrubText(s, sids = null) {
  let out = String(s);
  if (sids) out = out.replace(sids, "[private session]");
  for (const [re, to] of SCRUB) out = out.replace(re, to);
  return out;
}

export function scrubDeep(x, sids = null) {
  if (typeof x === "string") return scrubText(x, sids);
  if (Array.isArray(x)) return x.map((v) => scrubDeep(v, sids));
  if (x && typeof x === "object")
    return Object.fromEntries(
      Object.entries(x).map(([k, v]) => [scrubText(k, sids), scrubDeep(v, sids)])
    );
  return x;
}

/** Scrub one file body by type. JSON is parsed and rebuilt so an escaped path can never break it. */
export function scrubBody(name, body, privateSids = []) {
  const sids = privateSidPattern(privateSids, "gi");
  if (/\.json$/i.test(name)) {
    try {
      const j = JSON.parse(body);
      const k = scrubDeep(j, sids);
      // untouched JSON keeps its bytes (no reformat, no needless move)
      return JSON.stringify(k) === JSON.stringify(j) ? body : JSON.stringify(k, null, 1);
    } catch {
      /* not valid JSON (partial write) — fall through to text */
    }
  }
  return scrubText(body, sids);
}

const TEXT = /\.(md|html|json|txt)$/i;
// The deliverables printed to PDF, and how: book = book_pdf (md → html → pdf), sad = togaf_epic_pdf.
export const printKind = (name) =>
  name === "THE-AI-VAMPIRE.md"
    ? "book"
    : /^TOGAF_EPIC_V\d+_SAD_.*\.md$/.test(name) && !name.endsWith(".raw.md")
      ? "sad"
      : null;

function walk(d, files = []) {
  for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, files);
    else files.push(p);
  }
  return files;
}

function moveAside(file, root, withheldRoot) {
  const dst = path.join(withheldRoot, path.relative(root, file));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(file, dst);
  return dst;
}

/**
 * Scrub a public data_out in place. `print({kind, md, html, pdf})` reprints one deliverable and returns
 * {ok, bytes}; it is injected so tests run without a browser. Returns counts only.
 */
export function scrubWorkspace({
  root,
  withheldRoot,
  print,
  dryRun = false,
  privateSids = [],
  library = null
}) {
  const [w, r] = [path.resolve(withheldRoot), path.resolve(root)];
  // equal, inside, or a parent of the public tree: all refused (antigravity minor, T-067 verify)
  if (w === r || w.startsWith(r + path.sep) || r.startsWith(w + path.sep))
    throw new Error("withheld originals must live OUTSIDE the public workspace");
  const all = walk(root);
  const res = {
    files: 0,
    changed: 0,
    moved: 0,
    kinds_before: {},
    residual_kinds: {},
    reprinted: 0,
    print_failed: 0,
    deliverables: 0
  };
  const changedMd = new Set();
  const printed = all.filter((p) => printKind(path.basename(p)));
  // The HTML of a printed deliverable is rebuilt from its markdown below, never scrubbed as text
  // (a second move would overwrite the withheld original with the scrubbed copy).
  const rebuilt = new Set(printed.map((md) => md.replace(/\.md$/, ".html")));
  const leakyHtml = new Set(
    [...rebuilt].filter(
      (h) =>
        fs.existsSync(h) &&
        scanPublic(withoutLibrary(h, fs.readFileSync(h, "utf8"), library), privateSids).length
    )
  );
  for (const f of all.filter((p) => TEXT.test(p) && !rebuilt.has(p))) {
    res.files++;
    const body = fs.readFileSync(f, "utf8");
    for (const h of scanPublic(body, privateSids))
      res.kinds_before[h.kind] = (res.kinds_before[h.kind] || 0) + 1;
    const next = scrubBody(f, body, privateSids);
    for (const h of scanPublic(next, privateSids))
      res.residual_kinds[h.kind] = (res.residual_kinds[h.kind] || 0) + 1;
    if (next === body) continue;
    res.changed++;
    if (dryRun) continue;
    moveAside(f, root, withheldRoot);
    res.moved++;
    fs.writeFileSync(f, next);
    if (printKind(path.basename(f))) changedMd.add(f);
  }
  // Every printed deliverable whose markdown changed is printed again; its old HTML + PDF go with the
  // originals first, so a PDF from leaky text can never stay behind even if the new print fails.
  for (const md of printed) {
    res.deliverables++;
    const html = md.replace(/\.md$/, ".html");
    if (!changedMd.has(md) && !leakyHtml.has(html)) continue;
    if (dryRun) continue;
    const pdf = md.replace(/\.md$/, ".pdf");
    for (const old of [html, pdf])
      if (fs.existsSync(old)) {
        moveAside(old, root, withheldRoot);
        fs.rmSync(old);
      }
    const r = print({ kind: printKind(path.basename(md)), md, html, pdf });
    if (r && r.ok && fs.existsSync(pdf)) res.reprinted++;
    else res.print_failed++;
  }
  return res;
}
