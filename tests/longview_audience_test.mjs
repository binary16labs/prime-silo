// T-057: public / private audiences — allow-list, redaction, fail-closed public check.
//   node tests/longview_audience_test.mjs
import assert from "node:assert/strict";
import {
  hostRole,
  isPublicCard,
  publicSlice,
  redact,
  redactDeep,
  scanPublic
} from "../scripts/longview/lib/audience.mjs";
import { scrubText } from "../scripts/longview/lib/audience_scrub.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

check(
  "public allow-list: products and method in; private projects and private marks out (fail-closed)",
  () => {
    assert.equal(
      isPublicCard({
        project: "prime-silo",
        intent: "graph enrich",
        concepts: ["child process", "model family"]
      }),
      true
    );
    assert.equal(isPublicCard({ project: "Benny", intent: "runtime" }), true);
    assert.equal(
      isPublicCard({ project: "binary16", intent: "ticket board author verifier gate" }),
      true
    );
    assert.equal(isPublicCard({ project: "binary16", intent: "tidy downloads folder" }), false);
    assert.equal(
      isPublicCard({ project: "prime-silo", intent: "tailor my CV for a job application" }),
      false
    );
    assert.equal(
      isPublicCard({ project: "prime-silo", concepts: ["playlist sync", "yt-md"] }),
      false
    );
    assert.equal(isPublicCard({ project: "rekindle", intent: "app" }), false);
    assert.equal(isPublicCard(null), false);
  }
);

check(
  "redaction (T-068: machine names allowed): addresses, emails, paths, user folder removed",
  () => {
    const r = redact(
      "t480 and Optimus (ASUS) at 100.99.229.31 via tailscale; C:\\Users\\nsdha\\x; me@example.com; /f/benny-home/x"
    );
    for (const bad of ["100.99", "tailscale", "nsdha", "example.com", "/f/benny-home"])
      assert.ok(!r.includes(bad), bad);
    assert.match(r, /^t480 and Optimus \(ASUS\) at \[address\] via the private network; \[path\]/);
    assert.deepEqual(redactDeep({ a: ["t480"], n: 3 }), { a: ["t480"], n: 3 });
    assert.equal(hostRole("T480"), "T480");
    assert.equal(hostRole("optimus"), "optimus");
    assert.equal(hostRole(""), "machine");
  }
);

check(
  "publicSlice: quarantined and card-less sessions never enter; hosts kept (T-068); titles dropped",
  () => {
    const inv = [
      { id: "a1", host: "t480", title: "secret title", timestamp: 1 },
      { id: "b2", host: "optimus", timestamp: 2 },
      { id: "q3", host: "t480", timestamp: 3 },
      { id: "n4", host: "t480", timestamp: 4 }
    ];
    const cards = [
      { session_id: "a1", project: "prime-silo", intent: "on t480" },
      { session_id: "b2", project: "yt-md", intent: "music" },
      { session_id: "q3", project: "prime-silo", intent: "x" }
    ];
    const s = publicSlice(inv, cards, new Set(["q3"]));
    assert.deepEqual([...s.sids], ["a1"]);
    assert.deepEqual(s.excluded, { quarantined: 1, no_card: 1, not_public: 1, takeout: 0 });
    assert.equal(s.inventory[0].host, "t480");
    assert.equal(s.inventory[0].title, null);
    assert.equal(s.cards[0].card.intent, "on t480");
  }
);

check("scanPublic: every leak kind is caught, kinds only; clean text passes", () => {
  const kinds = (t, sids) => scanPublic(t, sids).map((h) => h.kind);
  assert.deepEqual(kinds("built on the t480 and optimus"), [], "T-068: machine names are allowed");
  assert.deepEqual(kinds("at 192.168.68.125"), ["address"]);
  assert.deepEqual(kinds("C:\\Users\\x"), ["local path"]);
  assert.deepEqual(kinds("mail a@b.co"), ["email"]);
  assert.deepEqual(kinds("my CV"), ["private topic"]);
  assert.deepEqual(kinds("as shown (sid: deadbeef)", ["deadbeef00112233"]), ["private session id"]);
  assert.deepEqual(
    kinds("the workstation ran a child process; the model family; a memory bank"),
    []
  );
});

// T-088: three separate path lists had drifted apart. Every spelling must be caught by the check AND leave
// nothing behind after the card redaction and after the output scrub.
const PATHS = [
  "C:\\Users\\x\\notes.md",
  "C:/Users/x/notes.md",
  "f:/backup/one/two",
  "D:/a",
  "C:/Users/[user]/OneDrive/a/b/c.mjs",
  "file:///C:/Users/x/a.html",
  "C%3A%5CUsers%5Cx",
  "c%3A/Users/x",
  "/c/Users/x/a.md",
  "/mnt/c/Users/x",
  "/f/backup/x",
  "/Users/x/Downloads",
  "\\\\host\\share\\x"
];
check(
  "T-088: every spelling of a local path is caught, redacted and scrubbed by the same list",
  () => {
    for (const p of PATHS)
      for (const wrap of [
        (x) => x,
        (x) => `see ${x} for it`,
        (x) => `[a](${x})`,
        (x) => `<code>${x}</code>`
      ]) {
        const s = wrap(p);
        assert.ok(
          scanPublic(s).some((h) => h.kind === "local path"),
          `check misses ${s}`
        );
        for (const [name, fn] of [
          ["redact", redact],
          ["scrub", scrubText]
        ]) {
          const out = fn(s);
          assert.deepEqual(scanPublic(out), [], `${name} leaves a hit in ${s}`);
          assert.equal(
            out,
            s
              .replace(/^(.*?)(?:file:\/\/\/)?$/s, "$1")
              .replace(p, p.startsWith("file:") ? "file:///[path]" : "[path]"),
            `${name}: ${s}`
          );
        }
      }
  }
);
check("T-088: ordinary text and web links are not paths", () => {
  for (const s of [
    "https://example.org/a/b",
    "http://localhost:8080/x",
    "ratio 16:/9, and/or, src/lib/a.mjs, option A: yes",
    "app/L0/_all/mod",
    '{"note":"step a:"}',
    "drive C: is full"
  ]) {
    assert.deepEqual(scanPublic(s), [], s);
    assert.equal(redact(s), s);
    assert.equal(scrubText(s), s);
  }
});

console.log(`PASS ${pass} checks`);
