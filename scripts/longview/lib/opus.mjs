// The opus phase — "The AI Vampire": a book-length synthesis (200+ pages)
// built the only way a 4k-context local model can build one: hierarchically.
// One outline call (parts+chapters) → one sections call per chapter → one
// retrieval-grounded generation call per section (~90-110 sections), each
// bounded, each cited, each resume-safe (a section file on disk is done).
// Greater-than-the-sum comes from structure + retrieval, not context length.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { config, workspaceDir, stateDir } from "./config.mjs";
import { chat, lastBalancedJson, repairTruncatedJson } from "./llm.mjs";
import { appendLedger, writeStatus } from "./ledger.mjs";
import { BOOK_GROUNDED_METHOD, groundSection } from "./citation_grounding.mjs";
import {
  BOOK_FACTS_METHOD,
  factOutline,
  readTrial,
  sectionLines,
  sectionRequest,
  tellable,
  wornPhrases,
  writeFactSection
} from "./fact_book.mjs";
import { SearchUnavailable, assertSearchWorks, evidenceForWithSources } from "./retrieve.mjs";
import { buildArcs, arcsForChapter, arcBriefs } from "./arcs.mjs";
import { chaptersByLine } from "./plot_lines.mjs";
import { cycleRecords, makingBlock } from "./making.mjs";
import { CHALLENGER_METHODS, METHODS, namedBookMethod } from "./edition.mjs";
import {
  knownSids,
  shownSids,
  citedSids,
  checkCitations,
  stripInvalidCitations,
  normaliseCitations,
  trimCutEnd,
  allowedBlock
} from "./citations.mjs";
import { repairMarkdown } from "./md_fences.mjs";
import { BOOK_MEDIA_METHOD, loadMediaRecord, mediaBlock, mediaFacts, withMedia } from "./media.mjs";
import { chunkTag, eraCounts, eraOutline, loadEras, scopeChunks, sessionIndex } from "./eras.mjs";
import {
  GENESIS_BOOK_METHODS,
  ERA_BOOK_METHODS,
  MEDIA_BOOK_METHODS,
  eraRecordBlock,
  eraRecordFacts,
  genesisBlock,
  genesisFacts,
  loadEstateRecord,
  withGenesis
} from "./genesis.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prompt = (name) =>
  fs.readFileSync(path.join(__dirname, "..", "prompts", `${name}.md`), "utf8");

// Output subdir is configurable (config.OPUS_DIR) so a fresh iteration can be
// built without clobbering a prior book — the "opus" default keeps legacy paths.
const opusDir = (...p) => workspaceDir("data_out", ...config.OPUS_DIR.split("/"), ...p);

function readIf(p, cap = 4000) {
  try {
    return fs.readFileSync(p, "utf8").slice(0, cap);
  } catch {
    return "";
  }
}

function foundationDigest() {
  const out = workspaceDir("data_out");
  const parts = [
    `## Themes\n${readIf(path.join(out, "THEMES.md"), 5000)}`,
    // Chronological spine (deterministic, from reduce) — the outline and chapter
    // specs follow the actual arc of the journey, not just thematic clusters.
    `## Timeline (the journey, month by month)\n${readIf(path.join(out, "TIMELINE.md"), 3500)}`,
    `## Portfolio report (excerpt)\n${readIf(path.join(out, "PORTFOLIO-REPORT.md"), 2500)}`
  ];
  try {
    const dossiers = fs
      .readdirSync(path.join(out, "dossiers"))
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => f.replace(/\.md$/, ""));
    parts.push(`## Projects with dossiers\n${dossiers.join(", ")}`);
  } catch {
    /* none yet */
  }
  try {
    const notes = fs
      .readdirSync(path.join(out, "discovery"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => "- " + readIf(path.join(out, "discovery", f), 120).split("\n")[0]);
    if (notes.length) parts.push(`## Discovery notes\n${notes.join("\n")}`);
  } catch {
    /* none yet */
  }
  return parts.join("\n\n");
}

// Sorted, clipped digest of the post-graph session reviews — the cross-session
// collation material that grounds the reflection sections.
function reviewsDigest(cap = 3200) {
  const rDir = workspaceDir("data_out", "reviews");
  try {
    return fs
      .readdirSync(rDir)
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => readIf(path.join(rDir, f), 800))
      .join("\n\n---\n\n")
      .slice(0, cap);
  } catch {
    return "";
  }
}

async function jsonCall(name, system, user, maxTokens, requiredKey = null, minItems = 1) {
  // Two attempts. Hard-won constraints on this stack (all ledgered live):
  // - lemonade's JSON mode (response_format json_object) makes qwen3.5 stop
  //   mid-object at ~300 tokens and interleave stray scalars ("parts": [1,
  //   {…}]) — while plain-text calls of the same length complete fine. So ask
  //   for JSON in the prompt and parse it out (lastBalancedJson strips prose).
  // - Early stops lose the closing braces and lastBalancedJson then finds an
  //   INNER object: fall back to truncation repair before declaring invalid.
  // - Validity = the required key holds ≥ minItems real entries (objects with
  //   a title); stray scalars are filtered out rather than fatal downstream.
  const normalize = (o) => {
    if (!o) return null;
    if (!requiredKey) return o;
    const v = Array.isArray(o[requiredKey]) ? o[requiredKey] : null;
    if (!v) return null;
    const items = v.filter((x) => x && typeof x === "object" && typeof x.title === "string");
    return items.length >= minItems ? { ...o, [requiredKey]: items } : null;
  };
  let lastHead = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = Date.now();
    const feedback =
      attempt > 0
        ? `\n\nYour previous answer was not valid (${lastHead ? `it began: ${lastHead}` : "empty"}). Return ONLY the complete JSON object, nothing else, and keep it compact.`
        : "";
    const res = await chat({
      system,
      user: user + feedback,
      maxTokens,
      temperature: attempt === 0 ? 0.5 : 0.3
    });
    const parsed =
      normalize(lastBalancedJson(res.content)) ?? normalize(repairTruncatedJson(res.content));
    appendLedger({
      phase: "opus",
      artifact: name,
      ms: Date.now() - started,
      prompt_tokens: res.prompt_tokens,
      completion_tokens: res.completion_tokens,
      attempt,
      ok: Boolean(parsed)
    });
    if (parsed) return parsed;
    lastHead = res.content.slice(0, 120).replace(/\s+/g, " ");
    console.log(`[opus] ${name} attempt ${attempt + 1} invalid — head: ${lastHead}`);
  }
  return null;
}

