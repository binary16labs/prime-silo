#!/usr/bin/env node
// LONGVIEW V8 cycle CLI (EP-Y Y0). The pipeline writes a cycle with `pipeline.mjs --cycle`;
// this CLI builds one from several runs (a cycle that needed re-runs, like C0) and shows cycles.
//
//   node scripts/longview/cycle.mjs outputs                  # write/refresh cycles/OUTPUTS.json
//   node scripts/longview/cycle.mjs manifest --run <record.json> [--run ...] [--edition <dir>]
//        [--cycle C<n>] [--evidence O8=pass:<ref>] [--dry-run]
//   node scripts/longview/cycle.mjs show [C<n>]              # one-line-per-output view
//   node scripts/longview/cycle.mjs judge [--rubric <file>] [--json]   # T-047 judge bundle sha (CTQ-5)
//   node scripts/longview/cycle.mjs score --edition <dir> [--run <record>] [--cycle Cn] [--against <dir>] [--save] [--json]   # Y2 scorecard
//   node scripts/longview/cycle.mjs preflight [--for C<n>] [--only a,b] [--save] [--json]   # Y1: every check pass/fail, exit 1 on any fail
// Carry-forward ledger (Y3, cycles/CARRY.jsonl, append-only):
//   node scripts/longview/cycle.mjs carry check C<n>         # nothing-lost check (exit 1 if anything unaccounted)
//   node scripts/longview/cycle.mjs carry add --cycle C<n> --item "<text>" --owner <who> [--source <s>]
//   node scripts/longview/cycle.mjs carry set <id> done --ref <commit|edition|ticket>
//   node scripts/longview/cycle.mjs carry set <id> carried --cycle C<n+1> --note "<why>"
//   node scripts/longview/cycle.mjs carry set <id> dropped --signed-quote "<owner's words>"   (owner only)
//   node scripts/longview/cycle.mjs carry forward C<n> --note "<why>"   # carry every unaccounted C<n> item into C<n+1>
//   node scripts/longview/cycle.mjs run [--dry-run] | status   # T-101: the whole next cycle by itself (cycle_run.mjs)
//   node scripts/longview/cycle.mjs close C<n> [--by <who>]  # writes C<n>.closed.json only if the check passes
//
// Paths may be absolute or relative to the workspace (LONGVIEW_WORKSPACE under BENNY_HOME).
import fs from "fs";
import path from "path";
import { workspaceDir } from "./lib/config.mjs";
import { buildCycle, listCycles, writeOutputsCatalogue } from "./lib/cycle.mjs";
import { appendCarry, closeCheck, closeCycle, foldCarry, readCarry } from "./lib/carry.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const all = (n) => args.flatMap((a, i) => (a === `--${n}` && args[i + 1] ? [args[i + 1]] : []));
const opt = (n) => all(n)[0] ?? null;
const has = (n) => args.includes(`--${n}`);
const ws = workspaceDir();
const cyclesDir = path.join(ws, "longview", "cycles");
const abs = (p) => (path.isAbsolute(p) ? p : path.join(ws, p));
const MARK = {
  pass: "✓",
  warn: "⚠",
  fail: "✗",
  not_run: "·",
  unjudged: "?",
  pending: "…",
  not_built: "○",
  present: "■",
  self: "◆"
};

function show(id) {
  const ns = listCycles(cyclesDir);
  const cid = id || (ns.length ? `C${ns[ns.length - 1]}` : null);
  if (!cid) return console.log("no cycles yet");
  const m = JSON.parse(fs.readFileSync(path.join(cyclesDir, `${cid}.json`), "utf8"));
  if (m.schema !== "longview.cycle/1")
    return console.log(`${cid}: ${m.schema || "unknown schema"} (pre-V8 seed; no outputs list)`);
  console.log(
    `${m.cycle} · ${m.workflow} · ${m.created} · edition ${m.edition?.name ?? "none"} · previous ${m.previous?.cycle ?? "none"} · closed ${m.closed}`
  );
  for (const o of m.outputs) {
    const why = o.phases
      ? o.phases
          .filter((p) => p.verdict !== "pass")
          .map((p) => `${p.id}:${p.verdict}`)
          .join(" ")
      : o.check || o.file || "";
    console.log(
      `  ${MARK[o.status] ?? "?"} ${o.id.padEnd(3)} ${o.status.padEnd(9)} ${o.name}${why ? `  — ${why}` : ""}`
    );
  }
}

