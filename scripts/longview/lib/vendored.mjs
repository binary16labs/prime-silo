// T-081 (2026-12-29) — the public check and the diagram library.
//
// Every SAD web page carries mermaid.min.js inside one <script> tag. Six of its minified lines look like
// an address or a private topic, so the fail-closed check withheld every public edition for text nobody
// wrote. This module blanks that one script, and only when BOTH hold:
//   1. the library file in this repo has the sha256 pinned below (an edited copy is never trusted);
//   2. the page contains that file, byte for byte, as a whole <script> element.
// Anything else on the page, including any other script, is still scanned. Line numbers are kept.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

export const MERMAID_SHA256 = "74d7c46dabca328c2294733910a8aa1ed0c37451776e8d5295da38a2b758fb9b";
const FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../runtime/scripts/vendor/mermaid.min.js"
);

/** The library text when it is the pinned release (line endings aside), else null. */
export function trustedLibrary(file = FILE, want = MERMAID_SHA256) {
  if (!fs.existsSync(file)) return null;
  const src = fs.readFileSync(file, "utf8");
  const sha = crypto.createHash("sha256").update(src.replace(/\r\n/g, "\n")).digest("hex");
  return sha === want ? src : null;
}

/** An HTML body without the pinned library. Other file types and a null library come back unchanged. */
export function withoutLibrary(name, body, library) {
  if (!library || !/\.html$/i.test(name)) return body;
  const blank = "\n".repeat(library.split("\n").length - 1);
  return body.split(`<script>${library}</script>`).join(`<script>${blank}</script>`);
}
