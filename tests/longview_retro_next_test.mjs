// EP-Y Y4 (retro miner) + Y6 (NEXT.json), replaying C1 (2026-11-22..23).
//   node tests/longview_retro_next_test.mjs
import assert from "node:assert/strict";
import { mineRetro, scrub, lintFree, METRIC_CANDIDATES } from "../scripts/longview/lib/retro.mjs";
import { buildNext, cleanCycles, SIGNED_TRIGGER } from "../scripts/longview/lib/next.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const gate = (verdict, problem = null, warnings = []) => ({ verdict, problem, warnings });
const run = (file, startedAt, finishedAt, phases, extra = {}) => ({
  file,
  rec: { startedAt, finishedAt, phases, ...extra }
});

// C1 as recorded: code failed on the ingest client timeout (×2 runs), enrich stalled once,
// SAD passed with fence repairs, the book kept best drafts.
const C1_RUNS = [
  run(
    "p/a.json",
    "2026-11-22T18:20:00Z",
    "2026-11-22T22:00:00Z",
    [
      {
        id: "code",
        ok: false,
        ms: 1800000,
        gate: gate(
          "fail",
          "rag_ingest failed: ReadTimeout (C:\\Users\\someone\\x.log) task 059b4293793384e5"
        )
      }
    ],
    { auto_resume: [{ phase: "code", attempt: 1, lm_up: true, benny_up: false, embed_up: true }] }
  ),
  run("p/b.json", "2026-11-22T22:04:00Z", "2026-11-22T22:40:00Z", [
    {
      id: "code",
      ok: false,
      ms: 1800000,
      gate: gate(
        "fail",
        "rag_ingest failed: ReadTimeout (C:\\Users\\other\\y.log) task 132d221837181e23"
      )
    }
  ]),
  run("p/c.json", "2026-11-23T04:11:00Z", "2026-11-23T05:05:00Z", [
    {
      id: "enrich",
      ok: false,
      ms: 3240000,
      gate: gate("fail", "enrich stalled: no progress for 15 min")
    }
  ]),
  run("p/d.json", "2026-11-23T13:10:00Z", "2026-11-23T18:24:00Z", [
    {
      id: "sad",
      ok: true,
      ms: 1260000,
      gate: gate("warn", null, ["fence repair: 13 fence fix(es)"])
    },
    {
      id: "opus",
      ok: true,
      ms: 1400000,
      gate: gate("warn", null, ["section quality gate: 15 of 91 kept their best draft"])
    }
  ])
];
const LEDGER = [
  {
    ts: "2026-11-23T14:30:00Z",
    phase: "opus",
    artifact: "section:a",
    ok: false,
    gate_errors: ["only 2 inline citation(s); need 5-9"]
  },
  {
    ts: "2026-11-23T14:31:00Z",
    phase: "opus",
    artifact: "section:b",
    ok: false,
    gate_errors: ["only 3 inline citation(s); need 5-9"]
  },
  { ts: "2026-11-23T14:32:00Z", phase: "opus", artifact: "section:c", ok: true },
  {
    ts: "2026-11-20T00:00:00Z",
    phase: "opus",
    artifact: "section:old",
    ok: false,
    error: "outside the cycle window"
  }
];
const score = (file, role, metrics) => ({ file, rec: { edition: { role }, metrics } });
const M = (id, verdict, value, hard = false) => ({
  id,
  verdict,
  value,
  detail: `${id} detail`,
  hard
});
const SCORES = [
  score("s/champ.json", "champion", [
    M("B6", "fail", "129/140", true),
    M("B5", "fail", 0.328),
    M("S1", "pass", "pdf", true)
  ]),
  score("s/chal.json", "challenger", [M("B6", "fail", "130/209", true), M("B1", "pass", "5/5")])
];
const PREV = [
  score("s/c0-champ.json", "champion", [M("B5", "pass", 0.36), M("S1", "pass", "pdf", true)])
];

const r = mineRetro({
  cycle: "C1",
  runs: C1_RUNS,
  ledger: LEDGER,
  scores: SCORES,
  prevScores: PREV,
  carryOpen: ["C1-10", "C1-13"]
});

check("Y4: repeated phase failures fold into one finding with every run as evidence", () => {
  const code = r.findings.filter((f) => f.kind === "phase-fail" && f.phase === "code");
  assert.equal(code.length, 1, "two runs, same failure signature once ids and paths are scrubbed");
  assert.match(code[0].text, /code failed 2×/);
  assert.equal(code[0].evidence.length, 2);
});

