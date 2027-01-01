// Edition manifest (2026-11-21) — every book/SAD run says exactly what it is.
//
// "Which is the latest?" kept being answered from folder names ("v5" was the workspace,
// not the book; "gemma12b" out-ranked "v5" on its digits). An edition now carries a
// MANIFEST.json beside its files — METHOD (the generator: TOGAF EPIC V7, AI Vampire V2)
// separate from EDITION (this run: date + machines) — and data_out/LATEST.json names
// the current edition of each deliverable. A later audit edition (another model) sits
// beside it with the same inputs block, so the two compare directly.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { sha12, shortName } from "./sad_short.mjs";

// T-052 (2026-12-23): the owner promoted the book challenger (edition 2026-12-22-vampire-v3.1,
// method ai_vampire_v3) — record: <ws>/longview/cycles/C2.promotion.json, rollback = ai_vampire_v2.
// T-068 (2026-12-27): the owner promoted BOTH C4 challengers ("Machine names are fine, let's move to
// the challenger") — records: <ws>/longview/cycles/C4.promotion.json in longview_v5 and longview_public;
// rollback = togaf_epic_v7 + ai_vampire_v3 (RETIRED_METHODS below).
export const METHODS = {
  sad: {
    id: "togaf_epic_v8_1",
    label: "TOGAF EPIC V8.1 SAD (V7 base + eras, machines, section gate repair)"
  },
  book: {
    id: "ai_vampire_v3_4",
    label: "The AI Vampire — V3.4 every citation backed by its session card"
  }
};
// Methods a promotion retired: kept so old editions still resolve and a rollback is one line.
export const RETIRED_METHODS = {
  sad: [
    { id: "togaf_epic_v7", label: "TOGAF EPIC V7 SAD", retired: "2026-12-27", by: "C4 promotion" }
  ],
  book: [
    {
      id: "ai_vampire_v2",
      label: "The AI Vampire — V2 method",
      retired: "2026-12-23",
      by: "C2 promotion"
    },
    {
      id: "ai_vampire_v3",
      label: "The AI Vampire — V3 by era",
      retired: "2026-12-27",
      by: "C4 promotion"
    },
    {
      id: "ai_vampire_v3_3",
      label: "The AI Vampire — V3.3 genesis, era records, recaps + interludes",
      retired: "2026-12-31",
      by: "C6 promotion"
    }
  ]
};

// EP-Y (V8 plan §7): a challenger method runs beside the champion on the same
// inputs and is listed next to it in LATEST.json — never instead of it. Only a
// signed promotion (Y5, G3) moves a challenger into METHODS.
// The book has no challenger after the C2 promotion: the next one is ONE change class picked
// from the retro (plan §6) and registered here — until then a challenger book run is refused.
// T-053 (2026-12-24): the C3 SAD challenger is V8.1 = V8 + ONE change class, "section gate
// repair" (validated/repaired section queries, strict citation labels, rewrite only the
// sections whose gate failed). New id so lineage never confuses it with the C2 V8 build.
// T-056 (2026-12-24, owner: "the SAD should be v8.1 I wanted with the AI vampire with all the genesis
// and lineage of the eras"): the C3 book challenger is V3.2 = V3 + ONE change class, "genesis + era
// record" (a prologue on what came before the first session + each era's counted record). It seeds
// from the champion's V3 sections (LONGVIEW_BOOK_SEED_DIR) so only that change differs.
// T-068 (2026-12-27): both C4 challengers were promoted, so there is NO challenger until C6 registers
// one (ONE change class each, from the C6 plan). Until then a challenger SAD or book run is refused.
// The C4 challengers were: sad togaf_epic_v8_1, book ai_vampire_v3_3 (T-058: V3.2 + era recaps +
// interludes).
// T-070 (2026-12-29): the C6 book challenger is V3.4 = V3.3 + ONE change class, "citation grounding"
// (every cited sentence is backed by a line of the cited card). It starts from the champion's finished
// sections of the same cycle (LONGVIEW_BOOK_SEED_DIR). There is no SAD challenger: the SAD cites no
// sessions, so this change has nothing to act on there.
// T-095 (2027-01-01): V3.4 was promoted with C6. It can only repair a finished V3.3 book, so the C7
// champion book is the promoted C6 edition itself, not a new run. The C7 challenger is V3.5: the facts
// are chosen first and each section is written around them, in one pass.
export const CHALLENGER_METHODS = {
  book: {
    id: "ai_vampire_v3_5",
    label: "The AI Vampire — V3.5 written from groups of facts (challenger)"
  }
};
export const ROLES = ["champion", "challenger"];