async function buildOutline(interrupted) {
  const outlinePath = opusDir("outline.json");
  const realParts = (o) =>
    Array.isArray(o?.parts)
      ? o.parts.filter((p) => p && typeof p === "object" && typeof p.title === "string")
      : [];
  let outline = null;
  if (GENESIS_MODE && !GROUND_MODE && !FACTS_MODE && process.env.LONGVIEW_BOOK_SEED_DIR) {
    const seeded = seedFromEdition(
      workspaceDir("data_out", ...process.env.LONGVIEW_BOOK_SEED_DIR.split("/")),
      opusDir()
    );
    if (seeded)
      console.log(
        `[opus] V3.2 seeded ${seeded} written sections from ${process.env.LONGVIEW_BOOK_SEED_DIR}`
      );
  }
  try {
    outline = JSON.parse(fs.readFileSync(outlinePath, "utf8"));
    // A previous run may have persisted a degenerate outline (stray scalars in
    // parts, or a single salvaged part) — rebuild rather than resume garbage.
    const parts = realParts(outline);
    // (a V3.5 plan is made by code; a trial of one era has one part)
    if (parts.length >= 3 || (outline.method === BOOK_FACTS_METHOD && parts.length))
      outline.parts = parts;
    else outline = null;
  } catch {
    /* build it */
  }
  if (!outline && ERA_MODE) {
    // V3 (challenger): the parts ARE the five eras — deterministic, never planned by the model.
    outline = eraOutline(era().eras, era().counts);
    console.log(`[opus] V3 outline: ${outline.parts.length} era parts (${outline.arc})`);
    fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  }
  // T-095: a V3.5 plan is complete; adding the prologue or recaps again on a restart would plan anew.
  const ready = FACTS_MODE && outline?.method === BOOK_FACTS_METHOD;
  if (outline && !ready && GENESIS_MODE && !outline.parts.some((p) => p.genesis)) {
    outline = withGenesis(outline, estateRec());
    console.log(
      `[opus] V3.2 outline: prologue + ${outline.parts.length - 1} era parts (${outline.arc})`
    );
    fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  }
  if (outline && !ready && MEDIA_MODE && outline.method !== BOOK_MEDIA_METHOD) {
    outline = withMedia(outline, mediaRec());
    console.log(
      `[opus] V3.3 outline: ${outline.parts.filter((p) => p.era).length} era recaps + ${outline.parts.filter((p) => p.interlude).length} interludes`
    );
    fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  }
  if (!outline) {
    // Parts only — a full 14-18 chapter outline overflows the output budget
    // and truncates into unparseable JSON (seen live). Hierarchy all the way:
    // parts → chapters-per-part → sections-per-chapter.
    console.log("[opus] outline: parts…");
    // Budget math on the 4k-ctx model: the full digest (~2.2k tokens) plus a
    // 1200-token output left no room — both attempts truncated mid-JSON
    // (2026-07-03). Trim the digest and spend the savings on output room.
    outline = await jsonCall(
      "outline",
      prompt("vampire_outline"),
      foundationDigest().slice(0, 3500),
      1800,
      "parts",
      3
    );
    if (!outline?.parts?.length) throw new Error("outline did not parse — rerun the opus phase");
    outline.parts.forEach((p, i) => {
      if (typeof p.n !== "number") p.n = i + 1;
    });
    fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  }

  if (FACTS_MODE && outline.method !== BOOK_FACTS_METHOD) {
    outline = planFactBook(outline);
    fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  }

  const renamed = repairSectionIds(outline);
  if (renamed.length) {
    console.log(
      `[opus] ${renamed.length} planned section(s) shared an id with another one; each now has its own and will be written: ${renamed.map((r) => r.to).join(", ")}`
    );
    fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  }

  // Per-part chapter breakdown, resume-safe per part (T-068 V1: planPartChapters).
  const planned = await planPartChapters(outline, {
    interrupted,
    save: () => fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2)),
    plan: (part, nextChapter, attempt = 0) =>
      jsonCall(
        `chapters:p${part.n}`,
        prompt("vampire_part_chapters"),
        [
          `## Book\n${JSON.stringify({ title: outline.title, metaphor: outline.metaphor, arc: outline.arc }).slice(0, 1200)}`,
          `## All parts\n${outline.parts.map((p) => `${p.n}. ${p.title} — ${p.theme}`).join("\n")}`,
          `## THIS part\n${JSON.stringify({ n: part.n, title: part.title, theme: part.theme })}`,
          ...(part.era
            ? [
                `## Era window\n${part.era} (${part.date_span}). Plan chapters about what happened IN this era only; name the machines that carried the work (sessions by machine: ${JSON.stringify(era().counts[part.era] || {})}).`
              ]
            : []),
          `## Chapter numbering starts at ${nextChapter}`,
          `## Evidence available\n${foundationDigest().slice(0, Math.max(400, 2500 - attempt * 800))}`
        ].join("\n\n"),
        1300,
        "chapters",
        2
      )
  });
  if (!planned) return outline;

  // Per-chapter section breakdown, resume-safe per chapter.
  for (const part of outline.parts) {
    for (const ch of part.chapters || []) {
      if (interrupted()) return outline;
      if (Array.isArray(ch.sections) && ch.sections.length) continue;
      // Reflection chapters get one fixed, deterministic section — no LLM
      // planning call, no drift.
      if (ch.reflection) {
        ch.sections = [
          {
            id: `p${part.n}c${ch.n}s1`,
            title: ch.title,
            brief: ch.brief,
            reflection: true,
            query: `lessons learned reflection patterns ${part.title} ${part.theme || ""}`
          }
        ];
        fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
        continue;
      }
      console.log(`[opus] sections for part ${part.n} ch ${ch.n}: ${ch.title}`);
      if (!(await planChapterSections(outline, outlinePath, part, ch, 3000)))
        console.log(
          `[opus] WARN sections for p${part.n}c${ch.n} did not parse — retried in this run below`
        );
    }
  }

  // T-050 F7 (2026-12-22): "the chapter will be regenerated on rerun" was a retry that
  // nobody triggered. V3 shipped Part 1 Chapter 2 as a bare heading: its plan never
  // parsed, the phase still said ok, and no rerun came. Retry IN THIS RUN with a
  // smaller evidence digest (the usual cause is an output budget overrun), and let
  // whatever is still unplanned surface in COVERAGE + the opus phase gate (hard fail).
  const retries = Math.max(0, Number(process.env.LONGVIEW_OPUS_PLAN_RETRIES ?? 2));
  for (let round = 1; round <= retries; round++) {
    const left = unplannedChapters(outline);
    if (!left.length || interrupted()) break;
    console.log(`[opus] plan retry ${round}/${retries}: ${left.length} chapter(s) still unplanned`);
    for (const { part, ch } of left) {
      if (interrupted()) break;
      if (!ch) continue; // planPartChapters already tried this part three times; the gate fails it
      await planChapterSections(outline, outlinePath, part, ch, Math.max(800, 3000 - round * 1000));
    }
  }
  const still = unplannedChapters(outline);
  if (still.length)
    console.log(
      `[opus] WARN ${still.length} chapter(s) have no sections after ${retries} retr${retries === 1 ? "y" : "ies"}: ${still.map(({ part, ch }) => (ch ? `p${part.n}c${ch.n}` : `p${part.n}`)).join(", ")} — the opus gate will fail`
    );
  return outline;
}

/**
 * T-095: the V3.5 plan. With LONGVIEW_BOOK_SEED_DIR the prologue, recaps and interludes of that finished
 * edition are taken over as they are (they are written from records); without it they are written anew.
 */
function planFactBook(outline) {
  const seedName = process.env.LONGVIEW_BOOK_SEED_DIR;
  let base = outline;
  if (seedName && !TRIAL) {
    const seed = workspaceDir("data_out", ...seedName.split("/"));
    if (path.resolve(seed).toLowerCase() === path.resolve(opusDir()).toLowerCase())
      throw new Error("V3.5 must not write into the edition it takes its fixed chapters from");
    if (hasUnwrittenSections(seed)) throw new Error(`the seed edition ${seedName} is not finished`);
    base = JSON.parse(fs.readFileSync(path.join(seed, "outline.json"), "utf8"));
    fs.mkdirSync(opusDir("sections"), { recursive: true });
    for (const p of base.parts)
      for (const c of (p.chapters || []).filter((x) => p.genesis || isFixedChapter(x)))
        for (const s of c.sections || [])
          for (const ext of [".md", ".meta.json"])
            if (fs.existsSync(path.join(seed, "sections", s.id + ext)))
              fs.copyFileSync(
                path.join(seed, "sections", s.id + ext),
                opusDir("sections", s.id + ext)
              );
  }
  const plan = factOutline(base, layers(), {
    trial: TRIAL,
    isFixed: isFixedChapter,
    withIds: withSectionIds,
    byLine: chaptersByLine,
    // the book must tell of the two agents that share one home (C0 did not)
    musts: { "ERA-5": [(t) => /dual[- ]?brain/i.test(t), (t) => /home_code/i.test(t)] }
  });
  const list = allSections(plan).filter((x) => x.s.facts);
  appendLedger({
    phase: "opus",
    artifact: "fact_plan",
    ok: list.length > 0,
    trial: TRIAL,
    sections: list.length,
    chapters: new Set(list.map((x) => x.ch.n)).size,
    sessions: new Set(list.flatMap((x) => x.s.sessions)).size
  });
  console.log(
    `[opus] V3.5 plan: ${list.length} sections from facts${TRIAL ? " (trial)" : ""}, ${new Set(list.flatMap((x) => x.s.sessions)).size} sessions`
  );
  return plan;
}

/** T-095: write one section from its facts. Returns what the section loop records. */
async function writeFromFacts({ part, ch, s, outline, prevTitle, written }) {
  const elsewhere = new Set(
    allSections(outline).flatMap((x) => (x.s === s ? [] : x.s.facts || []))
  );
  const lines = sectionLines(s, { ...layers(), elsewhere });
  if (!lines.length) throw new Error("its facts are gone: rebuild the layers and plan again");
  const tokens = { prompt: 0, completion: 0 };
  const allowed = new Set(lines.map((l) => l.sid.slice(0, 8).toLowerCase()));
  const worn = wornPhrases(written);
  const out = await writeFactSection({
    lines,
    worn,
    fallback: s.title,
    request: sectionRequest({
      book: outline.title,
      part: `${part.title} (${part.date_span || part.era})`,
      chapter: s.lead ? "" : ch.title,
      lines,
      kind: s.kind,
      lead: s.lead,
      before: prevTitle,
      worn
    }),
    gate: (md) => sectionGate(md, [], allowed),
    ask: async (kind, user, attempt) => {
      const res = await chat({
        system:
          kind === "title"
            ? "Give this section of a book a short, concrete title: 3 to 8 words that name what happens in it. Answer with the title only."
            : prompt(kind === "draft" ? "vampire_facts" : `vampire_facts_${kind}`),
        user,
        maxTokens: { draft: 2000, repair: 1100, more: 900, theme: 220, title: 40 }[kind],
        temperature: { draft: attempt ? 0.5 : 0.7, more: 0.5, theme: 0.5 }[kind] ?? 0.2
      });
      tokens.prompt += res.prompt_tokens || 0;
      tokens.completion += res.completion_tokens || 0;
      return repairMarkdown(String(res.content || "").trim()).md;
    }
  });
  return { ...out, lines, tokens, allowed };
}

/**
 * Plan one chapter's sections. Fault-isolated like the writing loop: an unparseable reply
 * or a THROW costs this chapter, never the run (the 2026-08-02 V2 build died at p1c2 when a
 * throw escaped). Returns true when sections were planned and persisted.
 */
