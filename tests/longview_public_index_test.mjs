// T-082: a session that leaves the public set leaves the public search too.   node tests/longview_public_index_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  pruneIndex,
  pruneRollup,
  staleFiles,
  staleSources,
  withdrawnArea
} from "../scripts/longview/lib/public_index.mjs";

let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const PUB = "aaaaaaaa-1111-2222-3333-444444444444";
const GONE = "bbbbbbbb";
const card = (id) => `longview_card_${id.slice(0, 8)}.md`;
const make = () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "t082-"));
  const root = path.join(base, "pub");
  const privateRoot = path.join(base, "priv");
  const put = (rel, x) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof x === "string" ? x : JSON.stringify(x));
  };
  put("longview/inventory.json", [{ id: PUB }]);
  put(`data_in/${card(PUB)}`, "public card");
  put(`data_in/${card(GONE)}`, "withdrawn card");
  put("data_in/notes.md", "not a card");
  put("longview/rollups/ingested.json", [card(PUB), card(GONE)]);
  put("longview/rollups/graph_upserted.json", [PUB.slice(0, 8), GONE]);
  put("longview/rollups/vectors_ingested.json", [card(PUB)]);
  return { base, root, privateRoot, ids: [PUB] };
};
const run = (w, o = {}) => {
  const calls = [];
  const runIndex = (a) => {
    calls.push(a);
    return o.index || { ok: true, sources_moved: 1 };
  };
  const now = new Date("2026-12-29T14:00:00Z");
  return { calls, res: pruneIndex({ ws: "pub", ...w, dryRun: o.dryRun, runIndex, now }) };
};

check("only card documents of sessions that are not public now are stale", () => {
  const names = [card(PUB), card(GONE), "notes.md", card(GONE), null];
  assert.deepEqual(staleSources(names, [PUB]), [card(GONE)]);
});
check("an empty public list is refused, never read as 'everything left'", () => {
  for (const none of [[], [""], [null], ["not-an-id"]])
    assert.throws(() => staleSources([card(PUB)], none), /empty/);
});
check("rollups in both spellings lose the withdrawn session and keep the rest", () => {
  assert.deepEqual(pruneRollup(["aaaaaaaa", GONE], [PUB]), { kept: ["aaaaaaaa"], removed: 1 });
  assert.deepEqual(pruneRollup([card(PUB), card(GONE)], [PUB]).kept, [card(PUB)]);
});
check("a prune moves the card file aside, cleans the rollups and leaves nothing stale", () => {
  const w = make();
  const { res, calls } = run(w);
  assert.equal(res.ok, true);
  assert.equal(res.files, 1);
  assert.deepEqual(calls[0].ids, [PUB]);
  assert.deepEqual(staleFiles(w.root, w.ids), []);
  assert.deepEqual(fs.readdirSync(path.join(w.root, "data_in")).sort(), [card(PUB), "notes.md"]);
  const kept = path.join(w.privateRoot, "longview/withdrawn/2026-12-29T14-00-00-000Z/data_in");
  assert.equal(fs.readFileSync(path.join(kept, card(GONE)), "utf8"), "withdrawn card");
  fs.rmSync(w.base, { recursive: true });
});
check("withdrawn cards get an area of their cycle, so a card can be withdrawn twice", () => {
  assert.equal(withdrawnArea("pub", "C7"), "pub_withdrawn_c7");
  assert.equal(withdrawnArea("pub", "C8"), "pub_withdrawn_c8");
  for (const none of [undefined, ""]) assert.equal(withdrawnArea("pub", none), "pub_withdrawn");
  for (const bad of ["7", "C7 x", "../C7", "c7"])
    assert.throws(() => withdrawnArea("pub", bad), /not a cycle/);
});

check("when the graph or the vectors fail, files and rollups stay so the check still fails", () => {
  const w = make();
  const { res } = run(w, { index: { ok: false, errors: ["graph down"] } });
  assert.equal(res.ok, false);
  assert.deepEqual(staleFiles(w.root, w.ids), [card(GONE)]);
  assert.ok(fs.existsSync(path.join(w.root, "data_in", card(GONE))));
  fs.rmSync(w.base, { recursive: true });
});
check("a dry run counts and writes nothing", () => {
  const w = make();
  const lists = () =>
    ["ingested", "graph_upserted", "vectors_ingested"].map((f) =>
      fs.readFileSync(path.join(w.root, "longview/rollups", `${f}.json`), "utf8")
    );
  const before = lists();
  const { res } = run(w, { dryRun: true });
  assert.deepEqual(lists(), before); // M6: a dry run must not rewrite the lists
  assert.equal(res.files, 1);
  assert.equal(res.rollups["graph_upserted.json"], 1);
  assert.deepEqual(staleFiles(w.root, w.ids), [card(GONE)]);
  assert.equal(fs.existsSync(w.privateRoot), false);
  fs.rmSync(w.base, { recursive: true });
});
console.log(`longview_public_index_test: ${pass}/6 ok`);