// Which generator writes each SAD method, and the files it leaves in data_out. The ROLE picks
// the method (champion → METHODS, challenger → CHALLENGER_METHODS), so a challenger can never
// overwrite the champion's files and only a signed promotion changes what the champion runs.
export const SAD_GENERATORS = {
  togaf_epic_v7: { script: "togaf_epic_v7.py", base: "TOGAF_EPIC_V7_SAD_binary16", args: [] },
  // V8 seeds from the champion v7 state (--resume reuses it), so only the V8 chapters cost GPU time.
  togaf_epic_v8: {
    script: "togaf_epic_v8.py",
    base: "TOGAF_EPIC_V8_SAD_binary16",
    args: ["--seed-from-v7", "--resume"]
  },
  // V8.1 resumes the V8 state and rewrites ONLY its below-gate sections (same output files).
  togaf_epic_v8_1: {
    script: "togaf_epic_v8.py",
    base: "TOGAF_EPIC_V8_SAD_binary16",
    args: ["--seed-from-v7", "--resume", "--repair-below-gate"],
    // T-068: as the CHAMPION it must read this run's inputs. C4's V8.1 (a challenger) wrote only 16 of
    // 242 sections and reused the rest from an older V8 state. So the champion first rebuilds the V7
    // base (no PDF: V7 is no longer a deliverable), then moves a V8 state older than that V7 state
    // aside, so V8 seeds from the fresh V7 (only the V8 chapters + below-gate repairs cost GPU after).
    champion: {
      pre: { script: "togaf_epic_v7.py", args: ["--no-pdf"], state: "togaf_epic_v7_state.json" },
      freshSeed: "togaf_epic_v8_state.json"
    }
  }
};

/**
 * Pure (T-068): should the V8 state be moved aside before a fresh seed? Only when it is OLDER than
 * the V7 state the pre step just wrote — a V8 state newer than V7 was seeded from it in this run
 * (a resumed run), so it is kept.
 */
export function staleSeedState(v8Mtime, v7Mtime) {
  if (!Number.isFinite(v8Mtime)) return false; // no V8 state: nothing to move
  if (!Number.isFinite(v7Mtime)) return false; // no fresh V7 state: keep what there is
  return v8Mtime < v7Mtime;
}

/**
 * T-068: move a stale V8 state aside before a fresh seed — MOVED into the evidence history, never
 * deleted. Returns {moved:false} or {moved:true, to} (to is relative to dataOut).
 */
export function moveStaleSeed(dataOut, { pre, freshSeed }, now = new Date()) {
  const v7 = path.join(dataOut, pre.state);
  const v8 = path.join(dataOut, freshSeed);
  const mt = (p) => (fs.existsSync(p) ? fs.statSync(p).mtimeMs : NaN);
  if (!staleSeedState(mt(v8), mt(v7))) return { moved: false };
  const hist = path.join(dataOut, "togaf_epic_evidence", "history");
  fs.mkdirSync(hist, { recursive: true });
  const to = path.join(hist, `${now.toISOString().replace(/[:.]/g, "-")}-${freshSeed}`);
  if (fs.existsSync(to)) throw new Error(`refusing to overwrite ${to}`);
  fs.copyFileSync(v8, to);
  if (fs.readFileSync(to).equals(fs.readFileSync(v8))) fs.rmSync(v8);
  else throw new Error(`copy of ${freshSeed} differs; the V8 state was left in place`);
  return { moved: true, to: path.relative(dataOut, to) };
}
export function sadGenerator(role = process.env.LONGVIEW_EDITION_ROLE || "champion") {
  const m = methodFor("sad", role);
  const g = SAD_GENERATORS[m.id];
  if (!g) throw new Error(`no SAD generator registered for method ${m.id}`);
  const chain = role === "champion" && g.champion ? g.champion : null;
  return { ...g, champion: undefined, chain, flow: m.id, label: m.label, role };
}

/**
 * Which SAD files a run looks at. A challenger that covers the book only has no SAD method of its
 * own: it reads the champion's names. Making a SAD still goes through sadGenerator, which refuses.
 */