async function planChapterSections(outline, outlinePath, part, ch, digestChars) {
  let spec = null;
  try {
    spec = await jsonCall(
      `sections:p${part.n}c${ch.n}`,
      prompt("vampire_chapter_sections"),
      [
        `## Book\n${JSON.stringify({ title: outline.title, metaphor: outline.metaphor, arc: outline.arc }).slice(0, 1500)}`,
        `## Part ${part.n}: ${part.title} — ${part.theme}`,
        `## Chapter (write sections for THIS one)\n${JSON.stringify({ part: part.n, chapter: ch.n, title: ch.title, brief: ch.brief, projects: ch.projects, motifs: ch.motifs })}`,
        `## Evidence available\n${foundationDigest().slice(0, digestChars)}`
      ].join("\n\n"),
      1400,
      "sections",
      3
    );
  } catch (e) {
    console.log(`[opus] WARN sections for p${part.n}c${ch.n} FAILED — ${e.message}`);
  }
  if (!spec?.sections?.length) return false;
  ch.sections = withSectionIds(spec.sections, part, ch);
  fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  return true;
}

/**
 * Pure (T-090): section ids are file names, so the code sets every one. The model used to choose them:
 * the prompt showed "p1c2s3", and in the C6 private book 11 sections came back with an id another
 * section already had. Two sections shared one file, so 11 were never written and 11 printed twice.
 */
export const withSectionIds = (sections, part, ch) =>
  sections.map((s, i) => ({ ...s, id: `p${part.n}c${ch.n}s${i + 1}` }));

/** Pure (T-090): every planned section whose id an earlier section already has ({part, ch, s}). */
export function repeatedSections(outline) {
  const seen = new Set();
  return allSections(outline).filter(({ s }) => {
    const id = String(s.id).toLowerCase(); // Windows: P1C1S1.md and p1c1s1.md are one file
    if (!s.id || seen.has(id)) return true; // no id = no file name
    seen.add(id);
    return false;
  });
}

/**
 * T-090: an outline planned before the fix may repeat ids, and a seeded book inherits them. The first
 * section keeps the id and its file; each later one gets a free id, so it has no file and is written.
 * Changes the outline; returns what it renamed.
 */
export function repairSectionIds(outline) {
  const taken = new Set(allSections(outline).map(({ s }) => String(s.id).toLowerCase()));
  return repeatedSections(outline).map(({ part, ch, s }) => {
    let i = ch.sections.indexOf(s) + 1;
    while (taken.has(`p${part.n}c${ch.n}s${i}`.toLowerCase())) i++;
    const from = s.id;
    s.id = `p${part.n}c${ch.n}s${i}`;
    taken.add(s.id.toLowerCase());
    return { from, to: s.id };
  });
}

/**
 * Pure (T-090): how many of the era's chunks a section needs before it stays inside its era. Two, as
 * the signed eras.mjs says, unless the era holds a single session: public era 2 does, and its one
 * session was never used.
 */
export const minChunksFor = (eraId, counts) =>
  Object.values(counts?.[eraId] || {}).reduce((a, n) => a + n, 0) === 1 ? 1 : 2;

/**
 * Plan each part's chapters, resume-safe per part. `plan(part, nextChapter)` returns the
 * model's {chapters:[...]} (or null). Returns false when interrupted.
 * T-068 V1: "has chapters" is NOT "planned" — V3.3 puts a fixed recap chapter in every era
 * part before this runs, so an unseeded book skipped every era plan and shipped as a stub.
 * needsChapterPlan() asks the real question; recap/interlude numbers ("R1", "I1") never
 * feed the numeric chapter counter; fixed chapters stay first.
 */
export async function planPartChapters(
  outline,
  { plan, interrupted = () => false, save = () => {}, log = console.log, attempts = 3 }
) {
  let nextChapter = 1;
  for (const part of outline.parts) {
    if (!needsChapterPlan(part)) {
      nextChapter = nextChapterAfter(part.chapters, nextChapter);
      continue;
    }
    if (interrupted()) return false;
    log(`[opus] chapters for part ${part.n}: ${part.title}`);
    // T-090: a later part may already have its chapters (a resumed book): never use a number twice.
    for (const p of outline.parts) nextChapter = nextChapterAfter(p.chapters, nextChapter);
    // T-090: ask again here, before the next part takes the chapter numbers this one needs.
    let spec = null;
    for (let attempt = 0; attempt < attempts && !spec?.chapters?.length; attempt++) {
      if (attempt && interrupted()) return false;
      if (attempt) log(`[opus] chapters for part ${part.n}: try ${attempt + 1} of ${attempts}`);
      try {
        spec = await plan(part, nextChapter, attempt);
      } catch (e) {
        log(`[opus] WARN chapters for part ${part.n} failed: ${e.message}`); // T-093: a try, not the run
      }
    }
    if (spec?.chapters?.length) {
      part.chapters = [
        ...fixedChapters(part),
        ...spec.chapters.map((c, i) => ({ ...c, n: nextChapter + i }))
      ];
      nextChapter += spec.chapters.length;
      // V3: chapters the book must contain (C0 had no machines, no dual brain) — added
      // deterministically, never left to the model.
      for (const fc of part.forced_chapters || [])
        if (!part.chapters.some((c) => c.forced === fc.forced))
          part.chapters.push({ ...fc, n: nextChapter++ });
      // Cohesion contract (enforced deterministically, not asked of the model):
      // every part closes with a Reflection chapter grounded in the post-graph
      // session reviews — the "greater than the sum" interludes of the journey.
      if (!part.chapters.some((c) => /reflection/i.test(c.title || ""))) {
        part.chapters.push({
          n: nextChapter++,
          title: `Reflection — ${part.title}`,
          brief:
            `A reflective interlude closing Part ${part.n}: what this stretch of the ` +
            `journey taught — patterns, reversals, and lessons across its sessions, ` +
            `grounded in the session reviews and themes. Ends looking forward.`,
          reflection: true
        });
      }
      save();
    } else {
      log(`[opus] WARN chapters for part ${part.n} did not parse — rerun resumes here`);
    }
  }
  return true;
}

/** Fixed chapters are written from records, never planned by the model (V3.3 recap/interlude). */
export const isFixedChapter = (c) => Boolean(c && (c.recap || c.interlude));
export const fixedChapters = (part) =>
  (Array.isArray(part?.chapters) ? part.chapters : []).filter(isFixedChapter);

/**
 * Pure (T-068 V1): does this part still need its chapters planned? An interlude part is
 * all fixed chapters by design; any other part needs at least one planned chapter — a
 * part holding only its fixed recap is NOT planned.
 */
export function needsChapterPlan(part) {
  if (!part || part.interlude) return false;
  const chs = Array.isArray(part.chapters) ? part.chapters : [];
  return !chs.some((c) => c && !isFixedChapter(c));
}

/** Pure: the next free chapter number — never below `current`, one past the highest numeric `n` ("R1"/"I1" ignored). */
export function nextChapterAfter(chapters, current = 1) {
  const nums = (Array.isArray(chapters) ? chapters : [])
    .map((c) => c?.n)
    .filter((n) => typeof n === "number" && Number.isFinite(n));
  return nums.length ? Math.max(current, Math.max(...nums) + 1) : current;
}

/**
 * Pure: the holes in a book plan — chapters with no sections, and parts with no chapters
 * ({part, ch: null}). Reflection chapters are planned deterministically, but an empty one
 * is still a hole. This is what made V3's empty chapter invisible: a chapter with zero
 * planned sections contributes zero to every "missing section" count.
 */
export function unplannedChapters(outline) {
  const out = [];
  for (const part of outline?.parts || []) {
    const chs = Array.isArray(part.chapters) ? part.chapters : [];
    if (needsChapterPlan(part)) out.push({ part, ch: null });
    for (const ch of chs)
      if (!Array.isArray(ch.sections) || !ch.sections.length) out.push({ part, ch });
  }
  return out;
}

// Deterministic craft gate — the prompt's rules (length, inline citations) are
// VALIDATED, not just requested. When the section carries assigned arcs, it must
// also cite at least one of the arc's real sids — that is the mechanical half of
// "actually connects across projects" (the critique call judges the rest).
// Book-level coverage memory: which retrieval sources the book has already drawn
// on. Feeds the novelty bias in evidenceForWithSources so later sections reach
// parts of the corpus earlier ones did not.
//
// IT MUST SURVIVE A RESTART. This was in-memory and "reset per run", which is fine
// only if runs never break. They do — and a resume is now the EXPECTED path, since
// every already-written section is skipped. A blind restart re-pulls the same popular
// sources the completed sections already used, which is precisely the failure mode V2
// exists to fix (V1: 86 sections, 59 of 261 cards). Rebuilt from the per-section
// .meta.json provenance we already write — no new state file, no new format.
const SEEN_SOURCES = new Set();

