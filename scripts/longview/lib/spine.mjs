// T-059a/c: Google Takeout on the spine — a progressive-disclosure tree (L0 → L3) built from the
// T-507 promoted items, read by LONGVIEW (cards + inventory rows) and by the code-graph scan (AST).
// Design: home_code/plans/DESIGN-T059-takeout-spine-ast.md (v2, §11).
//
// Pure functions only (no fs, no clock, no network): the tree is a function of its inputs, so the
// same inputs give the same bytes (sorted keys, sorted arrays, LF, NFC, no build time inside).
// The PUBLIC tree is built from the promoted lines directly (estate_relevant && public_eligible),
// never by redacting the private tree.
import crypto from "node:crypto";
import { bucketOf, bucketOrder } from "./media.mjs";
import { redact, scanPublic, PUBLIC_FORBIDDEN, hostRole } from "./audience.mjs";

export const SPINE_SCHEMA = "takeout.spine/1";
export const PRODUCT_SCHEMA = "takeout.product/1";
export const COLLECTION_SCHEMA = "takeout.collection/1";
export const CARD_SCHEMA = "takeout.card/1";
export const FILES_SCHEMA = "takeout.files/1";
export const PRODUCTS = ["youtube", "notebooklm", "chrome"];
export const ESTATE_CHAPTER = /^CH-0[1-8]$/;
export const UNDATED = "UNDATED";
export const THIN_BUCKET_MAX = 5; // §11/§5: L3 items in buckets with ≤ 5 items become LONGVIEW cards
export const L2_BODY_MAX_ITEMS = 40;
export const PROJECT_OF = {
  youtube: "youtube-learning",
  notebooklm: "notebooklm-research",
  chrome: "chrome-research"
};

const nfc = (s) => String(s ?? "").normalize("NFC");
export const sha256 = (s) =>
  crypto
    .createHash("sha256")
    .update(typeof s === "string" ? s : JSON.stringify(s))
    .digest("hex");
/** 32-hex id = sha256(product:source_id)[:32] — a LONGVIEW citation id (design §3.2). */
export const cardId = (product, sourceId) => sha256(`${product}:${sourceId}`).slice(0, 32);
/** The T-507 audit ledger's item_hash for the same item (sha256 of product:id, full). */
export const itemHash = (product, sourceId) => sha256(`${product}:${sourceId}`);
export const nodeId = (exportId, layer, id) => `takeout:${exportId}:${layer}:${id}`;

/** Folder-safe slug: NFC, ascii lowercase, [a-z0-9-], ≤ 48 chars; empty → a short hash. */
export function slug(s) {
  const t = nfc(s)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return t || `x-${sha256(nfc(s)).slice(0, 8)}`;
}

/** JSON with sorted keys at every level, LF, 1-space indent — the deterministic writer. */
export function stableJson(x) {
  const sort = (v) =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort(v[k])])
          )
        : typeof v === "string"
          ? nfc(v)
          : v;
  return JSON.stringify(sort(x), null, 1) + "\n";
}

/** Frontmatter: flat keys, sorted, every value JSON-encoded (titles with `:` `#` quotes stay safe). */
export function frontmatter(obj, body = "") {
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const lines = keys.map((k) => {
    if (!/^[a-z][a-z0-9_]*$/.test(k)) throw new Error(`frontmatter key not flat: ${k}`);
    const v = obj[k];
    if (v && typeof v === "object" && !Array.isArray(v))
      throw new Error(`frontmatter value not flat: ${k}`);
    if (Array.isArray(v) && v.some((x) => x && typeof x === "object"))
      throw new Error(`frontmatter array not flat: ${k}`);
    return `${k}: ${JSON.stringify(typeof v === "string" ? nfc(v) : Array.isArray(v) ? v.map((x) => (typeof x === "string" ? nfc(x) : x)) : v)}`;
  });
  return `---\n${lines.join("\n")}\n---\n${nfc(body).replace(/\r\n?/g, "\n").trimEnd()}\n`;
}

/** Parse a card written by frontmatter(); throws on anything else (fail-closed). */
export function parseCard(text) {
  const t = String(text).replace(/\r\n?/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(t);
  if (!m) throw new Error("no frontmatter");
  const fm = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z][a-z0-9_]*): (.*)$/.exec(line);
    if (!kv) throw new Error(`bad frontmatter line`);
    fm[kv[1]] = JSON.parse(kv[2]);
  }
  return { fm, body: m[2].trim() };
}

