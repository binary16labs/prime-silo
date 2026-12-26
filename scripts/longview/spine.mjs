#!/usr/bin/env node
// T-059: Google Takeout on the spine. Deterministic, no model, no network, no GPU. Prints counts only.
//   node scripts/longview/spine.mjs build  [--export <id>] [--audience private|public|both]
//        [--promoted-dir F:\knowledge\takeout\promoted] [--decisions <decisions.jsonl>]
//        [--watched <watched.json>] [--media-from longview_v5] [--public-workspace longview_public]
//        [--out F:\knowledge\takeout\spine]
//   node scripts/longview/spine.mjs verify --root <spine\<export>\<audience>>
//   node scripts/longview/spine.mjs weave  --root <spine\<export>\<audience>>   (LONGVIEW_WORKSPACE = target)
// The build refuses (exit 2) unless promoted.jsonl matches the T-507 summary sha256, the audit chain
// verifies to the summary's head, and the threshold came from the owner (threshold_source set).
import fs from "fs";
import path from "path";
import { config, stateDir } from "./lib/config.mjs";
import { loadEras } from "./lib/eras.mjs";
import {
  buildSpine,
  verifySpine,
  verifyAuditChain,
  parseCard,
  selectLongviewCards,
  toLongview,
  mergeInventory,
  sha256,
  stableJson
} from "./lib/spine.mjs";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const TAKEOUT = process.env.TAKEOUT_ROOT || "F:\\knowledge\\takeout";
const YT = process.env.YT_WATCH_DIR || "F:\\knowledge\\yt-watch";
const wsDir = (name, ...p) => path.join(config.BENNY_HOME, "workspaces", name, ...p);
const readJson = (p, d) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};
const readLines = (p) => {
  try {
    return fs
      .readFileSync(p, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const fail = (msg, extra = {}) => {
  console.error(JSON.stringify({ ok: false, error: msg, ...extra }, null, 1));
  process.exit(2);
};

/** Read a tree folder into Map<relPath, text> (the tree is small: no recursion outside it). */
function readTree(root) {
  const files = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.set(path.relative(root, p).replace(/\\/g, "/"), fs.readFileSync(p, "utf8"));
    }
  };
  walk(root);
  return files;
}

function moveAside(dir, toDir, label) {
  if (!fs.existsSync(dir)) return null;
  fs.mkdirSync(toDir, { recursive: true });
  const dest = path.join(toDir, `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.renameSync(dir, dest);
  return dest;
}

const cmd = args[0];
if (cmd === "build") {
  const promotedDir = opt("--promoted-dir", path.join(TAKEOUT, "promoted"));
  const summary = readJson(path.join(promotedDir, "summary.json"), null);
  if (!summary) fail("no T-507 summary.json — run promote first");
  if (summary.dry_run) fail("summary is a dry run");
  if (summary.threshold == null || !summary.threshold_source)
    fail("threshold not owner-sourced (G3)");
  const promotedText = (() => {
    try {
      return fs.readFileSync(path.join(promotedDir, "promoted.jsonl"), "utf8");
    } catch {
      return null;
    }
  })();
  if (promotedText == null) fail("no promoted.jsonl");
  if (sha256(promotedText) !== summary.promoted_sha256)
    fail("promoted.jsonl sha256 does not match summary");
  const chain = verifyAuditChain(readLines(path.join(promotedDir, "audit-ledger.jsonl")));
  if (!chain.ok) fail("audit chain broken", { broken_at: chain.broken_at });
  if (chain.head !== summary.audit_head_hash) fail("audit head does not match summary");
  const promoted = promotedText
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  const exportId = opt("--export", summary.export_id);
  if (!exportId) fail("--export required (summary has no export_id)");
  const { eras, why } = loadEras();
  if (!eras.length) fail(`eras unavailable: ${why}`);

  const parents = new Map();
  for (const d of readLines(opt("--decisions", path.join(TAKEOUT, "decisions", "decisions.jsonl"))))
    if (d.parent_id) parents.set(String(d.item_id ?? d.video_id), String(d.parent_id));
  const mediaFrom = opt("--media-from", "longview_v5");
  const media = readJson(wsDir(mediaFrom, "longview", "media", "record.json"), { moments: [] });
  const publicWs = opt("--public-workspace", "longview_public");
  const publicSids = new Set(
    readJson(wsDir(publicWs, "longview", "inventory.json"), [])
      .filter((r) => r.agent !== "takeout")
      .map((r) => r.id)
  );
  const which = opt("--audience", "both");
  const audiences = which === "both" ? ["private", "public"] : [which];
  const out = opt("--out", path.join(TAKEOUT, "spine"));
  const report = {
    export_id: exportId,
    promoted: promoted.length,
    audit_events: chain.count,
    trees: {}
  };
  for (const audience of audiences) {
    let videos = new Map();
    if (audience === "private") {
      const w = readJson(opt("--watched", path.join(YT, "watched.json")), { videos: {} });
      for (const [id, v] of Object.entries(w.videos || {}))
        videos.set(id, { title: v.title || null, channel: v.channel || null });
    }
    const { files, stats } = buildSpine({
      exportId,
      audience,
      promoted,
      parents,
      summary,
      videos,
      moments: media.moments || [],
      isPublicSid: (s) => publicSids.has(s),
      eras
    });
    const base = path.join(out, exportId);
    const tmp = path.join(base, `.${audience}.tmp-${process.pid}`);
    fs.rmSync(tmp, { recursive: true, force: true }); // our own temp dir from this pid only
    for (const [rel, text] of files) {
      const p = path.join(tmp, ...rel.split("/"));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
    const v = verifySpine(readTree(tmp));
    if (!v.ok) fail(`${audience} tree failed verify after write`, { problems: v.problems.length });
    const moved = moveAside(path.join(base, audience), path.join(base, "superseded"), audience);
    fs.renameSync(tmp, path.join(base, audience));
    const receipt = {
      schema: "takeout.spine.build/1",
      export_id: exportId,
      audience,
      built_at: new Date().toISOString(),
      manifest_sha256: sha256(files.get("MANIFEST.json")),
      stats,
      previous_moved: Boolean(moved)
    };
    fs.writeFileSync(path.join(base, `${audience}.build.json`), stableJson(receipt));
    report.trees[audience] = stats;
  }
  console.log(JSON.stringify(report, null, 1));
} else if (cmd === "verify") {
  const root = opt("--root");
  if (!root || !fs.existsSync(root)) fail("--root <tree> required");
  const v = verifySpine(readTree(root));
  const kinds = {};
  for (const p of v.problems) kinds[p.kind] = (kinds[p.kind] || 0) + 1;
  console.log(JSON.stringify({ ok: v.ok, problems: v.problems.length, kinds }, null, 1));
  process.exit(v.ok ? 0 : 2);
} else if (cmd === "weave") {
  const root = opt("--root");
  if (!root || !fs.existsSync(root)) fail("--root <tree> required");
  const tree = readTree(root);
  const v = verifySpine(tree);
  if (!v.ok) fail("tree does not verify — refusing to weave", { problems: v.problems.length });
  const l0 = JSON.parse(tree.get("MANIFEST.json"));
  const audience = l0.audience;
  const ws = config.WORKSPACE;
  if (audience === "public" && !/public/i.test(ws))
    fail("a public tree weaves only into a public workspace");
  if (audience === "private" && /public/i.test(ws))
    fail("a private tree never weaves into a public workspace");
  const cards = [];
  for (const [p, t] of tree) if (p.endsWith(".md")) cards.push({ path: p, ...parseCard(t) });
  const picked = selectLongviewCards(cards);
  const pairs = picked.map((c) =>
    toLongview(c, {
      audience,
      exportId: l0.export_id,
      host: (process.env.ESTATE_HOST || "t480").toLowerCase()
    })
  );
  const live = new Set(pairs.map((p) => p.card.session_id));
  // Previous takeout cards that left the set are moved aside, never deleted.
  const cardsDir = stateDir("cards");
  fs.mkdirSync(cardsDir, { recursive: true });
  let movedAside = 0;
  for (const f of fs.readdirSync(cardsDir)) {
    if (!f.endsWith(".json") || f.endsWith(".meta.json")) continue;
    const id = f.replace(/\.json$/, "");
    if (live.has(id)) continue;
    const c = readJson(path.join(cardsDir, f), null);
    if (c?.agent !== "takeout") continue;
    const out = stateDir("superseded");
    fs.mkdirSync(out, { recursive: true });
    fs.renameSync(path.join(cardsDir, f), path.join(out, f));
    fs.appendFileSync(
      path.join(out, "journal.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), id, why: "takeout_left_spine" }) + "\n"
    );
    movedAside++;
  }
  for (const { card } of pairs)
    fs.writeFileSync(path.join(cardsDir, `${card.session_id}.json`), JSON.stringify(card, null, 2));
  const rows = pairs.map((p) => p.row);
  fs.mkdirSync(stateDir("takeout"), { recursive: true });
  fs.writeFileSync(
    stateDir("takeout", "rows.json"),
    JSON.stringify({ schema: "takeout.rows/1", export_id: l0.export_id, audience, rows }, null, 1)
  );
  const inv = readJson(stateDir("inventory.json"), []);
  const merged = mergeInventory(inv, rows);
  fs.writeFileSync(stateDir("inventory.json"), JSON.stringify(merged, null, 2));
  const byLayer = {};
  for (const c of picked)
    byLayer[`${c.fm.product}/${c.fm.layer}`] = (byLayer[`${c.fm.product}/${c.fm.layer}`] || 0) + 1;
  console.log(
    JSON.stringify(
      {
        workspace: ws,
        audience,
        tree_cards: cards.length,
        longview_cards: pairs.length,
        by_layer: byLayer,
        inventory_rows: merged.length,
        takeout_rows: rows.length,
        moved_aside: movedAside
      },
      null,
      1
    )
  );
} else {
  console.error("usage: spine.mjs build [...] | verify --root <tree> | weave --root <tree>");
  process.exit(2);
}