// V3 by-era mode: only when the book runs as the CHALLENGER and the challenger method is V3.
// The champion (V2) path is untouched. Era data is loaded once, from the ontology + inventory.
// T-052: keyed on the method the ROLE runs, not on "challenger" — after the C2 promotion the
// champion runs V3. A role with no book method gets null here and runOpus refuses at once.
const BOOK_ROLE = process.env.LONGVIEW_EDITION_ROLE || "champion";
export function bookMethodFor(role, methods = METHODS, challengers = CHALLENGER_METHODS) {
  return (role === "challenger" ? challengers.book : methods.book) || null;
}
const BOOK_METHOD = namedBookMethod() || bookMethodFor(BOOK_ROLE);
const ERA_MODE = ERA_BOOK_METHODS.has((BOOK_METHOD || {}).id);
// T-056: V3.2 = V3 + genesis prologue + era records (read from the V8.1 SAD's estate record).
const GENESIS_MODE = GENESIS_BOOK_METHODS.has((BOOK_METHOD || {}).id);
// T-058: V3.3 = V3.2 + era recaps + interludes, read from <ws>/longview/media/record.json.
const MEDIA_MODE = MEDIA_BOOK_METHODS.has((BOOK_METHOD || {}).id);
// T-070: V3.4 rewrites the citations of a finished V3.3 book; it never drafts a section itself.
const GROUND_MODE = (BOOK_METHOD || {}).id === BOOK_GROUNDED_METHOD;
// T-095: V3.5 writes every section from facts that code chose; only the fixed chapters are as before.
const FACTS_MODE = (BOOK_METHOD || {}).id === BOOK_FACTS_METHOD;
const TRIAL = readTrial(process.env.LONGVIEW_BOOK_TRIAL);
let LAYERS = null;
const layers = () => {
  if (LAYERS) return LAYERS;
  const at = (f) => stateDir("layers", f);
  if (!fs.existsSync(at("facts.jsonl")))
    throw new Error("V3.5 book needs the fact layers: run scripts/longview/layers.mjs build first");
  const known = knownSessionIds(); // a fact of a quarantined session is never told
  const facts = fs
    .readFileSync(at("facts.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((f) => tellable(f) && known.has(f.sid.slice(0, 8).toLowerCase()));
  const factById = new Map(facts.map((f) => [f.id, f]));
  const factsOf = new Map();
  for (const f of facts) (factsOf.get(f.sid) || factsOf.set(f.sid, []).get(f.sid)).push(f);
  const tissue = {};
  for (const { era_id: id } of era().eras)
    if (fs.existsSync(at(`tissue-${id}.json`)))
      tissue[id] = JSON.parse(fs.readFileSync(at(`tissue-${id}.json`), "utf8")).groups.filter((g) =>
        g.facts.every((x) => factById.has(x))
      );
  return (LAYERS = { facts, factById, factsOf, tissue });
};
let MEDIA_REC = null;
const mediaRec = () => {
  if (MEDIA_REC) return MEDIA_REC;
  const { rec, why } = loadMediaRecord(stateDir("media", "record.json"));
  if (!rec) throw new Error(`V3.3 book needs the media record: ${why}`);
  return (MEDIA_REC = rec);
};
let ESTATE_REC = null;
const estateRec = () => {
  if (ESTATE_REC) return ESTATE_REC;
  const { rec, why } = loadEstateRecord(stateDir("lineage", "estate-record.json"));
  if (!rec) throw new Error(`V3.2 book needs the estate record: ${why}`);
  return (ESTATE_REC = rec);
};

/** T-056: seed a V3.2 edition from the champion's V3 edition (outline, arcs, written sections) once. */
export function seedFromEdition(fromDir, toDir, fsx = fs) {
  if (!fromDir || fsx.existsSync(path.join(toDir, "outline.json"))) return 0;
  if (!fsx.existsSync(path.join(fromDir, "outline.json")))
    throw new Error(`book seed ${fromDir} has no outline.json`);
  fsx.mkdirSync(path.join(toDir, "sections"), { recursive: true });
  let n = 0;
  for (const f of ["outline.json", "arcs.json"])
    if (fsx.existsSync(path.join(fromDir, f)))
      fsx.copyFileSync(path.join(fromDir, f), path.join(toDir, f));
  const sd = path.join(fromDir, "sections");
  for (const f of fsx.existsSync(sd) ? fsx.readdirSync(sd) : []) {
    fsx.copyFileSync(path.join(sd, f), path.join(toDir, "sections", f));
    if (f.endsWith(".md")) n++;
  }
  return n;
}
// Lazy (T-052): the champion now runs V3, so an eager load would make EVERY import of this
// module (every longview phase, every test) depend on the era data. Loaded once, on first use.
let ERA_CTX = null;
const era = () => (ERA_CTX ||= loadEraContext());

// T-031: the sessions a citation may name (inventory minus quarantined, plus superseded copies).
let KNOWN = null;
function knownSessionIds() {
  if (KNOWN) return KNOWN;
  const read = (p, d) => {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return d;
    }
  };
  let superseded = [];
  try {
    superseded = fs
      .readdirSync(stateDir("superseded"))
      .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"));
  } catch {
    /* none */
  }
  KNOWN = knownSids({
    inventory: read(stateDir("inventory.json"), []) || [],
    quarantined: (read(stateDir("quarantine.json"), {}) || {}).sids || [],
    superseded
  });
  if (!KNOWN.size)
    throw new Error(
      "T-031: no known session ids (inventory.json empty or unreadable) — refusing to write cited prose"
    );
  return KNOWN;
}

function loadEraContext() {
  const { eras, why } = loadEras();
  if (!eras.length) throw new Error(`V3 book needs the five eras: ${why}`);
  const read = (p, d) => {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return d;
    }
  };
  const quarantined = new Set((read(stateDir("quarantine.json"), {}) || {}).sids || []);
  const index = sessionIndex(read(stateDir("inventory.json"), []), eras, quarantined);
  return { eras, index, counts: eraCounts(index) };
}

function loadSeenSources() {
  const dir = opusDir("sections");
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let restored = 0;
  for (const f of files) {
    if (!f.endsWith(".meta.json")) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      for (const src of meta.evidence_sources || []) {
        SEEN_SOURCES.add(String(src.source || "").slice(0, 40));
        restored++;
      }
    } catch {
      /* a corrupt meta costs its own provenance, never the run */
    }
  }
  return restored;
}

// The book's theme, checked mechanically (2026-11-18: the v3 book named the vampire 3 times in
// 36,684 words; the prompt asked for the metaphor "with restraint" and nothing checked it).
// A section must name the vampire AND use the metaphor's language at least once more.
const THEME_RE =
  /\b(vampir\w*|feed(?:s|ing)?|fed|drain(?:s|ed|ing)?|hunger\w*|hungry|blood\w*|bit(?:e|es|ten)|thirst\w*|garlic|undead|fangs?|coffin|daylight|sunlight)\b/gi;
export function themeHits(text) {
  const hits = (String(text).match(THEME_RE) || []).map((h) => h.toLowerCase());
  return { hits: hits.length, named: hits.some((h) => h.startsWith("vampir")) };
}

export function sectionGate(text, arcSids = [], allowed = null) {
  const words = text.split(/\s+/).filter(Boolean).length;
  const cites = (text.match(/\((sid|concept|doc):\s*[^)]+\)/g) || []).length;
  const citedSids = (text.match(/\(sid:\s*[a-z0-9]{6,}\s*\)/gi) || []).map((m) =>
    m
      .replace(/.*sid:\s*/i, "")
      .replace(/\s*\).*/, "")
      .slice(0, 8)
      .toLowerCase()
  );
  // T-031: never demand an arc sid the section may not cite (unknown / quarantined).
  const arcSet = new Set(
    arcSids.map((s) => s.slice(0, 8).toLowerCase()).filter((s) => !allowed || allowed.has(s))
  );
  const hitsArc = arcSet.size ? citedSids.some((s) => arcSet.has(s)) : true;
  const errs = [];
  if (words < 400) errs.push(`too short (${words} words; need 650-950)`);
  if (words > 1300) errs.push(`too long (${words} words; need 650-950)`);
  if (cites < 4)
    errs.push(
      `only ${cites} inline citation(s); need 5-9 distinct — (sid: …) from your allowed list, or (concept: X) / (doc: name)`
    );
  const bad = allowed ? checkCitations(text, allowed).invalid : [];
  if (bad.length)
    errs.push(
      `these session ids are NOT in your evidence — remove them, never invent an id: ${bad.slice(0, 6).join(", ")}${bad.length > 6 ? ` (+${bad.length - 6})` : ""}`
    );
  if (arcSet.size && !hitsArc)
    errs.push(
      `cite at least one of this section's arc sids: ${[...arcSet].slice(0, 4).join(", ")}`
    );
  const theme = themeHits(text);
  if (!theme.named || theme.hits < 2)
    errs.push(
      "tie this episode to the AI Vampire theme in plain words: name the vampire, say what fed on what, what was drained, and what held the hunger in check"
    );
  return { errs, words, cites, hitsArc, theme: theme.hits, invalid_sids: bad };
}

