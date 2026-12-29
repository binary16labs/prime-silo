// T-081: the public check skips only the pinned diagram library, and finds a private session code anywhere.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { privateSidPattern, scanPublic } from "../scripts/longview/lib/audience.mjs";
import { scrubBody, scrubWorkspace } from "../scripts/longview/lib/audience_scrub.mjs";
import { compareEdition } from "../scripts/longview/lib/edition_addendum.mjs";
import { trustedLibrary, withoutLibrary } from "../scripts/longview/lib/vendored.mjs";

const PRIV = ["1a2b3c4d-1111-4222-8333-444455556666", "deadbeef00112233"];
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const kinds = (t) => scanPublic(t, PRIV).map((h) => h.kind);
const lib = trustedLibrary();
const page = (inside, extra = "") =>
  `<html><script>${inside}</script>\n<body>${extra}</body></html>`;

test("the pinned library is trusted, and alone it is what set the check off", () => {
  assert.ok(lib, "vendored library does not match its pinned sha256");
  assert.ok(scanPublic(page(lib)).length > 0);
  assert.deepEqual(scanPublic(withoutLibrary("SAD.html", page(lib), lib)), []);
});

test("NEG: a leak beside the library is still found, on its real line", () => {
  const body = page(lib, "see 10.1.2.3");
  const hits = scanPublic(withoutLibrary("SAD.html", body, lib));
  assert.deepEqual(hits, [{ line: body.split("\n").length, kind: "address" }]);
});

test("NEG: an edited library, another script, plain text and another file type are not skipped", () => {
  const edited = `${lib} /* 10.1.2.3 */`;
  assert.ok(scanPublic(withoutLibrary("a.html", page(edited), lib)).length > 0);
  assert.equal(scanPublic(withoutLibrary("a.html", page("x='10.1.2.3'"), lib)).length, 1);
  assert.ok(scanPublic(withoutLibrary("a.html", `<p>${lib}</p>`, lib)).length > 0);
  assert.ok(scanPublic(withoutLibrary("a.md", page(lib), lib)).length > 0);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t081-")), "m.js");
  fs.writeFileSync(f, edited);
  assert.equal(trustedLibrary(f), null);
  assert.equal(trustedLibrary(`${f}.missing`), null);
  assert.equal(withoutLibrary("a.html", page(lib), null), page(lib));
});

test("a private code is found with or without the word sid, in file names, JSON and full ids", () => {
  for (const t of [
    "(sid: 1a2b3c4d)",
    "the handoff (1a2b3c4d).",
    "longview_card_1a2b3c4d.md",
    '  "1A2B3C4D",',
    PRIV[0],
    PRIV[1]
  ])
    assert.deepEqual(kinds(t), ["private session id"], t);
  assert.deepEqual(kinds("(sid: 99999999) and hash ff1a2b3c4d"), []);
  assert.equal(privateSidPattern([]), null);
  assert.equal(privateSidPattern(["short", ".*"]), null);
});

test("scrubBody removes the codes from text and JSON, keeps other codes, and is off by default", () => {
  const out = scrubBody(
    "a.md",
    `x (sid: 1a2b3c4d), card_1a2b3c4d.md ${PRIV[0]} (sid: 99999999)`,
    PRIV
  );
  assert.equal(
    out,
    "x (sid: [private session]), card_[private session].md [private session] (sid: 99999999)"
  );
  const j = JSON.parse(scrubBody("a.json", JSON.stringify({ s: ["1a2b3c4d", "99999999"] }), PRIV));
  assert.deepEqual(j.s, ["[private session]", "99999999"]);
  assert.equal(scrubBody("a.md", "(sid: 1a2b3c4d)"), "(sid: 1a2b3c4d)");
});

function edition() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "t081-"));
  const root = path.join(top, "pub", "data_out");
  const dir = path.join(root, "iterations", "ed1");
  fs.mkdirSync(dir, { recursive: true });
  const md = "# Book\nat 10.1.2.3 (sid: 1a2b3c4d) and (deadbeef)\n";
  const files = { "THE-AI-VAMPIRE.md": md, "THE-AI-VAMPIRE.pdf": "old" };
  for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), b);
  fs.writeFileSync(path.join(dir, "THE-AI-VAMPIRE.html"), `<p>${md}</p>`);
  fs.writeFileSync(
    path.join(dir, "MANIFEST.json"),
    JSON.stringify({
      files: Object.entries(files).map(([name, b]) => ({ name, bytes: b.length, sha256: sha(b) }))
    })
  );
  const withheld = path.join(top, "priv", "withheld-public");
  const scrub = (stamp, privateSids) =>
    scrubWorkspace({
      root,
      withheldRoot: path.join(withheld, stamp),
      privateSids,
      library: lib,
      print: ({ html, pdf }) => {
        fs.writeFileSync(html, page(lib));
        fs.writeFileSync(pdf, `new ${stamp}`);
        return { ok: true };
      }
    });
  return { dir, withheld, scrub, md };
}

test("a session that became private later: second scrub is clean, original kept, both links proven", () => {
  const e = edition();
  e.scrub("1", []);
  assert.equal(
    e.scrub("1b", []).reprinted,
    0,
    "a clean page must not be printed again for the library"
  );
  e.scrub("2", [PRIV[0]]);
  const r = e.scrub("3", PRIV);
  assert.deepEqual(r.residual_kinds, {});
  const now = fs.readFileSync(path.join(e.dir, "THE-AI-VAMPIRE.md"), "utf8");
  assert.deepEqual(scanPublic(now, PRIV), []);
  assert.equal(
    fs.readFileSync(path.join(e.withheld, "1", "iterations", "ed1", "THE-AI-VAMPIRE.md"), "utf8"),
    e.md
  );
  const c = compareEdition({ editionDir: e.dir, withheldRoot: e.withheld, privateSids: PRIV });
  assert.deepEqual(c.unexplained, []);
  assert.deepEqual(c.proven.find((p) => p.name.endsWith(".md")).scrubs, ["1", "2", "3"]);
  // an edit after the scrub is still unexplained
  fs.appendFileSync(path.join(e.dir, "THE-AI-VAMPIRE.md"), "!");
  assert.equal(
    compareEdition({ editionDir: e.dir, withheldRoot: e.withheld, privateSids: PRIV }).unexplained
      .length,
    2
  );
});