function printCheck(c) {
  const t = c.tally;
  console.log(
    `${c.ok ? "✓" : "✗"} ${c.cycle} nothing-lost: ${c.unaccounted.length} unaccounted · ${t.done} done · ${t.dropped} dropped · ${t.carried_forward} carried forward · ${t.later} later · ${c.problems.length} ledger problems`
  );
  if (c.unaccounted.length) console.log(`  unaccounted: ${c.unaccounted.join(" ")}`);
  for (const p of c.problems)
    console.log(`  line ${p.line}${p.id ? ` (${p.id})` : ""}: ${p.problem}`);
}

// T-063: the ledger is append-only and a done line can never be corrected, so text must arrive
// whole. When a shell splits a quoted value (12-25: `cmd //c` with escaped quotes), node gets the
// first word with a leading quote and the rest as stray words — 56 lines lost their reason text.
// Refuse both signs before anything is written.
const CARRY_TEXT = ["ref", "note", "item", "signed-quote", "owner", "source", "cycle"];
const CARRY_POSITIONALS = { check: 1, add: 0, set: 2, forward: 1 };
function carryQuotingProblems(argv) {
  const p = [];
  const takesValue = new Set(CARRY_TEXT.map((n) => `--${n}`));
  let positional = 0;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (takesValue.has(a)) {
      const v = argv[i + 1];
      if (typeof v === "string" && (/^["']/.test(v) || v.includes('\\"')))
        p.push(
          `${a} value starts with a quote or holds \\" — the shell split it; pass the text as one argument`
        );
      i++;
    } else if (!a.startsWith("--")) positional++;
  }
  const want = CARRY_POSITIONALS[argv[1]];
  if (want != null && positional > want)
    p.push(
      `${positional - want} stray word(s) after the command — a quoted value was split by the shell`
    );
  return p;
}

function carry(sub) {
  const file = path.join(cyclesDir, "CARRY.jsonl");
  const quoting = carryQuotingProblems(args);
  if (quoting.length) {
    for (const q of quoting) console.error(`✗ carry: ${q}`);
    process.exitCode = 2;
    return;
  }
  if (sub === "check") {
    const c = closeCheck(readCarry(file), args[2]);
    printCheck(c);
    if (!c.ok) process.exitCode = 1;
  } else if (sub === "add") {
    const cyc = opt("cycle");
    const { items } = foldCarry(readCarry(file));
    const k =
      Math.max(
        0,
        ...[...items.keys()]
          .filter((id) => id.startsWith(`${cyc}-`))
          .map((id) => Number(id.split("-")[1]))
      ) + 1;
    const e = appendCarry(file, {
      cycle: cyc,
      id: `${cyc}-${String(k).padStart(2, "0")}`,
      state: "open",
      item: opt("item"),
      owner: opt("owner"),
      source: opt("source") || "cli"
    });
    console.log(`opened ${e.id}`);
  } else if (sub === "set") {
    const [id, state] = [args[2], args[3]];
    const { items } = foldCarry(readCarry(file));
    const prev = items.get(id);
    const e = appendCarry(file, {
      id,
      state,
      cycle: opt("cycle") || prev?.cycle,
      ...(opt("ref") ? { ref: opt("ref") } : {}),
      ...(opt("note") ? { note: opt("note") } : {}),
      ...(state === "dropped" ? { signed_by: "owner", signed_quote: opt("signed-quote") } : {})
    });
    console.log(`${e.id} → ${e.state} (${e.cycle})`);
  } else if (sub === "forward") {
    const from = args[2];
    const note = opt("note");
    if (!note) throw new Error("carry forward needs --note (why these items move on)");
    const to = `C${Number(from.slice(1)) + 1}`;
    const c = closeCheck(readCarry(file), from);
    if (c.problems.length) {
      printCheck(c);
      throw new Error("fix the ledger problems first — a bad line could hide an item");
    }
    for (const id of c.unaccounted) appendCarry(file, { id, state: "carried", cycle: to, note });
    console.log(`carried ${c.unaccounted.length} item(s) from ${from} into ${to}`);
  } else throw new Error("carry wants: check | add | set | forward");
}

if (cmd === "run" || cmd === "status") {
  await import("./cycle_run.mjs");
} else if (cmd === "outputs") {
  const r = writeOutputsCatalogue(cyclesDir);
  console.log(`${r.wrote ? "wrote" : "unchanged"} ${r.path} sha256 ${r.sha256.slice(0, 12)}`);
} else if (cmd === "manifest") {
  const evidence = {};
  for (const e of all("evidence")) {
    const m = /^(O\d+)=([a-z_]+)(?::(.*))?$/.exec(e);
    if (!m) throw new Error(`--evidence wants O<n>=<status>[:ref], got ${e}`);
    evidence[m[1]] = { status: m[2], ref: m[3] ?? null };
  }
  const ed = opt("edition");
  const {
    manifest,
    path: p,
    wrote
  } = buildCycle({
    workspace: ws,
    runFiles: all("run").map(abs),
    editionDir: ed ? abs(ed) : null,
    cycle: opt("cycle"),
    evidence,
    write: !has("dry-run")
  });
  if (has("json")) console.log(JSON.stringify(manifest, null, 2));
  console.log(`${wrote ? "wrote" : "dry-run, not written:"} ${p}`);
  console.log(
    `  summary: ${Object.entries(manifest.summary)
      .map(([k, v]) => `${v} ${k}`)
      .join(
        ", "
      )} · hashed ${manifest.hashed.length} files · previous ${manifest.previous?.cycle ?? "none"}`
  );
} else if (cmd === "score") {
  // Y2: score an edition against the signed rubric; --against <edition> compares champion vs challenger.
  const { scoreEdition, recommend, sameInputs } = await import("./lib/scorecard.mjs");
  const { loadEras } = await import("./lib/eras.mjs");
  const { projectRoot } = await import("./lib/config.mjs");
  const rubricFile = opt("rubric")
    ? path.resolve(opt("rubric"))
    : path.join(projectRoot, "delivery", "rubrics", "longview-rubric-v1.json");
  const { eras, why } = loadEras();
  if (!eras.length) throw new Error(`cannot score eras: ${why}`);
  const one = (dir) =>
    scoreEdition({
      rubricFile,
      workspace: ws,
      editionDir: abs(dir),
      runFiles: all("run").map(abs),
      cycle: opt("cycle"),
      eras
    });
  const s = one(opt("edition"));
  const print = (x) => {
    console.log(
      `${x.status} · ${x.edition.name} (${x.edition.role}) · rubric v${x.rubric.version} ${x.rubric.signed ? "signed" : `NOT SIGNED — ${x.rubric.why}`} · ${x.tally.pass} pass · ${x.tally.fail} fail · ${x.tally.na} n/a`
    );
    for (const m of x.metrics)
      console.log(
        `  ${{ pass: "✓", fail: "✗", "n/a": "·" }[m.verdict]} ${m.id}${m.hard ? "*" : " "} ${String(m.value ?? "—").padEnd(22)} ${m.detail}`
      );
  };
  const results = [s];
  if (opt("against")) {
    const c = one(opt("against"));
    results.push(c);
    const same = sameInputs(s._manifest, c._manifest);
    print(s);
    print(c);
    if (!same.ok) {
      console.error(`refused: ${same.why}`);
      process.exitCode = 1;
    } else {
      const r = recommend(s, c, { signed: s.rubric.signed });
      console.log(
        `recommendation: ${r.recommend ? "PROMOTE (owner signs)" : "keep the champion"} — ${r.why}`
      );
    }
  } else print(s);
  // T-047 CTQ-5: fail closed when the judge changed after the owner signed it.
  for (const r of results)
    if (r.status === "INVALID_JUDGE_TAMPER") {
      console.error(`refused: INVALID_JUDGE_TAMPER — ${r.judge.why}`);
      process.exitCode = 1;
    }
  if (has("json"))
    console.log(
      JSON.stringify(
        results.map(({ _manifest, ...r }) => r),
        null,
        2
      )
    );
  if (has("save"))
    for (const r of results) {
      const { _manifest, ...rec } = r;
      const p = path.join(
        cyclesDir,
        `${r.cycle || "unscored"}.score.${r.edition.name}.${rec.at.replace(/[:.]/g, "-")}.json`
      );
      fs.writeFileSync(p, JSON.stringify(rec, null, 2) + "\n", { flag: "wx" });
      console.log(`saved ${p}`);
    }
} else if (cmd === "judge") {
  // T-047 CTQ-5: print the judge bundle (rubric + scorer import closure) and its signed state.
  // The owner signs the printed judge_bundle_sha256; nothing here writes a signature.
  const { judgeBundleStatus, signatureFileFor } = await import("./lib/judge_bundle.mjs");
  const { projectRoot } = await import("./lib/config.mjs");
  const rubricFile = opt("rubric")
    ? path.resolve(opt("rubric"))
    : path.join(projectRoot, "delivery", "rubrics", "longview-rubric-v1.json");
  const st = judgeBundleStatus(rubricFile);
  if (has("json"))
    console.log(
      JSON.stringify(
        {
          verdict: st.verdict,
          judge_bundle_sha256: st.sha256,
          files: st.bundle.files,
          why: st.why,
          changed: st.changed || []
        },
        null,
        2
      )
    );
  else {
    console.log(
      `judge ${st.verdict} · judge_bundle_sha256 ${st.sha256}${st.why ? ` · ${st.why}` : ""}`
    );
    for (const f of st.bundle.files) console.log(`  ${f.sha256.slice(0, 12)}  ${f.path}`);
    if (!st.signed)
      console.log(
        `  signature file (owner-signed, transcribed): ${path.relative(projectRoot, signatureFileFor(rubricFile))}`
      );
  }
  if (st.verdict === "INVALID_JUDGE_TAMPER") process.exitCode = 1;
} else if (cmd === "preflight") {
  const { realPreflight, printPreflight } = await import("./lib/preflight_ctx.mjs");
  const only = opt("only")
    ? opt("only")
        .split(",")
        .map((s) => s.trim())
    : null;
  const r = await realPreflight({ target: opt("for"), only, save: has("save") });
  if (has("json")) console.log(JSON.stringify(r, null, 2));
  else printPreflight(r);
  if (!r.ok) process.exitCode = 1;
} else if (cmd === "show") {
  show(args[1]);
} else if (cmd === "carry") {
  carry(args[1]);
} else if (cmd === "close") {
  const r = closeCycle({ workspace: ws, cycle: args[1], by: opt("by") });
  printCheck(r.check);
  if (r.closed) console.log(`closed ${args[1]} → ${r.path}`);
  else {
    console.error(`${args[1]} NOT closed: nothing-lost check failed`);
    process.exitCode = 1;
  }
} else if (cmd === "retro") {
  // Y4: mine C<n>'s run records + ledger + scorecards → cycles/C<n>.retro.json (append-only).
  const { mineRetro } = await import("./lib/retro.mjs");
  const cid = args[1];
  if (!/^C\d+$/.test(cid || ""))
    throw new Error(
      "usage: cycle.mjs retro C<n> --run <record> [--run ...] [--score <file>] [--prev-score <file>] [--carry] [--dry-run]"
    );
  const read = (f) => ({
    file: path.relative(ws, abs(f)).replace(/\\/g, "/"),
    rec: JSON.parse(fs.readFileSync(abs(f), "utf8"))
  });
  const runs = all("run").map(read);
  if (!runs.length) throw new Error("retro needs at least one --run record");
  const ledgerFile = path.join(ws, "longview", "ledger.jsonl");
  const ledger = fs.existsSync(ledgerFile)
    ? fs
        .readFileSync(ledgerFile, "utf8")
        .split(/\r?\n/)
        .flatMap((l) => {
          try {
            return l.trim() ? [JSON.parse(l)] : [];
          } catch {
            return [];
          }
        })
    : [];
  const carryFile = path.join(cyclesDir, "CARRY.jsonl");
  const { items } = foldCarry(readCarry(carryFile));
  const carryOpen = [...items.values()]
    .filter((i) => i.state === "open" || i.state === "carried")
    .map((i) => i.id);
  const r = mineRetro({
    cycle: cid,
    runs,
    ledger,
    scores: all("score").map(read),
    prevScores: all("prev-score").map(read),
    carryOpen
  });
  const out = path.join(cyclesDir, `${cid}.retro.json`);
  console.log(
    `${cid} retro: ${Object.entries(r.summary)
      .map(([k, v]) => `${v} ${k}`)
      .join(" · ")} · ${r.candidates.length} candidate(s)`
  );
  for (const f of r.findings.slice(0, 15))
    console.log(`  ${f.severity.padEnd(5)} ${f.id} ${f.text}`);
  for (const c of r.candidates)
    console.log(
      `  → ${c.id} [${c.class}] ${c.target} (${c.severity}, ${c.from.length} finding(s))`
    );
  if (has("dry-run")) console.log(`dry-run, not written: ${out}`);
  else {
    fs.writeFileSync(out, JSON.stringify(r, null, 2) + "\n", { flag: "wx" }); // append-only: never rewritten
    console.log(`wrote ${out}`);
    if (has("carry")) {
      // hard/fail candidates become open carry items (owner-dropped only); skip a target already open
      const openText = new Set(
        [...items.values()].filter((i) => i.state === "open").map((i) => String(i.item || ""))
      );
      for (const c of r.candidates.filter((c) => c.severity === "hard" || c.severity === "fail")) {
        const item = `RETRO ${cid} [${c.class}] ${c.target} — from ${c.from.join(", ")} (cycles/${cid}.retro.json)`;
        if ([...openText].some((t) => t.includes(`[${c.class}] ${c.target}`))) continue;
        const { items: now } = foldCarry(readCarry(carryFile));
        const k =
          Math.max(
            0,
            ...[...now.keys()]
              .filter((id) => id.startsWith(`${cid}-`))
              .map((id) => Number(id.split("-")[1]))
          ) + 1;
        const e = appendCarry(carryFile, {
          cycle: cid,
          id: `${cid}-${String(k).padStart(2, "0")}`,
          state: "open",
          item,
          owner: "claude",
          source: "retro"
        });
        console.log(`  carry ${e.id} opened`);
      }
    }
  }
} else if (cmd === "next") {
  // Y6: plan C<n+1> → cycles/NEXT.json. Plans only — never schedules or starts a run.
  const { buildNext } = await import("./lib/next.mjs");
  const { CHECK_IDS } = await import("./lib/preflight.mjs");
  const after = opt("after");
  const readJ = (p, d = null) => {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return d;
    }
  };
  const cycles = listCycles(cyclesDir).map((k) => ({
    id: `C${k}`,
    manifest: readJ(path.join(cyclesDir, `C${k}.json`)),
    closed: fs.existsSync(path.join(cyclesDir, `C${k}.closed.json`))
  }));
  const runs = all("run")
    .map((f) => readJ(abs(f)))
    .filter(Boolean);
  const lastRunAt =
    runs
      .map((r) => r.finishedAt || r.startedAt)
      .filter(Boolean)
      .sort()
      .pop() || null;
  const inv = readJ(path.join(ws, "longview", "inventory.json"), []);
  const atCycle = opt("sessions-at-cycle") ? Number(opt("sessions-at-cycle")) : null;
  const { items } = foldCarry(readCarry(path.join(cyclesDir, "CARRY.jsonl")));
  const nextDoc = buildNext({
    after,
    lastRunAt,
    sessionsNow: Array.isArray(inv) ? inv.length : null,
    sessionsAtCycle: atCycle,
    cycles,
    retro: readJ(path.join(cyclesDir, `${after}.retro.json`)),
    carryOpen: [...items.values()]
      .filter((i) => i.state === "open" || i.state === "carried")
      .map((i) => i.id),
    latest: readJ(path.join(ws, "data_out", "LATEST.json"), {}),
    recommendation: opt("recommendation")
      ? { recommend: opt("recommendation") === "promote", why: opt("why") || "" }
      : null,
    preflightChecks: CHECK_IDS,
    standingSignature: readJ(path.join(cyclesDir, "STANDING-TRIGGER.signature.json"))
  });
  const out = path.join(cyclesDir, "NEXT.json");
  console.log(
    `${nextDoc.cycle} after ${nextDoc.after}: trigger ${nextDoc.trigger.fired ? "FIRED" : "not yet"} (${nextDoc.trigger.why}) · start ${nextDoc.start_mode} — ${nextDoc.start_mode_why}`
  );
  console.log(
    `  challenger change class: ${nextDoc.challenger.change_class ?? "none"} · ${nextDoc.candidates.length} candidate(s) · ${nextDoc.carry_open.length} carry open`
  );
  if (has("dry-run")) console.log(`dry-run, not written: ${out}`);
  else {
    // NEXT.json is the one live plan; every previous plan is kept, append-only, in NEXT.history.jsonl
    if (fs.existsSync(out))
      fs.appendFileSync(
        path.join(cyclesDir, "NEXT.history.jsonl"),
        JSON.stringify(readJ(out)) + "\n"
      );
    fs.writeFileSync(out, JSON.stringify(nextDoc, null, 2) + "\n");
    console.log(`wrote ${out}`);
  }
} else {
  console.error(
    "usage: cycle.mjs retro C<n> --run … | next --after C<n> [--run …] | preflight [--for Cn] [--only a,b] [--save] [--json] | carry check|add|set|forward … | close Cn | outputs | manifest --run <record> [--run ...] [--edition <dir>] [--cycle Cn] [--evidence O8=pass:ref] [--dry-run] [--json] | show [Cn]"
  );
  process.exit(1);
}