/** T-060: the revise prompt tail — the best draft so far, shown, plus what to fix (pure, tested). */
export function reviseFeedback(attempt, best, bestGate, problems) {
  if (!(attempt > 0) || !problems?.length || !best) return "";
  const short =
    bestGate && bestGate.words < 650
      ? `\n- it has ${bestGate.words} words: expand to 650-950 with more of the evidence above (new paragraphs, new citations), do not pad`
      : "";
  return `\n\n## Your previous draft (revise THIS text: keep what works, keep its citations, fix only the problems below)\n${best}\n\n## Fix these problems from your previous draft\n- ${problems.join("\n- ")}${short}`;
}

// One connective-editor pass (LLM): does the draft draw the arc's cross-project
// connection, or just describe one project? Returns fixes to fold into a revise.
async function critiqueSection(arcList, draft) {
  if (!arcList?.length) return { fixes: [], connects: null };
  try {
    const res = await chat({
      system: prompt("vampire_critique"),
      user: [`## Assigned arcs\n${arcBriefs(arcList)}`, `## Draft\n${draft.slice(0, 5000)}`].join(
        "\n\n"
      ),
      maxTokens: 500,
      temperature: 0.2,
      json: true
    });
    const v = lastBalancedJson(res.content) ?? repairTruncatedJson(res.content) ?? {};
    const fixes = Array.isArray(v.fixes)
      ? v.fixes.filter((f) => typeof f === "string").slice(0, 4)
      : [];
    // Weak on any connective axis → surface it as a fix even if the model left fixes empty.
    if (v.connects === false && !fixes.length)
      fixes.push(
        "draw the actual cross-project connection the arc names — don't describe one project in isolation"
      );
    if (v.cites_arc_sids === false) fixes.push("cite at least one sid from the assigned arc beats");
    if (v.invented === true)
      fixes.push("remove any project, sid, quote or number not in the evidence");
    if (v.theme === false)
      fixes.push(
        "make the vampire theme do work here: say what fed on what in this episode and what held the hunger in check"
      );
    return { fixes, connects: v.connects ?? null, invented: v.invented ?? null };
  } catch {
    return { fixes: [], connects: null };
  }
}

function allSections(outline) {
  const list = [];
  for (const part of outline.parts || []) {
    for (const ch of part.chapters || []) {
      for (const s of ch.sections || []) list.push({ part, ch, s });
    }
  }
  return list;
}

const sectionOnDisk = (id) => fs.existsSync(opusDir("sections", `${id}.md`));

/** True unless a complete outline exists and every section in it is already on disk. */
export function hasUnwrittenSections(dir = opusDir()) {
  try {
    const outline = JSON.parse(fs.readFileSync(path.join(dir, "outline.json"), "utf8"));
    const chapters = outline.parts.flatMap((p) => p.chapters || []);
    // T-093: a part that holds only its fixed recap has no plan either, so ask unplannedChapters.
    if (!chapters.length || unplannedChapters(outline).length) return true;
    // T-090: two sections on one file: one of them is in no book. Not finished, so never a seed.
    if (repeatedSections(outline).length) return true;
    return allSections(outline).some(
      ({ s }) => !fs.existsSync(path.join(dir, "sections", `${s.id}.md`))
    );
  } catch {
    return true;
  }
}

/** 8-character id → card, for the workspace this book is for (the public one holds redacted cards). */
function cardsBySid() {
  const by = new Map();
  for (const f of fs.readdirSync(stateDir("cards")).sort())
    if (f.endsWith(".json") && !f.endsWith(".meta.json") && !by.has(f.slice(0, 8)))
      by.set(f.slice(0, 8).toLowerCase(), path.join(stateDir("cards"), f));
  const read = new Map();
  return (sid) => {
    if (!read.has(sid))
      read.set(sid, by.has(sid) ? JSON.parse(fs.readFileSync(by.get(sid), "utf8")) : null);
    return read.get(sid);
  };
}

/**
 * T-070: write every section of the V3.4 book from the finished champion section, changing only its
 * citations. Resumes like the writer does (a section on disk is done). False = interrupted.
 */
async function groundBook(interrupted) {
  const seedName = process.env.LONGVIEW_BOOK_SEED_DIR;
  if (!seedName)
    throw new Error("V3.4 needs LONGVIEW_BOOK_SEED_DIR: the finished champion edition");
  const seed = workspaceDir("data_out", ...seedName.split("/"));
  if (path.resolve(seed).toLowerCase() === path.resolve(opusDir()).toLowerCase())
    throw new Error("V3.4 must not write into the champion edition it starts from");
  if (hasUnwrittenSections(seed))
    throw new Error(`the champion edition ${seedName} is not finished`);
  fs.mkdirSync(opusDir("sections"), { recursive: true });
  for (const f of ["outline.json", "arcs.json"])
    if (!fs.existsSync(opusDir(f))) fs.copyFileSync(path.join(seed, f), opusDir(f));
  const outline = JSON.parse(fs.readFileSync(opusDir("outline.json"), "utf8"));
  const arcs = JSON.parse(fs.readFileSync(opusDir("arcs.json"), "utf8")).arcs || [];
  const known = knownSessionIds();
  const cardAt = cardsBySid();
  const cardOf = (sid) => (known.has(sid) ? cardAt(sid) : null); // a quarantined card is never read
  const ids = [...new Map(allSections(outline).map((x) => [x.s.id, x])).values()];
  const seedText = (id) =>
    normaliseCitations(fs.readFileSync(path.join(seed, "sections", `${id}.md`), "utf8"), known)
      .text;
  // session → number of sections that cite it NOW: the new text where a section is done, else the seed.
  // Kept up to date, so the last section that cites a session can never give it away.
  const citedIn = new Map();
  const count = (text, by) => {
    for (const x of new Set(citedSids(text))) citedIn.set(x, (citedIn.get(x) || 0) + by);
  };
  for (const { s } of ids) {
    const file = opusDir("sections", `${s.id}.md`);
    count(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : seedText(s.id), 1);
  }
  const total = { kept: 0, rewritten: 0, quoted: 0, removed: 0, retried: 0 };
  let n = 0;
  for (const { ch, s } of ids) {
    n++;
    const file = opusDir("sections", `${s.id}.md`);
    if (fs.existsSync(file)) continue;
    if (interrupted()) return false;
    const started = Date.now();
    const tokens = { prompt: 0, completion: 0 };
    const meta = JSON.parse(
      fs.readFileSync(path.join(seed, "sections", `${s.id}.meta.json`), "utf8")
    );
    const before = seedText(s.id);
    const arcSids = meta.arc_sids || [];
    const ask = async (request, attempt) => {
      const res = await chat({
        system: prompt(attempt === "facts" ? "vampire_ground_fact" : "vampire_ground"),
        user: request,
        maxTokens: 900,
        temperature: attempt === 0 ? 0.4 : 0.2
      });
      tokens.prompt += res.prompt_tokens || 0;
      tokens.completion += res.completion_tokens || 0;
      return res.content;
    };
    const found = [...shownSids(JSON.stringify(meta.evidence_sources || []), known)];
    const must = new Set(citedSids(before).filter((x) => citedIn.get(x) === 1));
    const oneOf = arcSids.map((x) => x.slice(0, 8).toLowerCase());
    const out = await groundSection(before, {
      cardOf,
      ask,
      mustKeep: /vampir/i,
      found,
      must,
      oneOf
    });
    const gate = sectionGate(out.md, arcSids, known);
    const arcList = arcs.filter((a) => (meta.arcs || []).includes(a.title));
    const critique = await critiqueSection(arcList, out.md); // T-060: judge the text that ships
    for (const k of Object.keys(total)) total[k] += out.stats[k];
    fs.writeFileSync(file, out.md);
    count(before, -1);
    count(out.md, 1);
    fs.writeFileSync(
      opusDir("sections", `${s.id}.meta.json`),
      JSON.stringify(
        {
          ...meta,
          seed: seedName,
          connects: critique.connects,
          cited_sids: checkCitations(out.md, known).valid,
          cites_before: citedSids(before).length,
          grounding: out.stats,
          tokens,
          gate,
          model: config.LONGVIEW_MODEL,
          ts: new Date().toISOString()
        },
        null,
        2
      )
    );
    appendLedger({
      phase: "opus",
      artifact: `section:${s.id}`,
      ms: Date.now() - started,
      prompt_tokens: tokens.prompt,
      completion_tokens: tokens.completion,
      words: gate.words,
      citations: gate.cites,
      grounding: out.stats,
      ok: gate.errs.length === 0,
      ...(gate.errs.length ? { gate_errors: gate.errs } : {})
    });
    const g = out.stats;
    console.log(
      `[opus] ${s.id} grounded (${n}/${ids.length}, ${((Date.now() - started) / 1000).toFixed(0)}s): ${g.kept} kept, ${g.rewritten} rewritten, ${g.quoted} quoted, ${g.removed} removed (ch ${ch.n})`
    );
    writeStatus({ phase: "opus", opus_sections_done: n, opus_sections_total: ids.length });
  }
  appendLedger({ phase: "opus", artifact: "grounding", ok: true, ...total });
  console.log(`[opus] V3.4 grounding: ${JSON.stringify(total)}`);
  return true;
}

