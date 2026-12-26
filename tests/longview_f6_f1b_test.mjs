// T-050 F6d + F1b (C2 resume, 2026-12-21).
// F6d: Benny ran deaf (alive, nothing listening) and the run waited 90 min for it.
//      A refused connection that lasts past the supervisor's restart window now stops
//      the wait with "restart Benny"; a slow (busy) Benny is still waited for.
// F1b: one card set = one model's conclusions; a new model re-derives from sessions
//      into a new workspace (owner rule 2026-12-21).
// Run: node tests/longview_f6_f1b_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_NOT_LISTENING_GRACE_MS,
  bennyState,
  notListeningGraceMs,
  probeErrorCode,
  trackNotListening
} from "../scripts/longview/lib/infra_state.mjs";
import {
  cardModelCounts,
  modelMixMessage,
  modelMixVerdict
} from "../scripts/longview/lib/model_lineage.mjs";
import { desiredCodeSrc, ensureJunction, junctionPlan } from "../scripts/longview/lib/code_src.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
const t = async (name, fn) => {
  await fn();
  n++;
  console.log("ok", name);
};

// ── F6d ──────────────────────────────────────────────────────────────────────
await t("states: up / busy / not_listening / down", () => {
  assert.equal(bennyState({ ok: true }), "up");
  assert.equal(bennyState({ ok: false, code: "TIMEOUT" }), "busy");
  assert.equal(bennyState({ ok: false, code: "ECONNREFUSED" }), "not_listening");
  assert.equal(bennyState({ ok: false, code: "ENOTFOUND" }), "down");
  assert.equal(bennyState({ ok: false, status: 500 }), "down");
});

await t("a real refused port classifies as not_listening", async () => {
  // bind then close to get a port nothing listens on
  const port = await new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  let code = "";
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(4000) });
  } catch (e) {
    code = probeErrorCode(e);
  }
  assert.equal(bennyState({ ok: false, code }), "not_listening");
});

await t("a real stalled server classifies as busy", async () => {
  // accepts the connection, never answers (a busy event loop)
  const srv = net.createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  let code = "";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300);
  try {
    await fetch(`http://127.0.0.1:${srv.address().port}/api/health`, { signal: ctrl.signal });
  } catch (e) {
    code = probeErrorCode(e);
  } finally {
    clearTimeout(timer);
    srv.close();
  }
  assert.equal(bennyState({ ok: false, code }), "busy");
});

await t("replay C2: 90 min of refused connections gives up at the grace, not at 90 min", () => {
  const grace = DEFAULT_NOT_LISTENING_GRACE_MS;
  let since = null;
  let gaveUpAt = null;
  for (let m = 0; m <= 90; m++) {
    const r = trackNotListening(since, "not_listening", m * 60000, grace);
    since = r.since;
    if (r.giveUp) {
      gaveUpAt = m;
      break;
    }
  }
  assert.equal(gaveUpAt, grace / 60000);
});

await t("busy never gives up early; a listening blip resets the streak", () => {
  const grace = 10 * 60000;
  let since = null;
  for (let m = 0; m <= 90; m++) {
    const r = trackNotListening(since, "busy", m * 60000, grace);
    assert.equal(r.giveUp, false);
    since = r.since;
  }
  // supervisor restart: refused for 2 min, then up
  let s2 = trackNotListening(null, "not_listening", 0, grace).since;
  s2 = trackNotListening(s2, "not_listening", 2 * 60000, grace).since;
  const back = trackNotListening(s2, "up", 3 * 60000, grace);
  assert.deepEqual(back, { since: null, giveUp: false });
});

await t("grace is env-tunable, default 10 min", () => {
  assert.equal(notListeningGraceMs({}), 10 * 60000);
  assert.equal(notListeningGraceMs({ LONGVIEW_NOT_LISTENING_GRACE_MS: "120000" }), 120000);
  assert.equal(notListeningGraceMs({ LONGVIEW_NOT_LISTENING_GRACE_MS: "nope" }), 10 * 60000);
});

await t("pipeline wiring: probe keeps the error code and the wait uses the tracker", () => {
  const src = fs.readFileSync(path.join(root, "scripts/longview/pipeline.mjs"), "utf8");
  assert.match(src, /code: probeErrorCode\(e\)/);
  assert.match(src, /benny_state: bennyState\(benny\)/);
  assert.match(src, /trackNotListening\(since, h\.benny_state/);
});

// ── F1b ──────────────────────────────────────────────────────────────────────
function cardsDir(metas) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lv-cards-"));
  metas.forEach((m, i) => {
    fs.writeFileSync(path.join(d, `s${i}.json`), "{}");
    fs.writeFileSync(path.join(d, `s${i}.meta.json`), JSON.stringify(m));
  });
  return d;
}