check("Y4: HARD score failures rank first and become the lead candidate", () => {
  assert.equal(r.findings[0].severity, "hard");
  assert.equal(r.findings[0].metric, "B6");
  assert.equal(r.candidates[0].target, METRIC_CANDIDATES.B6.target);
  assert.equal(r.candidates[0].class, "code");
  assert.equal(
    r.candidates[0].from.length,
    2,
    "champion and challenger B6 both point at the one candidate"
  );
});

check("Y4: a pass→fail metric against the previous cycle is a regression finding", () => {
  const reg = r.findings.find((f) => f.kind === "score-regression");
  assert.ok(reg && reg.metric === "B5" && reg.role === "champion");
});

check("Y4: ledger failures only from inside the cycle window, grouped", () => {
  const led = r.findings.filter((f) => f.kind === "ledger-fail");
  assert.equal(led.length, 1);
  assert.match(led[0].text, /^2 section item\(s\) in opus: only N inline citation/);
  assert.equal(r.inputs.ledger_failures_in_window, 2);
});

check("Y4: wedges, warnings, debt and minutes are all recorded", () => {
  assert.ok(r.findings.some((f) => f.kind === "infra-wedge" && /benny down/.test(f.text)));
  assert.ok(r.findings.some((f) => f.kind === "phase-warn" && /fence repair/.test(f.text)));
  assert.ok(r.candidates.some((c) => c.target === "markdown fence / diagram output"));
  assert.ok(r.findings.some((f) => f.kind === "debt" && /2 carry item/.test(f.text)));
  assert.equal(r.minutes.code, 60);
});

check("Y4 R31: no path and no session id survive into any emitted text", () => {
  const texts = [...r.findings.map((f) => f.text), ...r.candidates.map((c) => c.target)];
  for (const t of texts) assert.deepEqual(lintFree(t), [], t);
  assert.equal(scrub("see C:\\Users\\a\\b.txt id 059b4293aa"), "see <path> id <id>");
  assert.deepEqual(lintFree("25153851 bytes"), [], "a byte count is not an id");
  assert.deepEqual(lintFree("C:\\Users\\x"), ["absolute path"]);
  assert.deepEqual(lintFree("sid 3f2a9c1b"), ["hex id"]);
});

check(
  "Y4 R31 backstop: an unscrubbed field carrying a path stops the miner (never written)",
  () => {
    const bad = [
      run("p/x.json", "2026-11-23T00:00:00Z", "2026-11-23T01:00:00Z", [
        { id: String.raw`C:\Users\someone\notes`, ok: false, gate: gate("fail", "x") }
      ])
    ];
    assert.throws(() => mineRetro({ cycle: "C1", runs: bad }), /R31/);
  }
);

check("Y4: deterministic — same inputs, same output", () => {
  const again = mineRetro({
    cycle: "C1",
    runs: C1_RUNS,
    ledger: LEDGER,
    scores: SCORES,
    prevScores: PREV,
    carryOpen: ["C1-10", "C1-13"]
  });
  assert.deepEqual(again, r);
});

// ── Y6 ──
const NOW = new Date("2026-11-24T12:00:00Z");
const base = {
  after: "C1",
  lastRunAt: "2026-11-23T21:51:00Z",
  sessionsAtCycle: 481,
  retro: r,
  latest: {
    sad: { method: "TOGAF EPIC V7 SAD", edition: "e1" },
    book: { method: "V2", edition: "e1" },
    updated: "x"
  },
  now: NOW
};

check("Y6: trigger fires at >= 25 new sessions OR a week, whichever first (signed plan)", () => {
  assert.equal(buildNext({ ...base, sessionsNow: 506 }).trigger.fired, true);
  assert.equal(buildNext({ ...base, sessionsNow: 490 }).trigger.fired, false);
  assert.equal(
    buildNext({ ...base, sessionsNow: 490, now: new Date("2026-12-01T00:00:00Z") }).trigger.fired,
    true
  );
  assert.equal(SIGNED_TRIGGER.new_sessions_ge, 25);
});