/** True when the section's own record says the search returned nothing. No record = cannot tell. */
export function sectionIsBlind(id, dir = opusDir()) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "sections", `${id}.meta.json`), "utf8"));
    return Array.isArray(m.evidence_sources) && m.evidence_sources.length === 0;
  } catch {
    return false;
  }
}

export async function runOpus({ interrupted = () => false } = {}) {
  // Fail before any GPU call, not after hours of drafting (writeEdition would refuse it at the end).
  if (!BOOK_METHOD)
    throw new Error(
      `no ${BOOK_ROLE} book method registered (edition.mjs) — run the book as champion or register a challenger`
    );
  if (ERA_MODE) era(); // V3 needs the five eras: refuse now if they are missing
  if (GENESIS_MODE) estateRec(); // V3.2 needs the estate record: refuse before any GPU call
  if (MEDIA_MODE) mediaRec(); // V3.3 needs the media record: refuse before any GPU call
  if (GROUND_MODE) {
    if (!(await groundBook(interrupted))) return;
  } else if (FACTS_MODE)
    layers(); // V3.5 needs the facts: refuse before any GPU call
  else if (hasUnwrittenSections()) await assertSearchWorks(); // T-080: never write blind
  fs.mkdirSync(opusDir("sections"), { recursive: true });
  const outline = await buildOutline(interrupted);
  if (FACTS_MODE && allSections(outline).some((x) => !x.s.facts && !sectionOnDisk(x.s.id)))
    await assertSearchWorks(); // a fixed chapter that was not taken over is still written from search
  // Timeline-walked arcs: the cross-project through-lines every chapter draws on.
  const arcData = FACTS_MODE ? { arcs: [] } : await buildArcs({ interrupted });
  const chapterArcs = new Map(); // ch.n → arcs[]
  for (const part of outline.parts || [])
    for (const ch of part.chapters || [])
      chapterArcs.set(ch.n, ch.reflection ? [] : arcsForChapter(ch, arcData.arcs || []));
  const sections = allSections(outline);
  console.log(
    `[opus] ${sections.length} sections planned · ${arcData.arcs?.length || 0} arcs assigned across chapters`
  );
  // Restore coverage memory from already-written sections so a resume keeps pushing into
  // fresh corpus instead of re-drawing the popular sources the finished sections used.
  if (process.env.LONGVIEW_OPUS_V2 === "1") {
    const restored = loadSeenSources();
    if (restored)
      console.log(
        `[opus] coverage memory restored — ${SEEN_SOURCES.size} distinct sources from ${restored} prior citations`
      );
  }
  let done = 0,
    failed = 0;

  for (const { part, ch, s } of sections) {
    const file = opusDir("sections", `${s.id}.md`);
    if (fs.existsSync(file)) {
      done++;
      continue;
    }
    if (interrupted()) break;
    const started = Date.now();
    if (s.facts) {
      try {
        const at = sections.findIndex((x) => x.s.id === s.id);
        const r = await writeFromFacts({
          part,
          ch,
          s,
          outline,
          prevTitle: at > 0 && sections[at - 1].part === part ? sections[at - 1].s.title : "",
          written: sections
            .filter((x) => x.s.facts)
            .map((x) => readIf(opusDir("sections", `${x.s.id}.md`), 20000))
            .filter(Boolean)
        });
        s.title = r.title;
        if (s.lead) ch.title = r.chapter || r.title;
        const cited = checkCitations(r.md, r.allowed).valid;
        const ok = r.gate.errs.length === 0;
        // the record first: a text on disk counts as done, so it must never stand without its record
        fs.writeFileSync(
          opusDir("sections", `${s.id}.meta.json`),
          JSON.stringify(
            {
              id: s.id,
              method: BOOK_FACTS_METHOD,
              title: s.title,
              chapter: s.lead ? ch.title : undefined,
              group: s.group,
              evidence_sources: r.lines.map((l) => ({ source: l.sid, fact: l.id, main: l.main })),
              facts_told: r.facts,
              cited_sids: cited,
              allowed_sids: r.allowed.size,
              checks: r.stats,
              ...(TRIAL ? { raw: r.raw } : {}),
              tokens: r.tokens,
              gate: r.gate,
              model: config.LONGVIEW_MODEL,
              ts: new Date().toISOString()
            },
            null,
            2
          )
        );
        fs.writeFileSync(file, r.md);
        fs.writeFileSync(opusDir("outline.json"), JSON.stringify(outline, null, 2));
        if (ok) done++;
        else failed++;
        appendLedger({
          phase: "opus",
          artifact: `section:${s.id}`,
          ms: Date.now() - started,
          prompt_tokens: r.tokens.prompt,
          completion_tokens: r.tokens.completion,
          words: r.gate.words,
          citations: r.gate.cites,
          checks: r.stats,
          ok,
          ...(ok ? {} : { gate_errors: r.gate.errs })
        });
        console.log(
          `[opus] ${s.id} ${ok ? "ok" : "GATE-FAIL (kept best draft)"} (${done}/${sections.length}, ${((Date.now() - started) / 1000).toFixed(0)}s, ${r.gate.words} words, ${r.gate.cites} cites of ${cited.length} sessions, ${r.stats.fixed} sentences fixed, ${r.stats.added} added, ${r.stats.left_out} left out)`
        );
      } catch (e) {
        failed++;
        appendLedger({
          phase: "opus",
          artifact: `section:${s.id}`,
          ok: false,
          error: String(e.message)
        });
        console.log(`[opus] ${s.id} FAILED — ${e.message} (rerun resumes here)`);
      }
      writeStatus({
        phase: "opus",
        opus_sections_done: done,
        opus_sections_total: sections.length,
        opus_failed: failed,
        current_section: s.id
      });
      continue;
    }
    const arcList = chapterArcs.get(ch.n) || [];
    const arcSids = [...new Set(arcList.flatMap((a) => a.sids || []))];
    try {
      // Retrieval query is arc-biased: fold the arc threads into the query so the
      // chunks retrieved are the ones the arc connects, not scattered matches.
      const query = [s.query || `${ch.title} ${s.title}`, ...arcList.map((a) => a.thread)]
        .filter(Boolean)
        .join(" ");
      // V2 (LONGVIEW_OPUS_V2=1): retrieve wider and prefer sources the book has
      // not drawn on yet. V1 used topK 4-6 with a purely relevance-ranked pull,
      // which is why 86 sections still only reached 59 of 261 cards.
      const V2 = process.env.LONGVIEW_OPUS_V2 === "1";
      const ev = await evidenceForWithSources(query, {
        topK: V2 ? (arcList.length ? 14 : 10) : arcList.length ? 6 : 4,
        budget: s.reflection ? (V2 ? 3200 : 2400) : V2 ? 5200 : 3800,
        seen: V2 ? SEEN_SOURCES : null,
        novelty: V2 ? 1 : 0,
        // V3: keep the section inside its era's dates (when the era has cards) and tag each
        // source with the machine it came from, so the prose can name t480 / optimus.
        ...(ERA_MODE && part.era
          ? {
              scope: (cs) =>
                scopeChunks(cs, part.era, era().index, {
                  minInEra: minChunksFor(part.era, era().counts)
                }),
              tag: chunkTag
            }
          : {})
      });
      // Lever 2: surface which retrieved sources are NEW to the book (not yet cited)
      // so the section prompt steers citations into fresh corpus, not the same wells.
      // Compute BEFORE marking them seen this section.
      const novelKeys = (ev.sources || [])
        .map((s) => String(s.source || "").slice(0, 40))
        .filter((k) => k && !SEEN_SOURCES.has(k));
      if (V2) for (const src of ev.sources) SEEN_SOURCES.add(String(src.source || "").slice(0, 40));
      let evidence = ev.text;
      if (GENESIS_MODE && part.genesis)
        evidence =
          `## Genesis record (git history + chat-source manifest; facts, not sessions — never cite these as sids)\n${genesisFacts(
            estateRec()
          )
            .map((f) => `- ${f}`)
            .join("\n")}\n\n` + evidence;
      if (GENESIS_MODE && part.era)
        evidence = `${eraRecordFacts(part.era, estateRec())}\n\n${evidence}`;
      if (MEDIA_MODE && (s.recap || s.interlude || part.genesis)) {
        const facts = mediaFacts(
          s.bucket || (part.genesis ? `PRE-${(era().eras[0] || {}).era_id}` : part.era),
          mediaRec()
        );
        if (facts) evidence = `${facts}\n\n${evidence}`;
      }
      if (ERA_MODE && part.era)
        evidence =
          `## Era: ${part.title} (${part.date_span})\nEach source is tagged [machine: …]. When you draw on a source, say which machine the work happened on (t480 or optimus). Stay inside this era.\n` +
          evidence;
      if (V2 && novelKeys.length)
        evidence += `\n\n## [NEW] sources — not yet used elsewhere in the book (prefer citing these)\n${[...new Set(novelKeys)].slice(0, 12).join(", ")}`;
      const evidenceSources = ev.sources;
      // The assigned arcs — concrete cross-project connections + the real sids to
      // cite. This is the connective material the first book lacked.
      const arcContext = arcBriefs(arcList);
      if (arcContext)
        evidence += `\n\n## Narrative arcs to connect (cite their sids)\n${arcContext}`;
      // Reflection sections are grounded in the post-graph session reviews —
      // the cross-session collation is what the interlude reflects on.
      if (s.reflection) {
        const rd = reviewsDigest(2400);
        if (rd) evidence += `\n\n## Session reviews (cross-session collation)\n${rd}`;
      }
      // Continuity: the tail of the previous section, if it exists.
      const idx = sections.findIndex((x) => x.s.id === s.id);
      let prevTail = "";
      if (idx > 0) {
        const prevFile = opusDir("sections", `${sections[idx - 1].s.id}.md`);
        if (fs.existsSync(prevFile)) {
          const prev = fs.readFileSync(prevFile, "utf8");
          prevTail = prev.slice(-350);
        }
      }
      // T-031: the ids this section may cite = known ids it was SHOWN (evidence, arcs, reviews,
      // previous tail) — written out in full so the model never has to parse a filename.
      const known = knownSessionIds();
      const allowed = shownSids([evidence, prevTail].join("\n"), known, arcSids);
      evidence += `\n\n${allowedBlock(allowed)}`;
      const baseUser = [
        `## Book\n${JSON.stringify({ metaphor: outline.metaphor, arc: outline.arc }).slice(0, 1200)}`,
        `## Chapter ${ch.n}: ${ch.title}\n${ch.brief || ""}`,
        `## This section\n${JSON.stringify({ title: s.title, brief: s.brief })}`,
        s.reflection
          ? `## Note\nThis is a REFLECTION interlude: step back from scene narration; synthesise the lessons, patterns and reversals of this part across its sessions, drawing on the session reviews. Still cite.`
          : "",
        prevTail ? `## Previous section ends…\n${prevTail}` : "",
        `## Retrieved evidence\n${evidence}`
      ]
        .filter(Boolean)
        .join("\n\n");

      // draft → critique → revise. The deterministic gate (length, citations,
      // arc-sid coverage) is enforced every attempt; a connective-editor LLM
      // pass then judges whether the draft actually draws the arc's cross-
      // project connection, and its fixes fold into the revise. The best of the
      // attempts is always kept — never a hole, never a silently thin section.
      let best = null;
      let bestGate = null;
      let critique = { fixes: [], connects: null };
      let tokens = { prompt: 0, completion: 0 };
      let fenceFixes = 0;
      let citeFixes = 0;
      const MAX = arcList.length ? 3 : 2; // extra revise budget only where there's an arc to land
      for (let attempt = 0; attempt < MAX; attempt++) {
        const problems = [
          ...(bestGate ? bestGate.errs : []),
          ...(attempt > 0 ? critique.fixes : [])
        ];
        // T-060 (C3 RCA): the revise used to name "your previous draft" without SHOWING it, so
        // each retry was a fresh draft that fixed one problem and broke another (8 of 114 C3
        // sections kept a failing best draft). Revise the best draft so far, in place.
        const feedback = reviseFeedback(attempt, best, bestGate, problems);
        const res = await chat({
          system: prompt("vampire_section"),
          user: baseUser + feedback,
          maxTokens: 1500,
          temperature: attempt === 0 ? 0.65 : 0.45
        });
        tokens.prompt += res.prompt_tokens;
        tokens.completion += res.completion_tokens;
        // T-061 (carry C0-12): the model still wraps prose in ```markdown fences despite the prompt;
        // repair at the source so the stored section (and its gate) see clean text, not only at print.
        const fenced = repairMarkdown(res.content.trim());
        fenceFixes += fenced.fixes.length;
        // T-085: a real citation in the wrong brackets is put in the one form the gate reads.
        const cited = normaliseCitations(trimCutEnd(fenced.md.trim()), known);
        citeFixes += cited.changed;
        const text = cited.text;
        const g = sectionGate(text, arcSids, allowed);
        // "Better" = fewer craft errors, then stronger arc landing, then more cites.
        if (
          !best ||
          g.errs.length < bestGate.errs.length ||
          (g.errs.length === bestGate.errs.length && g.hitsArc && !bestGate.hitsArc) ||
          (g.errs.length === bestGate.errs.length &&
            g.hitsArc === bestGate.hitsArc &&
            g.cites > bestGate.cites)
        ) {
          best = text;
          bestGate = g;
        }
        // Stop early only when craft is clean AND (no arc, or the connective
        // editor is satisfied). Run the critique between draft and revise.
        if (g.errs.length === 0) {
          if (!arcList.length || attempt >= MAX - 1) break;
          critique = await critiqueSection(arcList, text);
          critique.judged = text;
          tokens.prompt += 0; // critique tokens ledgered inside its own call path
          if (!critique.fixes.length) break; // editor satisfied
        }
      }
      if (!best || best.length < 200) throw new Error("no usable draft after retry");
      // T-060: "connects" must describe the draft that SHIPS. C3 recorded a verdict on an earlier
      // draft (or none) for 41 arc sections; one record-only critique of the kept draft fixes that.
      if (arcList.length && critique.judged !== best) {
        critique = await critiqueSection(arcList, best);
        critique.judged = best;
      }
      // T-031: an invented id never ships. Strip what the retries did not fix, and say so.
      const stripped = stripInvalidCitations(best, allowed);
      if (stripped.removed.length) {
        best = stripped.text;
        bestGate = sectionGate(best, arcSids, allowed);
        console.log(
          `[opus] ${s.id} removed ${stripped.removed.length} citation(s) to ids not in its evidence`
        );
      }
      fs.writeFileSync(file, best);
      // Benny Record provenance: WHAT went into this section — the lineage edge.
      fs.writeFileSync(
        opusDir("sections", `${s.id}.meta.json`),
        JSON.stringify(
          {
            id: s.id,
            query: s.query || `${ch.title} ${s.title}`,
            reflection: !!s.reflection,
            evidence_sources: evidenceSources,
            arcs: arcList.map((a) => a.title),
            arc_sids: arcSids,
            connects: critique.connects,
            cited_sids: checkCitations(best, allowed).valid,
            allowed_sids: allowed.size,
            removed_sids: stripped.removed,
            cited_concepts: [
              ...new Set(
                (best.match(/\(concept:\s*[^)]+\)/gi) || []).map((m) =>
                  m
                    .replace(/.*concept:\s*/i, "")
                    .replace(/\s*\).*/, "")
                    .trim()
                )
              )
            ],
            tokens,
            fence_fixes: fenceFixes,
            cite_fixes: citeFixes,
            gate: bestGate,
            model: config.LONGVIEW_MODEL,
            ts: new Date().toISOString()
          },
          null,
          2
        )
      );
      const passed = bestGate.errs.length === 0;
      if (passed) done++;
      else failed++;
      appendLedger({
        phase: "opus",
        artifact: `section:${s.id}`,
        ms: Date.now() - started,
        prompt_tokens: tokens.prompt,
        completion_tokens: tokens.completion,
        words: bestGate.words,
        citations: bestGate.cites,
        removed_sids: stripped.removed.length,
        ok: passed,
        ...(passed ? {} : { gate_errors: bestGate.errs })
      });
      console.log(
        `[opus] ${s.id} ${passed ? "ok" : "GATE-FAIL (kept best draft)"} (${done}/${sections.length}, ${((Date.now() - started) / 1000).toFixed(0)}s, ${bestGate.cites} cites${arcList.length ? `, arc:${bestGate.hitsArc ? "✓" : "✗"}${critique.connects === false ? " connect:✗" : ""}` : ""})`
      );
    } catch (e) {
      failed++;
      appendLedger({
        phase: "opus",
        artifact: `section:${s.id}`,
        ok: false,
        error: String(e.message)
      });
      console.log(`[opus] ${s.id} FAILED — ${e.message} (rerun resumes here)`);
      // T-080: every later section would be written without evidence. Stop; a rerun resumes here.
      if (e instanceof SearchUnavailable) {
        writeStatus({ phase: "opus", opus_failed: failed, current_section: s.id });
        throw e;
      }
    }
    writeStatus({
      phase: "opus",
      opus_sections_done: done,
      opus_sections_total: sections.length,
      opus_failed: failed,
      current_section: s.id
    });
  }

  // Assemble whatever exists — partial assemblies are useful previews and the
  // assembly is deterministic + idempotent.
  const words = assembleBook(outline);
  const coverage = writeCoverage(outline, sections, words);
  console.log(
    `[opus] assembled: ${done}/${sections.length} sections, ~${words} words (~${Math.round(words / 350)} pages), session coverage ${(coverage * 100).toFixed(0)}%`
  );
  writeStatus({
    phase: "opus_done",
    opus_sections_done: done,
    opus_sections_total: sections.length,
    opus_words: words,
    opus_citation_coverage: +coverage.toFixed(3)
  });
}

