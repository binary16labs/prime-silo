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

check("redaction: machines become roles; addresses, emails, paths, user folder removed", () => {
  const r = redact(
    "t480 and Optimus (ASUS) at 100.99.229.31 via tailscale; C:\\Users\\nsdha\\x; me@example.com; /f/benny-home/x"
  );
  for (const bad of [
    "t480",
    "Optimus",
    "ASUS",
    "100.99",
    "tailscale",
    "nsdha",
    "example.com",
    "/f/benny-home"
  ])
    assert.ok(!r.includes(bad), bad);
  assert.match(r, /the workstation and the desktop \(the laptop\)/);
  assert.deepEqual(redactDeep({ a: ["t480"], n: 3 }), { a: ["the workstation"], n: 3 });
  assert.equal(hostRole("T480"), "workstation");
  assert.equal(hostRole("optimus"), "desktop");
  assert.equal(hostRole("zzz"), "machine");
});

check(
  "publicSlice: quarantined and card-less sessions never enter; hosts become roles; titles dropped",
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
    assert.equal(s.inventory[0].host, "workstation");
    assert.equal(s.inventory[0].title, null);
    assert.equal(s.cards[0].card.intent, "on the workstation");
  }
);

check("scanPublic: every leak kind is caught, kinds only; clean text passes", () => {
  const kinds = (t, sids) => scanPublic(t, sids).map((h) => h.kind);
  assert.deepEqual(kinds("built on the t480"), ["machine name"]);
  assert.deepEqual(kinds("at 192.168.68.125"), ["address"]);
  assert.deepEqual(kinds("C:\\Users\\x"), ["windows path"]);
  assert.deepEqual(kinds("mail a@b.co"), ["email"]);
  assert.deepEqual(kinds("my CV"), ["private topic"]);
  assert.deepEqual(kinds("as shown (sid: deadbeef)", ["deadbeef00112233"]), ["private session id"]);
  assert.deepEqual(
    kinds("the workstation ran a child process; the model family; a memory bank"),
    []
  );
});

console.log(`PASS ${pass} checks`);