await t("card counts come from .meta.json only, by model", () => {
  const d = cardsDir([{ model: "A" }, { model: "A" }, { model: "B" }, {}]);
  assert.deepEqual(cardModelCounts(d), { A: 2, B: 1, unknown: 1 });
  assert.deepEqual(cardModelCounts(path.join(d, "missing")), {});
});

await t("same model may top up; another model may not (unless allowed)", () => {
  assert.deepEqual(modelMixVerdict({ A: 447 }, "A"), { ok: true, other: 0 });
  assert.deepEqual(modelMixVerdict({}, "A"), { ok: true, other: 0 });
  assert.deepEqual(modelMixVerdict({ A: 447 }, "B"), { ok: false, other: 447 });
  assert.deepEqual(modelMixVerdict({ A: 440, B: 7 }, "B", true), { ok: true, other: 440 });
});

await t("the stop message points to a new workspace, not a re-run over old cards", () => {
  const msg = modelMixMessage({ A: 447 }, "B", "longview_v5");
  assert.match(msg, /447 by A/);
  assert.match(msg, /NEW workspace/);
  assert.match(msg, /--allow-model-mix/);
});

await t("map wiring: the guard runs before the queue and stops the phase", () => {
  const src = fs.readFileSync(path.join(root, "scripts/longview/longview.mjs"), "utf8");
  const guard = src.indexOf("modelMixVerdict(byModel, config.LONGVIEW_MODEL");
  const queue = src.indexOf("const queue = inventory.filter");
  assert.ok(guard > 0 && guard < queue, "guard must run before the map queue is built");
  assert.match(src.slice(guard, queue), /if \(!mix\.ok\)[\s\S]*return;/);
});

// ── F6g ──────────────────────────────────────────────────────────────────────
await t("code source is explicit: env wins, else the repo running the pipeline", () => {
  assert.equal(
    desiredCodeSrc({ LONGVIEW_CODE_SRC: "C:/x/C2" }, "C:/y/T050b"),
    path.resolve("C:/x/C2")
  );
  assert.equal(desiredCodeSrc({}, "C:/y/T050b"), path.resolve("C:/y/T050b"));
});

await t(
  "replay 11-17 link: a junction to the wrong tree is re-pointed; its old target is untouched",
  () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "lv-src-"));
    const oldTree = path.join(d, "onedrive-main");
    const newTree = path.join(d, "C2");
    fs.mkdirSync(oldTree);
    fs.mkdirSync(newTree);
    fs.writeFileSync(path.join(oldTree, "keep.txt"), "must survive");
    const link = path.join(d, "prime-silo");
    fs.symlinkSync(oldTree, link, "junction");
    assert.equal(junctionPlan(link, newTree).action, "retarget");
    const r = ensureJunction(link, newTree);
    assert.equal(r.ok, true);
    assert.equal(r.action, "retarget");
    assert.equal(junctionPlan(link, newTree).action, "keep");
    assert.equal(fs.readFileSync(path.join(oldTree, "keep.txt"), "utf8"), "must survive");
  }
);

await t("a real folder in the link place is refused, never deleted", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lv-src-"));
  const real = path.join(d, "prime-silo");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "x.txt"), "x");
  const r = ensureJunction(real, d);
  assert.equal(r.ok, false);
  assert.equal(r.action, "refuse");
  assert.ok(fs.existsSync(path.join(real, "x.txt")));
});

await t("missing link is created", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lv-src-"));
  const tree = path.join(d, "C2");
  fs.mkdirSync(tree);
  const r = ensureJunction(path.join(d, "prime-silo"), tree);
  assert.equal(r.ok, true);
  assert.equal(r.action, "create");
});

await t("runCode wiring: the link is ensured every run, not only when missing", () => {
  const src = fs.readFileSync(path.join(root, "scripts/longview/longview.mjs"), "utf8");
  assert.match(src, /const link = ensureJunction\(target, codeSrc\);/);
  assert.doesNotMatch(src, /if \(!fs\.existsSync\(target\)\) \{\s*\/\/ Junction/);
});

console.log(`${n} passed`);