/**
 * Pure (T-090): pairs of sections that are nearly the same text: at least `limit` of the shorter
 * one's five-word phrases are in the other. Recorded, not judged: the limit is a reading aid.
 */
export function nearCopies(entries, limit = 0.6) {
  const sets = [];
  const seen = new Set();
  for (const [id, text] of entries) {
    if (!text || seen.has(id)) continue; // the same file twice is a repeated id, not a copy
    seen.add(id);
    const w = text.toLowerCase().match(/[a-z0-9]+/g) || [];
    const grams = new Set();
    for (let i = 0; i + 5 <= w.length; i++) grams.add(w.slice(i, i + 5).join(" "));
    if (grams.size >= 20) sets.push([id, grams]);
  }
  const out = [];
  for (let i = 0; i < sets.length; i++)
    for (let j = i + 1; j < sets.length; j++) {
      const [small, big] =
        sets[i][1].size <= sets[j][1].size ? [sets[i][1], sets[j][1]] : [sets[j][1], sets[i][1]];
      let both = 0;
      for (const g of small) if (big.has(g)) both++;
      if (both / small.size >= limit)
        out.push({ a: sets[i][0], b: sets[j][0], share: +(both / small.size).toFixed(2) });
    }
  return out;
}

// Deterministic honesty report: how much of the corpus the book actually stands
// on. Written next to the book; thresholds warn (non-fatal) so a thin book is
// visible, never silent.
function writeCoverage(outline, sections, words) {
  const book = readIf(opusDir("THE-AI-VAMPIRE.md"), 10000000);
  const sids = new Set(
    (book.match(/\(sid:\s*[a-z0-9]{6,}\s*\)/gi) || []).map((m) =>
      m
        .replace(/.*sid:\s*/i, "")
        .replace(/\s*\).*/, "")
        .slice(0, 8)
    )
  );
  let totalCards = 0;
  try {
    // .meta.json ALSO ends with .json — exclude it, or the denominator doubles
    // and coverage reads at half its true value (2026-07-15: 59/376 vs 59/188).
    totalCards = fs
      .readdirSync(stateDir("cards"))
      .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json")).length;
  } catch {
    /* no cards dir */
  }
  let dossiers = [];
  let dossiersReferenced = 0;
  try {
    dossiers = fs
      .readdirSync(workspaceDir("data_out", "dossiers"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""));
    const lower = book.toLowerCase();
    dossiersReferenced = dossiers.filter((d) =>
      lower.includes(d.replace(/_/g, " ").toLowerCase())
    ).length;
  } catch {
    /* none */
  }
  let pass = 0,
    gateFail = 0,
    missing = 0,
    reflections = 0;
  // T-084: a section the search gave nothing to. 14 of these were promoted in C5 public.
  const blind = [];
  for (const { s } of sections) {
    const f = opusDir("sections", `${s.id}.md`);
    if (!fs.existsSync(f)) {
      missing++;
      continue;
    }
    if (s.reflection) reflections++;
    if (sectionIsBlind(s.id)) blind.push(s.id);
    const g = sectionGate(fs.readFileSync(f, "utf8"));
    if (g.errs.length === 0) pass++;
    else gateFail++;
  }
  const coverage = totalCards ? sids.size / totalCards : 0;
  const min = Number(process.env.LONGVIEW_OPUS_MIN_CITE_COVERAGE || 0.35);
  // F7: holes in the PLAN, which no per-section count can see (V3 p1c2).
  const holes = unplannedChapters(outline);
  // T-090: two sections on one file used to count as two written sections ("0 missing").
  const repeated = repeatedSections(outline).map(({ s }) => s.id);
  const copies = nearCopies(
    sections.map(({ s }) => [s.id, readIf(opusDir("sections", `${s.id}.md`), 200000)])
  );
  const md = [
    "# Book coverage report (deterministic)",
    "",
    `- words: ${words} (~${Math.round(words / 350)} pages)`,
    `- sections: ${pass} pass gate, ${gateFail} gate-fail (kept best draft), ${missing} missing`,
    `- chapters with no planned sections: ${holes.length}${holes.length ? ` (${holes.map(({ part, ch }) => (ch ? `p${part.n}c${ch.n}` : `p${part.n}`)).join(", ")}) — rerun opus to plan them` : ""}`,
    `- sections written without any search source: ${blind.length}${blind.length ? ` (${blind.join(", ")}) — delete them and rerun opus` : ""}`,
    `- planned sections that share an id with another one: ${repeated.length}${repeated.length ? ` (${repeated.join(", ")}) — rerun opus to write them` : ""}`,
    `- sections that are nearly the same text: ${copies.length}${copies.length ? ` (${copies.map((c) => `${c.a} ~ ${c.b}`).join(", ")})` : ""}`,
    `- reflection interludes: ${reflections}`,
    `- distinct sessions cited: ${sids.size} of ${totalCards} cards (${(coverage * 100).toFixed(1)}%)`,
    `- dossiers referenced in text: ${dossiersReferenced} of ${dossiers.length}`,
    `- citation-coverage threshold: ${min} → ${coverage >= min ? "MET" : "BELOW (see ledger)"}`,
    ""
  ].join("\n");
  fs.writeFileSync(opusDir("COVERAGE.md"), md);
  appendLedger({
    phase: "opus",
    artifact: "coverage",
    words,
    sections_pass: pass,
    sections_gate_fail: gateFail,
    sections_missing: missing,
    chapters_unplanned: holes.length,
    sections_without_sources: blind.length,
    sections_planned: sections.length,
    sections_repeated_id: repeated.length,
    sections_near_copies: copies.length,
    reflections,
    sessions_cited: sids.size,
    cards_total: totalCards,
    citation_coverage: +coverage.toFixed(3),
    dossiers_referenced: dossiersReferenced,
    dossiers_total: dossiers.length,
    ok: coverage >= min
  });
  if (coverage < min)
    console.log(
      `[opus] WARN citation coverage ${(coverage * 100).toFixed(1)}% < ${min * 100}% threshold — book stands on a thin slice of the corpus`
    );
  return coverage;
}