const uniqSorted = (xs) =>
  [...new Set(xs.filter((x) => x !== null && x !== undefined && x !== ""))].sort();
const dayTs = (d) =>
  d && /^\d{4}-\d{2}-\d{2}/.test(d) ? Date.parse(`${d.slice(0, 10)}T12:00:00Z`) : NaN;
const topConcepts = (lists, n = 12) => {
  const c = new Map();
  for (const l of lists) for (const x of l || []) c.set(x, (c.get(x) || 0) + 1);
  return [...c.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, n)
    .map(([k]) => k);
};
const bucketDir = (b) => b || UNDATED;

/** Concepts safe for the public tree: redacted, no forbidden topic, no empty. */
export const publicConcepts = (cs) =>
  uniqSorted(
    (cs || [])
      .map((c) => redact(nfc(c)).trim())
      .filter((c) => c && !PUBLIC_FORBIDDEN.test(c) && !/\[(path|email|address|user)\]/.test(c))
  );

/**
 * The items that enter a tree. Private: every estate_relevant line. Public: estate_relevant AND
 * public_eligible, and never Chrome (R3: Chrome history stays private unless the owner opts in).
 */
export function selectItems(promoted, audience, { publicChrome = false } = {}) {
  return (promoted || []).filter((l) => {
    if (!l || l.classification !== "estate_relevant") return false;
    if (!PRODUCTS.includes(l.product)) return false;
    if (!(l.target_chapters || []).some((c) => ESTATE_CHAPTER.test(c))) return false;
    if (audience === "public")
      return l.public_eligible === true && (l.product !== "chrome" || publicChrome);
    return true;
  });
}

/**
 * Build one audience tree. Returns { files: Map<relPath, text>, stats }.
 *  promoted     T-507 promoted lines (takeout.promoted/1 contract)
 *  parents      Map item_id → parent item_id (NotebookLM sources → notebook; from decisions, private)
 *  summary      T-507 summary.json {promoted_sha256, decisions_sha256, audit_head_hash, threshold, threshold_source}
 *  videos       Map video_id → {title, channel} (private tree only)
 *  moments      T-058 moments [{video_id, sid, project, lag_h, public_eligible}]
 *  isPublicSid  public tree: only links to public sessions
 */
