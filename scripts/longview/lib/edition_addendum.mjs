// T-077 (2026-12-28) — fingerprints after the public scrub.
//
// MANIFEST.json is written when an edition is built. The public scrub (audience_scrub.mjs) then changes
// files in that edition, so the recorded sha256 no longer matches what is on disk. This module never
// rewrites MANIFEST.json (a promotion record holds its sha256). It writes MANIFEST.addendum.json beside
// it, and only for changes it can PROVE came from the scrub:
//   text — a withheld original has the recorded sha256, and scrubbing that original gives the file on
//          disk, byte for byte (through several scrubs if there were several);
//   pdf  — a withheld original has the recorded sha256, and the markdown beside it is proven (or
//          unchanged) and not newer than the PDF. A PDF cannot be re-derived, so it is marked "reprinted".
// Anything else is listed as unexplained and is never given a new fingerprint.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { scrubBody } from "./audience_scrub.mjs";

export const ADDENDUM = "MANIFEST.addendum.json";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const print = (buf) => ({ bytes: buf.length, sha256: sha256(buf) });
const ls = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);

/** Withheld copies of one edition file, oldest scrub first. */
function originalsOf(withheldRoot, edition, name) {
  return ls(withheldRoot)
    .map((stamp) => ({ stamp, file: path.join(withheldRoot, stamp, "iterations", edition, name) }))
    .filter((o) => fs.existsSync(o.file))
    .map((o) => ({ stamp: o.stamp, body: fs.readFileSync(o.file) }));
}

/**
 * Follow recorded → scrubbed → scrubbed again … to the bytes on disk. Null when any link is missing.
 * T-081: the scrub also removes private session codes, and that set grows. Each link is therefore tested
 * with the codes the next copy no longer has: one still present there was not private yet.
 */
export function proveScrub(name, recordedSha, current, originals, privateSids = []) {
  const copies = originals.map((o) => ({ ...o, text: o.body.toString("utf8") }));
  const end = { text: current.toString("utf8"), sha: sha256(current) };
  let want = recordedSha;
  const stamps = [];
  for (let i = 0; i < copies.length; i++) {
    if (sha256(copies[i].body) !== want) continue;
    const later = [...copies.slice(i + 1).map((c) => ({ text: c.text, sha: sha256(c.body) })), end];
    const next = later.find((n) => {
      const gone = privateSids.filter((s) => !n.text.includes(String(s).slice(0, 8)));
      return sha256(Buffer.from(scrubBody(name, copies[i].text, gone), "utf8")) === n.sha;
    });
    if (!next) return null;
    want = next.sha;
    stamps.push(copies[i].stamp);
    if (want === end.sha) return stamps;
  }
  return null;
}

/** Pure of writes: what changed in one edition since its manifest, and what is proven. */
export function compareEdition({ editionDir, withheldRoot, privateSids = [] }) {
  const manifestBytes = fs.readFileSync(path.join(editionDir, "MANIFEST.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const edition = path.basename(editionDir);
  const res = {
    edition,
    manifest_sha256: sha256(manifestBytes),
    same: 0,
    proven: [],
    unexplained: []
  };
  const okText = new Set();
  const rows = (manifest.files || []).map((f) => ({ f, p: path.join(editionDir, f.name) }));
  const pdfLast = (r) => (/\.pdf$/i.test(r.f.name) ? 1 : 0);
  for (const { f, p } of rows.sort((a, b) => pdfLast(a) - pdfLast(b))) {
    const isPdf = /\.pdf$/i.test(f.name);
    if (!fs.existsSync(p)) {
      res.unexplained.push({ name: f.name, why: "missing" });
      continue;
    }
    const bytes = fs.readFileSync(p);
    const now = print(bytes);
    if (now.sha256 === f.sha256) {
      res.same++;
      okText.add(f.name);
      continue;
    }
    const originals = originalsOf(withheldRoot, edition, f.name);
    const from = { bytes: f.bytes, sha256: f.sha256 };
    if (!isPdf) {
      const stamps = proveScrub(f.name, f.sha256, bytes, originals, privateSids);
      if (stamps) {
        okText.add(f.name);
        res.proven.push({ name: f.name, from, to: now, proof: "scrubbed", scrubs: stamps });
      } else res.unexplained.push({ name: f.name, why: "not the scrub of its recorded original" });
      continue;
    }
    const md = f.name.replace(/\.pdf$/i, ".md");
    const held = originals.filter((o) => sha256(o.body) === f.sha256);
    const mdPath = path.join(editionDir, md);
    if (!held.length) res.unexplained.push({ name: f.name, why: "no withheld original" });
    else if (!okText.has(md))
      res.unexplained.push({ name: f.name, why: "its markdown is not proven" });
    else if (fs.statSync(p).mtimeMs < fs.statSync(mdPath).mtimeMs)
      res.unexplained.push({ name: f.name, why: "older than its markdown" });
    else
      res.proven.push({
        name: f.name,
        from,
        to: now,
        proof: "reprinted",
        scrubs: held.map((o) => o.stamp)
      });
  }
  return res;
}

/** Write (or refresh) the addendum of one edition. Nothing is written when nothing changed. */
export function writeAddendum({
  editionDir,
  withheldRoot,
  privateSids = [],
  dryRun = false,
  now = new Date()
}) {
  const r = compareEdition({ editionDir, withheldRoot, privateSids });
  if (!dryRun && (r.proven.length || r.unexplained.length))
    fs.writeFileSync(
      path.join(editionDir, ADDENDUM),
      JSON.stringify(
        { schema: "longview.edition-addendum/1", at: now.toISOString(), why: "public scrub", ...r },
        null,
        2
      )
    );
  return r;
}