check(
  "Y6: manual go until 2 clean cycles AND a signed standing trigger — never auto by default",
  () => {
    const out = (id, status, phases = ["sad"]) => ({
      id,
      status,
      phases: phases.map((p) => ({ id: p, verdict: status }))
    });
    const clean = (id) => ({
      id,
      closed: true,
      manifest: {
        outputs: [out("O4", "pass", ["code"]), out("O5", "warn"), { id: "O9", status: "present" }]
      }
    });
    assert.equal(buildNext({ ...base, sessionsNow: 500 }).start_mode, "manual");
    const two = [clean("C1"), clean("C2")];
    const n = buildNext({ ...base, after: "C2", sessionsNow: 500, cycles: two });
    assert.equal(n.start_mode, "manual");
    assert.match(n.start_mode_why, /no owner signature/);
    const s = buildNext({
      ...base,
      after: "C2",
      sessionsNow: 500,
      cycles: two,
      standingSignature: { signed_by: "owner", signed_quote: "auto from now" }
    });
    assert.equal(s.start_mode, "auto");
    assert.deepEqual(
      cleanCycles([
        clean("C1"),
        { id: "C2", closed: true, manifest: { outputs: [{ status: "fail" }] } },
        { id: "C3", closed: false, manifest: { outputs: [] } }
      ]),
      ["C1"],
      "a failed output or an open cycle is not clean"
    );
  }
);

// verifier send-back 2026-11-29 (optimus): vacuity + the auto gate's own count
check("Y6: 0 of 0, not_run and unjudged are never clean; an external fail is not clean", () => {
  const out = (id, status) => ({ id, status, phases: [{ id: "sad", verdict: status }] });
  const c = (id, outputs) => ({ id, closed: true, manifest: { outputs } });
  assert.deepEqual(cleanCycles([c("C0", [])]), [], "empty outputs = 0 of 0");
  assert.deepEqual(
    cleanCycles([
      c("C1", [
        { id: "O9", status: "present" },
        { id: "O12", status: "self" }
      ])
    ]),
    [],
    "no phase-backed output"
  );
  assert.deepEqual(
    cleanCycles([c("C2", [out("O4", "pass"), out("O5", "not_run")])]),
    [],
    "not_run"
  );
  assert.deepEqual(
    cleanCycles([c("C3", [out("O4", "pass"), out("O5", "unjudged")])]),
    [],
    "unjudged"
  );
  assert.deepEqual(
    cleanCycles([c("C4", [out("O4", "pass"), { id: "O8", status: "fail" }])]),
    [],
    "external fail"
  );
  assert.deepEqual(
    cleanCycles([c("C4b", [out("O4", "pass"), { id: "O13", status: "partial" }])]),
    [],
    "a partial music run is not clean (T-034)"
  );
  assert.deepEqual(cleanCycles([{ id: "C5", closed: true }]), [], "no manifest");
  assert.deepEqual(
    cleanCycles([{ ...c("C6", [out("O4", "pass"), out("O5", "warn")]), closed: false }]),
    [],
    "an open cycle with perfect outputs is still not clean"
  );
  const vac = [
    c("C0", []),
    c("C1", [out("O1", "unjudged"), out("O4", "not_run"), { id: "O9", status: "not_built" }])
  ];
  const sig = { signed_by: "owner", signed_quote: "auto from now" };
  assert.equal(
    buildNext({ ...base, after: "C1", sessionsNow: 500, cycles: vac, standingSignature: sig })
      .start_mode,
    "manual",
    "the verifier's vacuous pair must not unlock auto"
  );
});

check("Y6: one clean cycle + a signed standing trigger is still manual (2 are required)", () => {
  const one = [
    {
      id: "C1",
      closed: true,
      manifest: {
        outputs: [{ id: "O4", status: "pass", phases: [{ id: "code", verdict: "pass" }] }]
      }
    }
  ];
  const n = buildNext({
    ...base,
    after: "C1",
    sessionsNow: 500,
    cycles: one,
    standingSignature: { signed_by: "owner", signed_quote: "auto from now" }
  });
  assert.equal(n.start_mode, "manual");
  assert.match(n.start_mode_why, /1 of 2 clean cycles/);
});

check(
  "Y6: one change class per promotion — the challenger tries the lead candidate's class",
  () => {
    const n = buildNext({ ...base, sessionsNow: 500 });
    assert.equal(n.cycle, "C2");
    assert.equal(n.challenger.change_class, "code");
    assert.equal(n.challenger.lead_candidate.target, METRIC_CANDIDATES.B6.target);
    assert.deepEqual(Object.keys(n.champion).sort(), ["book", "sad"]);
    assert.throws(() => buildNext({ ...base, after: "one" }), /C<n>/);
  }
);

console.log(`PASS ${pass} checks`);
