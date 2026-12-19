// T-047 (v9 CTQ-5): the judge bundle. The Y2 signature pins the rubric's bytes, but the score is
// produced by code too: an edit to the scorer (or to a module it imports) changes every verdict
// while the rubric signature still says "signed". The judge bundle pins the rubric AND the whole
// scorer import closure under one hash, so the owner signs the judge, not only its rule sheet.
//
//   judgeBundle(rubricFile)        -> { files: [{ path, sha256 }], sha256 }   (pure read)
//   judgeBundleStatus(rubricFile)  -> verdict SIGNED | DRAFT | INVALID_JUDGE_TAMPER
//
// Hashes are taken over LF-normalised bytes, so the same commit gives the same hash on every node
// whatever git's autocrlf says (the CRLF trap that broke the KEL chains). Nothing here writes a
// signature: only the owner signs; an agent transcribes the owner's own words (Y2 channel).
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

export const JUDGE_SCHEMA = "longview.judge_bundle/1";
const LIB = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(LIB, "..", "..", "..");
/** The scorer's entry point. Everything it imports (relatively, transitively) joins the bundle. */
export const SCORER_ENTRY = path.join(LIB, "scorecard.mjs");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const rel = (p) => path.relative(REPO_ROOT, p).split(path.sep).join("/");
/** LF-normalised content hash: CRLF and LF checkouts of one commit hash the same. */
export const normalisedSha = (bytes) => sha256(Buffer.from(bytes.toString("utf8").replace(/\r\n/g, "\n"), "utf8"));

/** Relative imports of one module (static `from "./x"` / `import "./x"` and dynamic `import("./x")`). */
export function relativeImports(source) {
  const out = new Set();
  // Comments are not imports: drop block comments and // comments (not the // inside "http://").
  const code = String(source).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
  const re = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;
  for (const m of code.matchAll(re)) out.add(m[1]);
  return [...out];
}

/** The scorer's import closure: the entry plus every module it reaches through relative imports. */
export function scorerClosure(entry = SCORER_ENTRY, { read = (p) => fs.readFileSync(p) } = {}) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of relativeImports(read(file).toString("utf8"))) walk(path.resolve(path.dirname(file), spec));
  };
  walk(entry);
  return [...seen];
}

/** The bundle: rubric + scorer closure, each LF-normalised and hashed; one hash over the sorted list. */
export function judgeBundle(rubricFile, { entry = SCORER_ENTRY, read = (p) => fs.readFileSync(p) } = {}) {
  const members = [rubricFile, ...scorerClosure(entry, { read })];
  const files = members
    .map((p) => ({ path: rel(p), sha256: normalisedSha(read(p)) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sha = sha256(JSON.stringify({ schema: JUDGE_SCHEMA, files }));
  return { schema: JUDGE_SCHEMA, files, sha256: sha };
}

export const signatureFileFor = (rubricFile) => rubricFile.replace(/\.json$/, ".judge.signature.json");

/**
 * The judge's signed state.
 *   no signature file                         -> DRAFT (nothing pinned yet; the Y2 rubric signature still governs)
 *   signature lacks the owner's words          -> DRAFT
 *   signature present, bundle sha differs      -> INVALID_JUDGE_TAMPER (fail closed; names what changed)
 *   signature present, bundle sha matches      -> SIGNED
 */
export function judgeBundleStatus(rubricFile, { entry = SCORER_ENTRY, read = (p) => fs.readFileSync(p), exists = fs.existsSync } = {}) {
  const bundle = judgeBundle(rubricFile, { entry, read });
  const sigFile = signatureFileFor(rubricFile);
  let sig = null;
  if (exists(sigFile))
    try {
      sig = JSON.parse(read(sigFile).toString("utf8"));
    } catch {
      return { verdict: "INVALID_JUDGE_TAMPER", signed: false, sha256: bundle.sha256, bundle, why: "judge signature file is not valid JSON" };
    }
  if (!sig) return { verdict: "DRAFT", signed: false, sha256: bundle.sha256, bundle, why: "judge bundle not signed yet" };
  if (sig.signed_by !== "owner" || !String(sig.signed_quote || "").trim())
    return { verdict: "DRAFT", signed: false, sha256: bundle.sha256, bundle, why: "judge signature does not carry the owner's words" };
  if (sig.judge_bundle_sha256 !== bundle.sha256) {
    const pinned = new Map((sig.files || []).map((f) => [f.path, f.sha256]));
    const now = new Map(bundle.files.map((f) => [f.path, f.sha256]));
    const changed = [...new Set([...pinned.keys(), ...now.keys()])].filter((p) => pinned.get(p) !== now.get(p)).sort();
    return {
      verdict: "INVALID_JUDGE_TAMPER",
      signed: false,
      sha256: bundle.sha256,
      bundle,
      changed,
      why: `judge changed after signing (sha ${bundle.sha256.slice(0, 12)} ≠ signed ${String(sig.judge_bundle_sha256).slice(0, 12)}${changed.length ? `; changed: ${changed.join(", ")}` : ""})`
    };
  }
  return { verdict: "SIGNED", signed: true, sha256: bundle.sha256, bundle, why: null, signature: sig };
}
