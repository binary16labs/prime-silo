// T-082: the public workspace's search index must hold only sessions that are public NOW.
// `audience.mjs public` replaces the card set, but a session that LEFT it (stricter privacy marks) stayed in
// data_in, the graph, the vectors and the "already ingested" rollups, so later books and SADs still read it (C5).
// Pure decisions here; scripts/longview/public_index.py does the graph + vector half.
import fs from "fs";
import path from "path";

const CARD = /^longview_card_([0-9a-f]{8})/i;

/** Card documents whose session is not public now. Refuses an empty public list: everything would look stale. */
export function staleSources(names, publicIds) {
  const pub = new Set(
    [...publicIds]
      .map((id) =>
        String(id ?? "")
          .slice(0, 8)
          .toLowerCase()
      )
      .filter((id) => /^[0-9a-f]{8}$/.test(id))
  );
  if (!pub.size)
    throw new Error("the public inventory is empty: refusing to call every card stale");
  return [
    ...new Set(
      names.filter((n) => {
        const m = CARD.exec(String(n));
        return m && !pub.has(m[1].toLowerCase());
      })
    )
  ].sort();
}

/** The "already ingested" lists hold card file names or bare 8-character ids. Returns { kept, removed }. */
export function pruneRollup(entries, publicIds) {
  const asName = (e) => (/^[0-9a-f]{8}$/i.test(String(e)) ? `longview_card_${e}.md` : String(e));
  const stale = new Set(staleSources(entries.map(asName), publicIds));
  const kept = entries.filter((e) => !stale.has(asName(e)));
  return { kept, removed: entries.length - kept.length };
}

const ROLLUPS = ["ingested.json", "graph_upserted.json", "vectors_ingested.json"];
const readJson = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : d);

/** Card documents in the public data_in, or listed as already ingested, that are not public now. */
export function staleFiles(root, publicIds) {
  const d = path.join(root, "data_in");
  const names = fs.existsSync(d) ? fs.readdirSync(d) : [];
  for (const f of ROLLUPS)
    for (const e of readJson(path.join(root, "longview", "rollups", f), []))
      names.push(/^[0-9a-f]{8}$/i.test(String(e)) ? `longview_card_${e}.md` : String(e));
  return staleSources(names, publicIds);
}

/**
 * The area of the graph and the vectors that withdrawn cards move to. Each cycle has its own: a name may
 * stand only once in an area, and a card withdrawn before can come back and leave again (C7: 5 of 27).
 * The same cycle started again finds its own half-done work there.
 */
export function withdrawnArea(ws, cycle) {
  if (!cycle) return `${ws}_withdrawn`;
  if (!/^C\d+$/.test(cycle)) throw new Error(`not a cycle: ${cycle}`);
  return `${ws}_withdrawn_${cycle.toLowerCase()}`;
}

/**
 * Withdraw every session that is not public now. Graph + vectors go first (runIndex): when they fail the
 * files and rollups stay, so `check` keeps failing and the next run finds the work again. Nothing is deleted:
 * card files move to <privateRoot>/longview/withdrawn/<stamp>/, beside the journal of cut links.
 */
export function pruneIndex({ ws, root, privateRoot, dryRun = false, runIndex, now = new Date() }) {
  const inventory = readJson(path.join(root, "longview", "inventory.json"), []);
  const ids = inventory.map((i) => i.id);
  const stale = staleFiles(root, ids);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const aside = path.join(privateRoot, "longview", "withdrawn", stamp);
  const index = runIndex({ ws, ids, journal: path.join(aside, "cut-links.json"), dryRun });
  const res = {
    ok: index?.ok === true,
    dry_run: dryRun,
    stale: stale.length,
    files: 0,
    rollups: {},
    index
  };
  if (!res.ok) return res;
  for (const f of ROLLUPS) {
    const p = path.join(root, "longview", "rollups", f);
    const { kept, removed } = pruneRollup(readJson(p, []), ids);
    res.rollups[f] = removed;
    if (removed && !dryRun) fs.writeFileSync(p, JSON.stringify(kept, null, 2));
  }
  for (const f of stale) {
    const src = path.join(root, "data_in", f);
    if (!fs.existsSync(src)) continue;
    res.files++;
    if (dryRun) continue;
    fs.mkdirSync(path.join(aside, "data_in"), { recursive: true });
    fs.renameSync(src, path.join(aside, "data_in", f));
  }
  return res;
}