export function sadForLookup(role = process.env.LONGVIEW_EDITION_ROLE || "champion") {
  return sadGenerator(role === "challenger" && !CHALLENGER_METHODS.sad ? "champion" : role);
}

/**
 * T-095: LONGVIEW_BOOK_METHOD=<id> runs one book method by name, whatever the role, so an older one can
 * still be built (V3.4 repairs a V3.3 book, and a rollback needs both). The edition records that id.
 */
export function namedBookMethod(id = process.env.LONGVIEW_BOOK_METHOD) {
  if (!id) return null;
  const all = [METHODS.book, CHALLENGER_METHODS.book, ...RETIRED_METHODS.book].filter(Boolean);
  const m = all.find((x) => x.id === id);
  if (!m) throw new Error(`LONGVIEW_BOOK_METHOD: no book method called ${id}`);
  return { id: m.id, label: m.label };
}

export function methodFor(kind, role = "champion") {
  if (!ROLES.includes(role))
    throw new Error(`edition role must be champion|challenger, got ${role}`);
  const m =
    (kind === "book" && namedBookMethod()) ||
    (role === "challenger" ? CHALLENGER_METHODS[kind] : METHODS[kind]);
  if (!m) throw new Error(`no ${role} method for ${kind}`);
  return m;
}

/**
 * Pure: fold one produced deliverable into LATEST.json. The champion entry keeps
 * its flat fields (readers of the 11-21 format still work); challengers live in
 * `challengers[]`, one per edition, and never replace the champion.
 */
export function foldLatest(latest, kind, entry, role = "champion") {
  const prev = latest[kind] || {};
  const challengers = Array.isArray(prev.challengers) ? prev.challengers : [];
  if (role === "challenger") {
    const rest = challengers.filter((c) => c.edition !== entry.edition);
    const { challengers: _drop, ...champion } = prev.edition
      ? prev
      : { edition: null, method: null, role: "champion" };
    return {
      ...latest,
      [kind]: { ...champion, challengers: [...rest, { ...entry, role: "challenger" }] }
    };
  }
  return { ...latest, [kind]: { ...entry, role: "champion", challengers } };
}

const tally = (xs, f) => {
  const o = {};
  for (const x of xs) {
    const k = f(x);
    o[k] = (o[k] || 0) + 1;
  }
  return o;
};

/** Pure: the manifest body from what the run used and produced. */
export function buildEditionManifest({
  edition,
  generated,
  release,
  agent,
  items,
  cardMeta,
  promptVersion,
  produced,
  files,
  role = "champion"
}) {
  const carded = items.filter((i) => cardMeta.has(i.id));
  const metas = carded.map((i) => cardMeta.get(i.id));
  return {
    schema: "longview.edition/1",
    edition,
    generated,
    role,
    methods: Object.fromEntries(produced.map((k) => [k, methodFor(k, role)])),
    code: {
      tag: release?.tag ?? null,
      commit: release?.commit ?? null,
      head: release?.head ?? null,
      dirty: Boolean(release?.dirty)
    },
    model: {
      generation: agent?.model ?? null,
      ingest: agent?.ingest_model ?? null,
      embed: agent?.embed_model ?? null
    },
    prompts: {
      current: promptVersion,
      // Older cards predate the field: shown as "unrecorded", never back-filled.
      on_cards: tally(metas, (m) => m.prompt_version || "unrecorded")
    },
    inputs: {
      sessions_or_episodes: items.length,
      carded: carded.length,
      by_machine_agent: tally(carded, (i) => `${i.host || "unknown"}/${i.agent}`),
      card_models: tally(metas, (m) => m.model || "unrecorded")
    },
    files
  };
}

const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

/**
 * Pure (T-032): fold a freshly built manifest into the one already in the edition folder.
 * methods = union (a re-made deliverable replaces only its own entry); deliverables[kind]
 * records the code/model/prompts/time that made THAT deliverable; files = what is on disk now.
 */