function assembleBook(outline) {
  const parts = [
    `# ${outline.title}`,
    `## ${outline.subtitle || ""}`,
    `\n*${outline.metaphor || ""}*\n`,
    `\n---\n`,
    `## Contents\n`
  ];
  for (const part of outline.parts || []) {
    parts.push(part.interlude ? `- **${part.title}**` : `- **Part ${part.n}: ${part.title}**`);
    for (const ch of part.chapters || [])
      parts.push(typeof ch.n === "string" ? `  - ${ch.title}` : `  - Chapter ${ch.n}: ${ch.title}`);
  }
  let words = 0;
  let made = false;
  // T-031 backstop: every section (including ones written before the citation gate) is
  // re-checked against the known sessions; an unknown id is dropped from the book, counted.
  const known = knownSessionIds();
  const audit = { cited: 0, removed: 0, sections_with_removed: 0 };
  for (const part of outline.parts || []) {
    parts.push(
      part.interlude
        ? `\n\n# ${part.title}\n\n*${part.theme || ""}*`
        : `\n\n# Part ${part.n}: ${part.title}\n\n*${part.theme || ""}*`
    );
    if (GENESIS_MODE) {
      const block = part.genesis
        ? genesisBlock(estateRec())
        : part.era
          ? eraRecordBlock(part.era, estateRec())
          : "";
      if (block) parts.push(block);
    }
    if (MEDIA_MODE) {
      const b = part.genesis ? `PRE-${(era().eras[0] || {}).era_id}` : part.era || part.bucket;
      const mb = b ? mediaBlock(b, mediaRec()) : "";
      if (mb) parts.push(mb);
    }
    for (const ch of part.chapters || []) {
      parts.push(
        typeof ch.n === "string" ? `\n\n## ${ch.title}\n` : `\n\n## Chapter ${ch.n}: ${ch.title}\n`
      );
      // T-101: the numbers of the making, once, where that story begins
      if (ch.line === "making" && !made) {
        made = true;
        const block = makingBlock({
          records: cycleRecords(
            process.env.LONGVIEW_CYCLES_DIR || workspaceDir("longview", "cycles")
          ),
          inventory: JSON.parse(fs.readFileSync(stateDir("inventory.json"), "utf8"))
        });
        if (block) parts.push(block);
      }
      for (const s of ch.sections || []) {
        const file = opusDir("sections", `${s.id}.md`);
        if (fs.existsSync(file)) {
          const raw = fs.readFileSync(file, "utf8");
          const { text, removed } = stripInvalidCitations(raw, known);
          audit.cited += checkCitations(raw, known).cited;
          if (removed.length) {
            audit.removed += removed.length;
            audit.sections_with_removed++;
          }
          words += text.split(/\s+/).length;
          parts.push(text);
        } else {
          parts.push(`### ${s.title}\n\n*(section pending — rerun the opus phase)*`);
        }
      }
    }
  }
  const book = parts.join("\n\n");
  fs.writeFileSync(opusDir("THE-AI-VAMPIRE.md"), book);
  const unknownAfter = checkCitations(book, known).invalid.length;
  appendLedger({
    phase: "opus",
    artifact: "citation_audit",
    ok: unknownAfter === 0,
    ...audit,
    unknown_after: unknownAfter,
    known: known.size
  });
  if (audit.removed)
    console.log(
      `[opus] citation audit: removed ${audit.removed} citation(s) to unknown sessions from ${audit.sections_with_removed} section(s)`
    );
  return words;
}
