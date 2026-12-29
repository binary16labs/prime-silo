// T-077: an addendum explains only what the public scrub really did.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ADDENDUM,
  compareEdition,
  writeAddendum
} from "../scripts/longview/lib/edition_addendum.mjs";
import { scrubText } from "../scripts/longview/lib/audience_scrub.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const LEAKY = "see 10.1.2.3 and C:\\secret\\x here";
function make({ twice = false } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "t077-"));
  const editionDir = path.join(top, "public", "iterations", "ed1");
  const withheldRoot = path.join(top, "private", "withheld-public");
  const put = (p, s) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, s);
  };
  const held = (stamp, n, s) => put(path.join(withheldRoot, stamp, "iterations", "ed1", n), s);
  const orig = { "A.md": LEAKY, "A.pdf": "pdf-old", "B.md": "clean" };
  put(
    path.join(editionDir, "MANIFEST.json"),
    JSON.stringify({
      files: Object.entries(orig).map(([name, s]) => ({ name, bytes: s.length, sha256: sha(s) }))
    })
  );
  put(path.join(editionDir, "B.md"), orig["B.md"]);
  held("1", "A.md", LEAKY);
  held("1", "A.pdf", "pdf-old");
  put(path.join(editionDir, "A.md"), scrubText(LEAKY));
  put(path.join(editionDir, "A.pdf"), "pdf-new");
  if (twice) held("0", "A.md", "an unrelated earlier copy");
  return { editionDir, withheldRoot, put };
}
const why = (r, n) => r.unexplained.find((u) => u.name === n)?.why;

test("scrubbed text and its reprinted PDF are proven; MANIFEST.json is not touched", () => {
  const e = make({ twice: true });
  const mf = path.join(e.editionDir, "MANIFEST.json");
  const before = fs.readFileSync(mf, "utf8");
  const r = writeAddendum(e);
  assert.equal(r.same, 1);
  assert.deepEqual(
    r.proven.map((p) => [p.name, p.proof]),
    [
      ["A.md", "scrubbed"],
      ["A.pdf", "reprinted"]
    ]
  );
  assert.equal(r.unexplained.length, 0);
  assert.equal(fs.readFileSync(mf, "utf8"), before);
  const a = JSON.parse(fs.readFileSync(path.join(e.editionDir, ADDENDUM), "utf8"));
  assert.equal(a.manifest_sha256, sha(before));
  assert.equal(a.proven[0].from.sha256, sha(LEAKY));
  assert.equal(a.proven[0].to.sha256, sha(scrubText(LEAKY)));
});

test("NEG: one edited byte after the scrub is unexplained, and so is its PDF", () => {
  const e = make();
  fs.appendFileSync(path.join(e.editionDir, "A.md"), "!");
  const r = compareEdition(e);
  assert.equal(r.proven.length, 0);
  assert.match(why(r, "A.md"), /not the scrub/);
  assert.match(why(r, "A.pdf"), /not proven/);
});

test("NEG: no withheld original, a PDF older than its markdown, and a missing file are unexplained", () => {
  const a = make();
  fs.rmSync(a.withheldRoot, { recursive: true });
  assert.equal(compareEdition(a).unexplained.length, 2);
  const b = make();
  fs.utimesSync(path.join(b.editionDir, "A.pdf"), 1, 1);
  assert.match(why(compareEdition(b), "A.pdf"), /older/);
  const c = make();
  fs.rmSync(path.join(c.editionDir, "B.md"));
  assert.equal(why(compareEdition(c), "B.md"), "missing");
});

test("dry run and an unchanged edition write nothing", () => {
  const e = make();
  writeAddendum({ ...e, dryRun: true });
  assert.ok(!fs.existsSync(path.join(e.editionDir, ADDENDUM)));
});