export function foldEditionManifest(prev, built, produced) {
  if (prev && prev.edition === built.edition && (prev.role ?? "champion") !== built.role)
    throw new Error(
      `edition ${built.edition} is a ${prev.role ?? "champion"} edition — refusing to fold a ${built.role} deliverable into it`
    );
  const same = prev && prev.edition === built.edition;
  const made = Object.fromEntries(
    produced.map((k) => [
      k,
      {
        generated: built.generated,
        code: built.code,
        model: built.model,
        prompts: built.prompts?.current ?? null
      }
    ])
  );
  return {
    ...built,
    methods: { ...(same ? prev.methods : {}), ...built.methods },
    deliverables: { ...(same ? prev.deliverables || {} : {}), ...made }
  };
}

/**
 * T-094: the short SAD goes along only when it was made from THIS full SAD (it names the hash of its
 * source). An older one is left behind: two SADs of different runs in one edition would disagree.
 */
export function copyShortSad(dataOut, editionDir, base) {
  const full = path.join(dataOut, `${base}.md`);
  const short = path.join(dataOut, `${shortName(base)}.md`);
  if (!fs.existsSync(full) || !fs.existsSync(short)) return false;
  if (!fs.readFileSync(short, "utf8").includes(`\`${sha12(fs.readFileSync(full, "utf8"))}\``))
    return false;
  for (const f of [short, short.replace(/\.md$/, ".pdf")])
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(editionDir, path.basename(f)));
  return true;
}

/**
 * IO: copy this run's SAD into the edition folder (the SAD generator writes a fixed
 * name in data_out and would otherwise be overwritten next run), write MANIFEST.json,
 * and point data_out/LATEST.json at it. Returns the manifest.
 */
export function writeEdition({
  dataOut,
  opusDir,
  produced,
  inventory,
  cardsDir,
  role = "champion",
  ...rest
}) {
  for (const k of produced) methodFor(k, role); // refuse an unknown role/method before writing anything
  const editionDir = path.join(dataOut, ...opusDir.split("/"));
  fs.mkdirSync(editionDir, { recursive: true });
  if (produced.includes("sad"))
    for (const ext of ["pdf", "md"]) {
      const src = path.join(dataOut, `${sadGenerator(role).base}.${ext}`);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(editionDir, path.basename(src)));
    }
  if (produced.includes("sad")) copyShortSad(dataOut, editionDir, sadGenerator(role).base);
  const cardMeta = new Map();
  for (const i of inventory) {
    const m = path.join(cardsDir, `${i.id}.meta.json`);
    if (fs.existsSync(path.join(cardsDir, `${i.id}.json`)))
      try {
        cardMeta.set(i.id, JSON.parse(fs.readFileSync(m, "utf8")));
      } catch {
        cardMeta.set(i.id, {});
      }
  }
  const files = fs
    .readdirSync(editionDir)
    .filter((f) => /\.(pdf|md)$/i.test(f))
    .sort()
    .map((f) => {
      const p = path.join(editionDir, f);
      return { name: f, bytes: fs.statSync(p).size, sha256: sha256(p) };
    });
  const edition = path.basename(editionDir);
  const built = buildEditionManifest({
    ...rest,
    edition,
    produced,
    items: inventory,
    cardMeta,
    files,
    role
  });
  // T-032 (C1): an edition is often made by several runs (SAD in one, book in another, a
  // resume after a stop). Each run used to REPLACE the manifest, so the edition forgot the
  // deliverables earlier runs made. Fold instead: keep every method, and record per deliverable
  // which code/model/time made it. A folder never mixes champion and challenger.
  const mfPath = path.join(editionDir, "MANIFEST.json");
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(mfPath, "utf8"));
  } catch {
    /* first deliverable of this edition */
  }
  const manifest = foldEditionManifest(prev, built, produced);
  fs.writeFileSync(mfPath, JSON.stringify(manifest, null, 2));

  const latestPath = path.join(dataOut, "LATEST.json");
  let latest = {};
  try {
    latest = JSON.parse(fs.readFileSync(latestPath, "utf8"));
  } catch {
    /* first edition */
  }
  for (const k of produced)
    latest = foldLatest(
      latest,
      k,
      {
        method: methodFor(k, role).label,
        edition,
        generated: manifest.generated,
        folder: path.relative(dataOut, editionDir).replace(/\\/g, "/"),
        manifest: path.relative(dataOut, path.join(editionDir, "MANIFEST.json")).replace(/\\/g, "/")
      },
      role
    );
  latest.updated = manifest.generated;
  fs.writeFileSync(latestPath, JSON.stringify(latest, null, 2));
  return { manifest, editionDir };
}
