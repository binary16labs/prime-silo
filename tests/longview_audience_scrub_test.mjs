// T-067: the public output choke point — scrub, move originals aside, reprint, never decide "clean".
//   node tests/longview_audience_scrub_test.mjs
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { isPublicCard, scanPublic } from "../scripts/longview/lib/audience.mjs";
import {
  printKind,
  scrubBody,
  scrubText,
  scrubWorkspace
} from "../scripts/longview/lib/audience_scrub.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

const LEAKY = [
  "Built on the T480 and verified on optimus, then the ASUS laptop.",
  "LM Studio at 192.168.68.125:1234 and 127.0.0.1.",
  "Mail darkhorse@example.com about it.",
  "Logs in C:\\Users\\nsdha\\OneDrive\\binary16 and F:\\benny-home\\runs.",
  "Git Bash path /c/Users/nsdha/x and share \\\\nas\\media\\x.",
  "The yt_md playlist and a cover letter."
].join("\n");

check("scrubText: every leak kind the check knows is gone", () => {
  assert.ok(scanPublic(LEAKY).length >= 5);
  const out = scrubText(LEAKY);
  assert.deepEqual(scanPublic(out), []);
  // T-068 (owner 2026-12-27): machine names are allowed in public — kept as written
  assert.match(out, /^Built on the T480 and verified on optimus, then the ASUS laptop\.$/m);
  assert.match(out, /\[private topic\]/);
});

check(
  "scrubText: markup and mermaid survive (a path match stops at <, >, *, quotes, backticks)",
  () => {
    assert.equal(scrubText("<code>C:\\Users\\x</code>"), "<code>[path]</code>");
    assert.equal(scrubText('A["C:\\x\\y<br/>node"]'), 'A["[path]<br/>node"]');
    assert.equal(scrubText("**F:\\benny-home**"), "**[path]**");
    assert.equal(scrubText("`D:\\optimus\\.env`"), "`[path]`");
  }
);

check("scrubBody: JSON with escaped Windows paths stays valid and clean", () => {
  const body = JSON.stringify({
    p: "C:\\Users\\nsdha\\x",
    host: "t480",
    list: ["optimus", 1],
    "t480 key": true
  });
  const out = scrubBody("state.json", body);
  const j = JSON.parse(out);
  assert.equal(j.p, "[path]");
  assert.equal(j.host, "t480"); // T-068: machine names kept
  assert.equal(j["t480 key"], true);
  assert.deepEqual(scanPublic(out), []);
  // clean JSON keeps its exact bytes (C4 dry run: 277 clean files were being reformatted)
  const clean = '{\n  "a": 1,\n  "b": "fine"\n}';
  assert.equal(scrubBody("meta.json", clean), clean);
  // broken JSON falls back to text
  assert.equal(scrubBody("x.json", '{"a": "10.1.2.3"'), '{"a": "[address]"');
});

check("isPublicCard: a forbidden topic anywhere in the card keeps it private (C4: 5 cards)", () => {
  const base = { project: "prime-silo", intent: "graph enrich", concepts: ["gate"] };
  assert.equal(isPublicCard(base), true);
  assert.equal(isPublicCard({ ...base, failures: ["the yt_md sync broke"] }), false);
  assert.equal(isPublicCard({ ...base, open_threads: ["update the cover letter"] }), false);
});

check("printKind: book and SAD markdown print; raw markdown and others do not", () => {
  assert.equal(printKind("THE-AI-VAMPIRE.md"), "book");
  assert.equal(printKind("TOGAF_EPIC_V8_SAD_binary16.md"), "sad");
  assert.equal(printKind("TOGAF_EPIC_V8_SAD_binary16.raw.md"), null);
  assert.equal(printKind("enrichment_report.md"), null);
});

function fixture() {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), "t067-"));
  const root = path.join(t, "pub", "data_out");
  const withheld = path.join(t, "priv", "data_out", "withheld-public", "s1");
  const ed = path.join(root, "iterations", "c4-public");
  fs.mkdirSync(ed, { recursive: true });
  const files = {
    [path.join(ed, "THE-AI-VAMPIRE.md")]: "# Book\nOn the t480 at 10.0.0.7.\n",
    [path.join(ed, "THE-AI-VAMPIRE.html")]: "<p>On the t480 at 10.0.0.7.</p>",
    [path.join(ed, "THE-AI-VAMPIRE.pdf")]: "OLD-PDF-FROM-LEAKY-TEXT",
    [path.join(ed, "THE-AI-VAMPIRE.raw.md")]: "raw 10.0.0.8\n",
    [path.join(root, "TOGAF_EPIC_V8_SAD_binary16.md")]:
      '# SAD\n```mermaid\nflowchart LR\n a["192.168.1.2<br/>x"]\n```\n',
    [path.join(root, "TOGAF_EPIC_V8_SAD_binary16.html")]: "<p>192.168.1.2</p>",
    [path.join(root, "TOGAF_EPIC_V8_SAD_binary16.pdf")]: "OLD",
    [path.join(root, "togaf_epic_v8_state.json")]: JSON.stringify({ root: "C:\\Users\\nsdha" }),
    [path.join(root, "TOGAF_EPIC_V7_SAD_binary16.md")]: "# clean SAD\n",
    [path.join(root, "TOGAF_EPIC_V7_SAD_binary16.html")]: "<p>leak only in html: a@b.co</p>",
    [path.join(root, "TOGAF_EPIC_V7_SAD_binary16.pdf")]: "OLD7",
    [path.join(root, "clean.md")]: "nothing to see on the t480 or optimus\n"
  };
  for (const [p, b] of Object.entries(files)) fs.writeFileSync(p, b);
  return { t, root, withheld, ed, files };
}
const okPrint =
  (calls) =>
  ({ kind, md, html, pdf }) => {
    calls.push(kind);
    fs.writeFileSync(html, `<p>${fs.readFileSync(md, "utf8")}</p>`);
    fs.writeFileSync(pdf, "NEW".repeat(5000));
    return { ok: true };
  };