export function buildSpine({
  exportId,
  audience = "private",
  promoted = [],
  parents = new Map(),
  summary = {},
  videos = new Map(),
  moments = [],
  isPublicSid = () => false,
  eras = [],
  publicChrome = false,
  today = new Date()
}) {
  if (!/^[0-9A-Za-z_-]+$/.test(String(exportId || ""))) throw new Error("exportId required");
  if (audience !== "private" && audience !== "public")
    throw new Error(`audience must be private|public`);
  const pub = audience === "public";
  const files = new Map();
  const put = (p, text) => {
    const rel = nfc(p).replace(/\\/g, "/");
    if (rel.length > 240) throw new Error(`path too long (${rel.length})`);
    if (files.has(rel)) throw new Error(`duplicate path`);
    files.set(rel, text.replace(/\r\n?/g, "\n"));
  };
  const items = selectItems(promoted, audience, { publicChrome });
  const momentBy = new Map();
  for (const m of moments || []) {
    if (!m?.video_id || !m.sid) continue;
    if (pub && !(m.public_eligible && isPublicSid(m.sid))) continue;
    if (!momentBy.has(m.video_id)) momentBy.set(m.video_id, []);
    momentBy.get(m.video_id).push(m);
  }

  // ---- L3 records
  const recs = [];
  for (const l of items) {
    const src = String(l.video_id ?? l.item_id ?? "");
    if (!src) continue;
    const id = cardId(l.product, src);
    const date = l.date ? String(l.date).slice(0, 10) : null;
    let bucket = bucketOf(dayTs(date), eras, today);
    if (!bucket && /^ERA-\d+$/.test(l.target_era || "")) bucket = l.target_era;
    const chapters = uniqSorted((l.target_chapters || []).filter((c) => ESTATE_CHAPTER.test(c)));
    const concepts = pub ? publicConcepts(l.concepts) : uniqSorted((l.concepts || []).map(nfc));
    const ms =
      l.product === "youtube"
        ? (momentBy.get(src) || []).slice().sort((a, b) => (a.sid < b.sid ? -1 : 1))
        : [];
    const v = !pub && l.product === "youtube" ? videos.get(src) : null;
    recs.push({
      l,
      src,
      id,
      date,
      bucket: bucketDir(bucket),
      chapters,
      concepts,
      moments: ms,
      title: v?.title || null,
      channel: v?.channel || null,
      parent: parents.get(src) || null
    });
  }
  recs.sort((a, b) => (a.id < b.id ? -1 : 1));

  // ---- collections
  // key → {product, dir, bucket, label, recs[], notebook?}
  const cols = new Map();
  const col = (key, init) => {
    if (!cols.has(key)) cols.set(key, { ...init, recs: [] });
    return cols.get(key);
  };
  const notebooks = new Map(); // nb item_id → rec (private)
  if (!pub)
    for (const r of recs) if (r.l.product === "notebooklm" && !r.parent) notebooks.set(r.src, r);
  for (const r of recs) {
    const p = r.l.product;
    const topic = `topic-${(r.chapters[0] || "ch-00").toLowerCase()}`;
    if (pub) {
      const dir = `${p}/${r.bucket}/${topic}`;
      col(dir, { product: p, dir, bucket: r.bucket, label: topic }).recs.push(r);
    } else if (p === "youtube") {
      const dir = `youtube/${r.bucket}/${r.channel ? slug(r.channel) : "channel-unknown"}`;
      col(dir, {
        product: p,
        dir,
        bucket: r.bucket,
        label: r.channel || "channel unknown"
      }).recs.push(r);
    } else if (p === "notebooklm") {
      const nbSrc = r.parent || (notebooks.has(r.src) ? r.src : null);
      const nb = nbSrc ? notebooks.get(nbSrc) : null;
      const dir = nb ? `notebooklm/${cardId("notebooklm", nb.src)}` : "notebooklm/_unparented";
      const c = col(dir, {
        product: p,
        dir,
        bucket: nb ? nb.bucket : UNDATED,
        label: "notebook",
        notebook: nb || null
      });
      if (r.parent || !nb) c.recs.push(r); // the notebook itself is the L2 card, its sources are L3
    } else {
      const dir = `chrome/${r.bucket}/${topic}`;
      col(dir, { product: p, dir, bucket: r.bucket, label: topic, topicOnly: true }).recs.push(r);
    }
  }

  // ---- L3 cards
  const l3Path = (c, r) =>
    c.product === "notebooklm" && !pub
      ? `${c.dir}/sources/${r.id}.card.md`
      : `${c.dir}/${r.id}.card.md`;
  for (const c of [...cols.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1))) {
    if (c.topicOnly) continue; // Chrome: private L2 topic cards only (R3)
    for (const r of c.recs) {
      const inspired = uniqSorted(r.moments.map((m) => m.sid));
      const fm = {
        schema: CARD_SCHEMA,
        id: r.id,
        node_id: nodeId(exportId, "L3", r.id),
        layer: "L3",
        product: r.l.product,
        date: r.date,
        bucket: r.bucket,
        chapters: r.chapters,
        concepts: r.concepts,
        public_eligible: r.l.public_eligible === true,
        requires_audit: r.l.requires_audit === true,
        confidence: typeof r.l.confidence === "number" ? r.l.confidence : null,
        inspired,
        collection: c.product === "notebooklm" && !pub ? "../CARD.md" : "CARD.md"
      };
      if (pub) fm.source_ref_hash = itemHash(r.l.product, r.src);
      else {
        fm.audit_hash = itemHash(r.l.product, r.src);
        if (r.title) fm.title = r.title;
        if (r.channel) fm.channel = r.channel;
        if (r.l.rationale_safe) fm.why = r.l.rationale_safe;
      }
      const about = r.concepts.length
        ? `About: ${r.concepts.join(", ")}.`
        : "About: (no concepts recorded).";
      const led = r.moments.length
        ? pub
          ? `Led to ${inspired.length} public session(s) within days.`
          : `Led to: ${r.moments.map((m) => `${m.project || "a session"} (${m.sid.slice(0, 8)}, ${Number(m.lag_h ?? 0).toFixed(1)} h later)`).join("; ")}.`
        : "";
      const head = !pub && r.title ? `${r.title}${r.channel ? ` — ${r.channel}` : ""}\n\n` : "";
      put(l3Path(c, r), frontmatter(fm, `${head}${about}${led ? `\n${led}` : ""}`));
    }
  }

  // ---- L2 cards
  const colStats = [];
  for (const c of [...cols.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1))) {
    const all = c.notebook ? [c.notebook, ...c.recs] : c.recs;
    const dates = uniqSorted(all.map((r) => r.date));
    const inspired = uniqSorted(all.flatMap((r) => r.moments.map((m) => m.sid))).slice(0, 20);
    const id = cardId(c.product, `collection:${c.dir}`);
    const fm = {
      schema: COLLECTION_SCHEMA,
      id,
      node_id: nodeId(exportId, "L2", id),
      layer: "L2",
      product: c.product,
      bucket: c.bucket,
      items: c.recs.length,
      date_first: dates[0] || null,
      date_last: dates[dates.length - 1] || null,
      chapters: uniqSorted(all.flatMap((r) => r.chapters)),
      concepts: topConcepts(all.map((r) => r.concepts)),
      inspired,
      public_eligible: pub ? true : all.every((r) => r.l.public_eligible === true)
    };
    if (!pub) {
      if (c.product === "youtube" && c.label !== "channel unknown") fm.title = c.label;
      if (c.notebook) {
        fm.audit_hash = itemHash("notebooklm", c.notebook.src);
        fm.notebook_id = c.notebook.id;
      }
    } else fm.topic = c.label;
    let body;
    if (c.topicOnly)
      body = `${c.recs.length} page(s) in this topic. Concepts: ${fm.concepts.join(", ") || "(none)"}.`;
    else {
      const shown = c.recs
        .slice()
        .sort((a, b) =>
          (a.date || "") < (b.date || "")
            ? -1
            : (a.date || "") > (b.date || "")
              ? 1
              : a.id < b.id
                ? -1
                : 1
        );
      const lines = shown.slice(0, L2_BODY_MAX_ITEMS).map((r) => {
        const rel =
          c.product === "notebooklm" && !pub ? `sources/${r.id}.card.md` : `${r.id}.card.md`;
        return `- [${r.id.slice(0, 8)}](${rel}) ${r.date || "undated"} — ${r.concepts.slice(0, 3).join(", ") || "-"}${r.moments.length ? " ★" : ""}`;
      });
      if (shown.length > L2_BODY_MAX_ITEMS)
        lines.push(`- … and ${shown.length - L2_BODY_MAX_ITEMS} more (see the folder)`);
      body = `${c.recs.length} item(s), ${fm.date_first || "undated"} to ${fm.date_last || "undated"}. ★ = followed by a session.\n\n${lines.join("\n")}`;
    }
    put(`${c.dir}/CARD.md`, frontmatter(fm, body));
    colStats.push({ product: c.product, dir: c.dir, bucket: c.bucket, items: c.recs.length });
  }

  // ---- L1 product manifests
  const order = [...bucketOrder(eras), UNDATED];
  const ordIdx = (b) => (order.indexOf(b) < 0 ? order.length : order.indexOf(b));
  const products = {};
  for (const p of PRODUCTS) {
    const pr = recs.filter((r) => r.l.product === p && (!pub || p !== "chrome" || publicChrome));
    const pc = colStats.filter((c) => c.product === p);
    if (!pr.length && !pc.length) continue;
    const buckets = {};
    for (const r of pr) (buckets[r.bucket] ||= { items: 0, collections: 0 }).items++;
    for (const c of pc) (buckets[c.bucket] ||= { items: 0, collections: 0 }).collections++;
    const chapters = {};
    for (const r of pr) for (const ch of r.chapters) chapters[ch] = (chapters[ch] || 0) + 1;
    const top = pc
      .slice()
      .sort((a, b) => b.items - a.items || (a.dir < b.dir ? -1 : 1))
      .slice(0, 20)
      .map((c) => ({ path: `${c.dir.slice(p.length + 1)}/CARD.md`, items: c.items }));
    const man = {
      schema: PRODUCT_SCHEMA,
      export_id: exportId,
      audience,
      product: p,
      items: pr.length,
      collections: pc.length,
      buckets: Object.fromEntries(
        Object.entries(buckets).sort((a, b) => ordIdx(a[0]) - ordIdx(b[0]))
      ),
      chapters,
      top_collections: top,
      layer: "L1"
    };
    put(`${p}/MANIFEST.json`, stableJson(man));
    products[p] = { items: pr.length, collections: pc.length };
  }
  put(".gitignore", "cas/\nout/\n");

  // ---- integrity index + L0
  const fileList = [...files.entries()]
    .map(([p, t]) => ({
      path: p,
      sha256: sha256(t),
      layer: p.endsWith("MANIFEST.json")
        ? "L1"
        : p.endsWith("/CARD.md")
          ? "L2"
          : p.endsWith(".card.md")
            ? "L3"
            : "meta"
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  put(
    "FILES.json",
    stableJson({ schema: FILES_SCHEMA, export_id: exportId, audience, files: fileList })
  );
  const buckets = {};
  for (const r of recs)
    if (!pub || r.l.product !== "chrome" || publicChrome)
      (buckets[r.bucket] ||= { items: 0 }).items++;
  const source = {
    promoted_sha256: summary.promoted_sha256 || null,
    audit_head_hash: summary.audit_head_hash || null,
    threshold: summary.threshold ?? null,
    threshold_source: summary.threshold_source || null
  };
  if (!pub) source.decisions_sha256 = summary.decisions_sha256 || null;
  const l0 = {
    schema: SPINE_SCHEMA,
    export_id: exportId,
    audience,
    layer: "L0",
    source,
    products,
    buckets: Object.fromEntries(
      Object.entries(buckets).sort((a, b) => ordIdx(a[0]) - ordIdx(b[0]))
    ),
    files: [...files.entries()]
      .filter(([p]) => p.endsWith("/MANIFEST.json") || p === "FILES.json")
      .map(([p, t]) => ({ path: p, sha256: sha256(t), layer: p === "FILES.json" ? "index" : "L1" }))
      .sort((a, b) => (a.path < b.path ? -1 : 1))
  };
  put("MANIFEST.json", stableJson(l0));

  const stats = {
    audience,
    items: recs.length,
    l3: [...files.keys()].filter((p) => p.endsWith(".card.md")).length,
    l2: colStats.length,
    products,
    moments: recs.filter((r) => r.moments.length).length,
    files: files.size
  };
  if (pub) {
    const hits = [];
    for (const [p, t] of files)
      for (const h of scanPublic(`${p}\n${t}`)) hits.push({ path: p, kind: h.kind });
    stats.public_hits = hits.length;
    if (hits.length) {
      const kinds = [...new Set(hits.map((h) => h.kind))].sort();
      throw new Error(
        `public tree failed the fail-closed scan: ${hits.length} hit(s), kinds ${kinds.join(", ")}`
      );
    }
  }
  return { files, stats };
}

/**
 * Verify a tree given as Map<relPath, text>: L0 → its files, FILES.json → every file, every card
 * parses, (public) no title/channel/cas/audit fields and the fail-closed scan is clean.
 * Returns { ok, problems: [{path, kind}] } — kinds only, never content.
 */
export function verifySpine(files) {
  const problems = [];
  const get = (p) => files.get(p);
  let l0;
  try {
    l0 = JSON.parse(get("MANIFEST.json"));
  } catch {
    return { ok: false, problems: [{ path: "MANIFEST.json", kind: "missing-or-unparseable" }] };
  }
  if (l0.schema !== SPINE_SCHEMA) problems.push({ path: "MANIFEST.json", kind: "schema" });
  for (const f of l0.files || [])
    if (!files.has(f.path) || sha256(get(f.path)) !== f.sha256)
      problems.push({ path: f.path, kind: "l0-sha256" });
  let idx = { files: [] };
  try {
    idx = JSON.parse(get("FILES.json"));
  } catch {
    problems.push({ path: "FILES.json", kind: "missing-or-unparseable" });
  }
  const listed = new Set(["MANIFEST.json", "FILES.json"]);
  for (const f of idx.files || []) {
    listed.add(f.path);
    if (!files.has(f.path) || sha256(get(f.path)) !== f.sha256)
      problems.push({ path: f.path, kind: "sha256" });
  }
  for (const p of files.keys())
    if (!listed.has(p)) problems.push({ path: p, kind: "unlisted-file" });
  const pub = l0.audience === "public";
  for (const [p, t] of files) {
    if (!p.endsWith(".md")) continue;
    let card;
    try {
      card = parseCard(t);
    } catch {
      problems.push({ path: p, kind: "unparseable-card" });
      continue;
    }
    if (pub) {
      for (const k of ["title", "channel", "cas", "audit_hash", "why", "notebook_id"])
        if (k in card.fm) problems.push({ path: p, kind: `public-field:${k}` });
      if (card.fm.date && !/^\d{4}-\d{2}-\d{2}$/.test(card.fm.date))
        problems.push({ path: p, kind: "public-date-precision" });
    }
  }
  if (pub)
    for (const [p, t] of files)
      for (const h of scanPublic(`${p}\n${t}`)) problems.push({ path: p, kind: `scan:${h.kind}` });
  return { ok: problems.length === 0, problems };
}

/** Verify the T-507 audit chain (takeout.audit/1): seq, prev_hash, hash = sha256(body). */
export function verifyAuditChain(events) {
  let prev = "0".repeat(64);
  for (let i = 0; i < (events || []).length; i++) {
    const ev = events[i];
    if (!ev || ev.seq !== i || ev.prev_hash !== prev) return { ok: false, broken_at: i };
    const { hash, ...body } = ev;
    if (hash !== sha256(body)) return { ok: false, broken_at: i };
    prev = hash;
  }
  return { ok: true, count: (events || []).length, head: prev };
}

// ------------------------------------------------------------------ T-059c: LONGVIEW weave
/**
 * Which tree cards become LONGVIEW cards (design §11/§5): every L2 collection (incl. NotebookLM
 * notebooks and Chrome topics), L3 key-moment cards (inspired non-empty), and L3 items in thin
 * buckets (≤ THIN_BUCKET_MAX items in that product's bucket). Bulk L3 stays graph-only.
 * cards: [{path, fm, body}] parsed from the tree.
 */
export function selectLongviewCards(cards) {
  const perBucket = new Map();
  for (const c of cards)
    if (c.fm.layer === "L3")
      perBucket.set(
        `${c.fm.product}|${c.fm.bucket}`,
        (perBucket.get(`${c.fm.product}|${c.fm.bucket}`) || 0) + 1
      );
  return cards
    .filter((c) => {
      if (c.fm.layer === "L2") return true;
      if (c.fm.layer !== "L3") return false;
      if ((c.fm.inspired || []).length) return true;
      return (perBucket.get(`${c.fm.product}|${c.fm.bucket}`) || 0) <= THIN_BUCKET_MAX;
    })
    .sort((a, b) => (a.fm.id < b.fm.id ? -1 : 1));
}

/** One tree card → {card, row} for a LONGVIEW workspace (no model: the card IS the derived work). */
export function toLongview(c, { audience = "private", exportId, host = "t480" } = {}) {
  const fm = c.fm;
  const pub = audience === "public";
  const project = PROJECT_OF[fm.product] || "takeout";
  const date = fm.date || fm.date_first || null;
  const period =
    fm.layer === "L2" && fm.date_first && fm.date_last && fm.date_first !== fm.date_last
      ? `${fm.date_first} to ${fm.date_last}`
      : date || "undated";
  const lines = String(c.body || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const intent =
    (pub ? lines.find((s) => /^(About:|\d+ item|\d+ page)/.test(s)) : lines[0]) ||
    `${fm.product} ${fm.layer}`;
  const outcomes = (fm.inspired || []).length
    ? [
        pub
          ? `Followed by ${(fm.inspired || []).length} public session(s) within days.`
          : lines.find((s) => s.startsWith("Led to")) ||
            `Followed by ${(fm.inspired || []).length} session(s).`
      ]
    : [];
  const card = {
    project,
    period,
    intent: pub ? redact(intent) : intent,
    applications: [],
    capabilities: [],
    decisions: [],
    outcomes,
    failures: [],
    skills_observed: [],
    operator_traits: [],
    open_threads: [],
    proposed_next: [],
    evidence: [`takeout-spine/${exportId}/${audience}/${c.path}`],
    concepts: fm.concepts || [],
    session_id: fm.id,
    agent: "takeout",
    takeout: {
      schema: fm.schema,
      export_id: exportId,
      layer: fm.layer,
      product: fm.product,
      bucket: fm.bucket,
      chapters: fm.chapters || [],
      node_id: fm.node_id,
      inspired: fm.inspired || [],
      items: fm.items ?? null
    }
  };
  const ts = dayTs(date);
  const row = {
    id: fm.id,
    agent: "takeout",
    host: pub ? hostRole(host) : host,
    title: pub ? null : String(fm.title || intent).slice(0, 120),
    project,
    timestamp: Number.isFinite(ts) ? ts : 0,
    events: 0,
    timestamp_source: "takeout-date",
    takeout: { layer: fm.layer, product: fm.product, bucket: fm.bucket }
  };
  return { card, row };
}

/** Merge takeout rows into an inventory: drop every previous takeout row, append the new, sorted. */
export function mergeInventory(inventory, rows) {
  const kept = (inventory || []).filter((r) => r && r.agent !== "takeout");
  return [...kept, ...(rows || []).slice().sort((a, b) => (a.id < b.id ? -1 : 1))];
}