check(
  "scrubWorkspace: public side clean, every original kept (byte-identical) in the private workspace",
  () => {
    const { root, withheld, files, ed } = fixture();
    const calls = [];
    const r = scrubWorkspace({ root, withheldRoot: withheld, print: okPrint(calls) });
    // every text file in the public tree now passes the unchanged check
    const walk = (d) =>
      fs
        .readdirSync(d, { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(root).filter((p) => /\.(md|html|json|txt)$/.test(p)))
      assert.deepEqual(scanPublic(fs.readFileSync(f, "utf8")), [], f);
    // originals of everything that changed are in the withheld tree, byte for byte
    for (const [p, b] of Object.entries(files)) {
      const w = path.join(withheld, path.relative(root, p));
      if (p.endsWith("clean.md") || p.endsWith("TOGAF_EPIC_V7_SAD_binary16.md"))
        assert.equal(fs.existsSync(w), false, `unchanged file moved: ${p}`);
      else assert.equal(fs.readFileSync(w, "utf8"), b, `original lost: ${p}`);
    }
    // V8 SAD + book (md changed) and V7 (html-only leak) reprinted; no old PDF left behind
    assert.deepEqual(calls.sort(), ["book", "sad", "sad"]);
    assert.equal(r.reprinted, 3);
    assert.equal(r.print_failed, 0);
    for (const p of Object.keys(files).filter((p) => p.endsWith(".pdf")))
      assert.match(fs.readFileSync(p, "utf8"), /^NEW/);
    // T-068: a file whose only "leak" is a machine name is untouched and not moved
    assert.equal(
      fs.readFileSync(path.join(root, "clean.md"), "utf8"),
      "nothing to see on the t480 or optimus\n"
    );
    assert.equal(r.kinds_before["machine name"], undefined);
    assert.ok(r.kinds_before.address >= 2);
    assert.match(
      fs.readFileSync(path.join(ed, "THE-AI-VAMPIRE.md"), "utf8"),
      /On the t480 at \[address\]/
    );
    assert.deepEqual(r.residual_kinds, {});
  }
);

check(
  "scrubWorkspace: a failed reprint leaves NO old PDF in public and reports print_failed",
  () => {
    const { root, withheld, ed } = fixture();
    const r = scrubWorkspace({ root, withheldRoot: withheld, print: () => ({ ok: false }) });
    assert.equal(r.print_failed, 3);
    assert.equal(fs.existsSync(path.join(ed, "THE-AI-VAMPIRE.pdf")), false);
    assert.equal(
      fs.readFileSync(path.join(withheld, "iterations", "c4-public", "THE-AI-VAMPIRE.pdf"), "utf8"),
      "OLD-PDF-FROM-LEAKY-TEXT"
    );
  }
);

check("scrubWorkspace: dry run changes nothing; withheld inside the public tree is refused", () => {
  const { root, withheld, files } = fixture();
  const r = scrubWorkspace({
    root,
    withheldRoot: withheld,
    print: () => assert.fail("no print in dry run"),
    dryRun: true
  });
  assert.ok(r.changed > 0);
  for (const [p, b] of Object.entries(files)) assert.equal(fs.readFileSync(p, "utf8"), b);
  assert.equal(fs.existsSync(withheld), false);
  assert.throws(
    () =>
      scrubWorkspace({ root, withheldRoot: path.join(root, "aside"), print: () => ({ ok: true }) }),
    /OUTSIDE/
  );
  assert.throws(
    () => scrubWorkspace({ root, withheldRoot: root, print: () => ({ ok: true }) }),
    /OUTSIDE/
  );
  assert.throws(
    () => scrubWorkspace({ root, withheldRoot: path.dirname(root), print: () => ({ ok: true }) }),
    /OUTSIDE/
  );
});

console.log(`PASS ${pass} checks`);
