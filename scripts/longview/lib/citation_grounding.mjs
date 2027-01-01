// T-070 (C6-B): every cited sentence says what the cited session's card says.
//
// The writer drafts from memory and attaches "(sid: …)" afterwards. The signed rubric checks that the
// id exists, not that the card backs the sentence: in the C2 blind check 5 of 60 did. The C6 book
// challenger (V3.4) takes the champion's finished sections and changes ONE thing, the citations. A
// paragraph whose cited sentences are all backed by a line of their card stays as it is. Any other is
// rewritten around card lines that suit it: the model writes, code checks every cited sentence against
// its line, and a sentence that still adds something is replaced by a quote of the card. The section
// cites the same sessions as before, so coverage is equal.
export const BOOK_GROUNDED_METHOD = "ai_vampire_v3_4";

// Where the numbers come from: the 64 items judged blind for C2 (T-051). The best single card line
// covers at most 0.29 of the words of every item judged partly or not supported, so 0.30 keeps no
// sentence that was judged weak. A rewrite starts from the line itself, so it must clear a higher bar.
export const KEEP_AT = 0.3;
export const REWRITE_AT = 0.5;

const FACT_FIELDS = [
  "outcomes",
  "decisions",
  "failures",
  "intent",
  "capabilities",
  "applications",
  "open_threads",
  "proposed_next"
];
const STOP = new Set(
  "the and for with from was were been its this that these those our they their which who into over not but had has have his her your you then than when while where all any each more most some such only own same too very can will just how what after before through during between without within became across about against nor also session record".split(
    " "
  )
);
const SID = /\(sid:\s*([0-9a-f]{8})[^)]*\)/gi;
const ANY_CITE = /\s*\((?:sid|concept|doc):[^)]*\)/gi;
const OTHER_CITE = /\((?:concept|doc):[^)]*\)/gi;

const stem = (w) => (w.length > 5 ? w.replace(/(ations?|ings?|ed|es|s|ly|ment)$/, "") : w);
export function words(text) {
  const raw = String(text || "")
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9_.-]*[a-z0-9]|[a-z0-9]/g);
  return new Set((raw || []).filter((w) => w.length > 2 && !STOP.has(w)).map(stem));
}
/** Share of the claim's words found in `source`. */
export function covered(claim, source) {
  const c = words(claim);
  if (!c.size) return 0;
  const s = source instanceof Set ? source : words(source);
  return [...c].filter((w) => s.has(w)).length / c.size;
}
/** Numbers, versions, file names and identifiers: a claim may only use the ones its card has. */
export function specifics(text) {
  const t = String(text || "").toLowerCase();
  return [
    ...new Set((t.match(/[a-z0-9][a-z0-9_./-]*/g) || []).map((w) => w.replace(/[./-]+$/, "")))
  ].filter((w) => /\d/.test(w) || /[_/]/.test(w) || /[a-z]\.[a-z]/.test(w));
}

/** The card's lines with the field each came from, best evidence first; a line twice counts once. */
export function cardLines(card) {
  const out = new Map();
  for (const field of FACT_FIELDS) {
    const v = card?.[field];
    for (const x of Array.isArray(v) ? v : v ? [v] : []) {
      const text = (typeof x === "string" ? x : Object.values(x || {}).join(" — "))
        .replace(/\s+/g, " ")
        .trim();
      // "None; every part was built" says there is nothing to tell
      if (text.split(" ").length >= 5 && !/^none\b/i.test(text) && !out.has(text))
        out.set(text, field);
    }
  }
  return [...out].map(([text, field]) => ({ text, field }));
}
/** The card as separate lines, best evidence first. */
export const cardFacts = (card) => cardLines(card).map((l) => l.text);
/** The lines worth telling: what was done, decided or failed. Loose notes only when a card has no other. */
const story = (card) => {
  const strong = { outcomes: 1, decisions: 1, failures: 1, intent: 1 };
  const best = cardFacts(Object.fromEntries(Object.entries(card).filter(([k]) => strong[k])));
  return best.length ? best : cardFacts(card);
};
export const cardText = (card) =>
  [card?.project, card?.period, ...cardFacts(card), ...(card?.concepts || [])].join("\n");

/** Same boundaries as the blind check, so what is checked here is what gets judged there. */
export const sentences = (paragraph) =>
  paragraph
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z(“"])/);
const plain = (s) => s.replace(ANY_CITE, "").replace(/\s+/g, " ").trim();
export const sidsIn = (s) => [
  ...new Set([...s.matchAll(SID)].map((m) => m[1].toLowerCase().slice(0, 8)))
];

/** Every number, version, file name and word of a text, whole: "2" is not in "2026-12". */
const tokens = (text) => {
  const t = new Set(
    (
      String(text || "")
        .toLowerCase()
        .match(/[a-z0-9][a-z0-9_./-]*/g) || []
    ).map((w) => w.replace(/[./-]+$/, ""))
  );
  for (const w of [...t])
    if (w.includes("/")) for (const x of w.split("/")) if (/[a-z]/.test(x)) t.add(x);
  return t;
};
const unknown = (claim, source) => {
  const known = tokens(source);
  return specifics(claim).filter((w) => !known.has(w));
};
const withProject = (fact, card) => `${fact} ${card?.project || ""}`;

/** Is this sentence backed by the card? One line must hold it, its numbers and its names. */
export const backed = (claim, card, at = KEEP_AT) =>
  cardFacts(card).some(
    (f) => covered(claim, f) >= at && !unknown(claim, withProject(f, card)).length
  );

const CAUSE =
  /\b(because|therefore|thus|so that|due to|thanks to|as a result|led to|resulting in|caused)\b/gi;
/** Why a sentence may not cite this line, or null when it says only what the line says. */
export function rewriteProblem(text, fact, card) {
  const t = String(text || "").trim();
  const n = t.split(/\s+/).filter(Boolean).length;
  if (n < 6) return "too short";
  if (n > 50) return "too long";
  if (sentences(t).length !== 1) return "more than one sentence";
  if (/\((?:sid|concept|doc):/i.test(t)) return "has a citation";
  const source = withProject(fact, card);
  const low = source.toLowerCase();
  if (unknown(t, source).length) return "a number or file name that is not in the fact";
  const names = (t.match(/(?<=[\w,;:)] )[A-Z][A-Za-z]+/g) || []).filter(
    (w) => !low.includes(w.toLowerCase())
  );
  if (names.length) return "a name that is not in the fact";
  if ((t.match(CAUSE) || []).some((c) => !low.includes(c.toLowerCase())))
    return "a cause that is not in the fact";
  if (covered(t, source) < REWRITE_AT) return "goes beyond the fact";
  return null;
}

/** Citations and [1] marks that follow a full stop belong to the sentence before it. */
export const attachCites = (p) =>
  p
    .replace(
      /([.!?])((?:\s*(?:\((?:sid|concept|doc):[^)]*\)|\[\d+\]))+)(?=\s|$)/gi,
      (_, end, c) => ` ${c.trim()}${end}`
    )
    .trim();

const isProse = (b) => !/^\s*(#|```|~~~|\||>|[-*+]\s|\d+\.\s)/.test(b);
const wordCount = (t) => t.split(/\s+/).filter(Boolean).length;
const MAX_FACTS = 4;
const CLEAR_FIT = 1; // shared rare words between a card line and the paragraph
const OWN_PULL = 1.25; // measured on the C6 book: fewest unrelated facts (47 → 38 of 1380)

/**
 * What must change: { blocks, jobs, kept, removed }. A job is one paragraph and the card lines its new
 * version must cite. Lines come from the sessions the section cites and those its own search found
 * (`found`); which paragraph tells which line is chosen by shared words, rare words counting more, so
 * a fact lands where the text already talks about it. A session in `must` (cited nowhere else in the
 * book) always stays, and so does one of `oneOf` (the section's arc): coverage never falls.
 */
export function planSection(md, cardOf, { found = [], must = null, oneOf = [] } = {}) {
  const blocks = String(md)
    .split(/\n\s*\n/)
    .map((raw) => ({ raw }));
  const jobs = [];
  const told = new Set();
  const sids = new Set();
  const keptSids = new Set();
  let kept = 0,
    removed = 0,
    fenced = false;
  for (const b of blocks) {
    const marks = (b.raw.match(/^\s*(```|~~~)/gm) || []).length;
    const inside = fenced || marks > 0;
    if (marks % 2) fenced = !fenced;
    if (inside || !isProse(b.raw) || !sidsIn(b.raw).length) continue;
    const all = sentences(attachCites(b.raw));
    const cited = all.filter((s) => sidsIn(s).length);
    const good = cited.filter((s) => {
      const [sid, more] = sidsIn(s);
      return !more && cardOf(sid) && backed(plain(s), cardOf(sid));
    });
    if (good.length === cited.length) {
      kept += good.length;
      for (const s of good) {
        const sid = sidsIn(s)[0];
        keptSids.add(sid);
        for (const f of cardFacts(cardOf(sid)))
          if (covered(plain(s), f) >= KEEP_AT) told.add(sid + f);
      }
      continue;
    }
    const mine = sidsIn(b.raw);
    for (const s of mine) sids.add(s);
    jobs.push({
      block: b,
      old: all,
      text: plain(b.raw),
      size: mine.length,
      own: new Set(mine),
      facts: []
    });
  }
  if (!jobs.length) return { blocks, jobs, kept, removed };
  const lines = [];
  const cited = new Set(sids);
  for (const sid of found) sids.add(sid);
  for (const sid of sids) {
    const card = cardOf(sid);
    const facts = card ? story(card).filter((f) => !told.has(sid + f)) : [];
    if (!facts.length && cited.has(sid)) removed++;
    facts.forEach((line, rank) => lines.push({ sid, line, rank, card, w: words(line) }));
  }
  const df = new Map();
  for (const l of lines) for (const w of l.w) df.set(w, (df.get(w) || 0) + 1);
  const rare = (w) => Math.log(1 + lines.length / (df.get(w) || 1));
  const pairs = [];
  for (const j of jobs) {
    const w = words(j.text);
    for (const l of lines) {
      const hit = [...l.w].filter((x) => w.has(x)).reduce((n, x) => n + rare(x), 0);
      pairs.push({ j, l, score: hit / Math.sqrt(l.w.size || 1) - l.rank / 1e4 });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const usedSid = new Set();
  const usedLine = new Set();
  const take = (p) => {
    p.j.facts.push(p.l);
    usedSid.add(p.l.sid);
    usedLine.add(p.l.sid + p.l.line);
  };
  const size = (j) => Math.min(j.size, MAX_FACTS);
  const stays = (sid) => cited.has(sid) && !keptSids.has(sid) && (!must || must.has(sid));
  // First every paragraph gets the line that suits it best, with some preference for a session it cited
  // itself. Before this, a session that must stay could take the only place of a much better source.
  const pull = (p) => p.score * (p.j.own.has(p.l.sid) ? OWN_PULL : 1);
  for (const p of [...pairs].sort((a, b) => pull(b) - pull(a)))
    if (p.score > CLEAR_FIT && !p.j.facts.length && !usedLine.has(p.l.sid + p.l.line)) take(p);
  // the sessions that must stay, each in the paragraph it suits best (within its old size if it can)
  for (const room of [size, () => MAX_FACTS, () => Infinity])
    for (const p of pairs)
      if (stays(p.l.sid) && !usedSid.has(p.l.sid) && p.j.facts.length < room(p.j)) take(p);
  const arc = new Set(oneOf);
  if (arc.size && ![...usedSid, ...keptSids].some((x) => arc.has(x))) {
    const p = pairs.find((x) => arc.has(x.l.sid));
    if (p) take(p);
  }
  // then the best fit of all, a new session each time
  for (const p of pairs) if (!usedSid.has(p.l.sid) && p.j.facts.length < size(p.j)) take(p);
  // then a second line of a session, only where it clearly belongs
  for (const p of pairs)
    if (p.j.facts.length < size(p.j) && !usedLine.has(p.l.sid + p.l.line) && p.score > CLEAR_FIT)
      take(p);
  return { blocks, jobs, kept, removed };
}

const LEADS = [
  "The session record says it directly",
  "The record of that work is plain",
  "The card for that session reads",
  "What was written down that day"
];
export function quoteLine(line, n) {
  let t = line
    .replace(/["“”]/g, "'")
    .replace(/\((?:sid|concept|doc):[^)]*\)/gi, "")
    .replace(/([.!?])\s+(?=[A-Z(“"])/g, "; ")
    .replace(/[.!?;,\s]+$/, "")
    .trim();
  if (t.length > 220) t = `${t.slice(0, 220).replace(/\s+\S*$/, "")} …`;
  return `${LEADS[n % LEADS.length]}: "${t}"`;
}

export const groundingRequest = (job, title, before, fix = "") =>
  [
    `SECTION: ${title}`,
    `PARAGRAPH BEFORE (do not repeat it): ${before.slice(-300) || "(none, this one opens the section)"}`,
    `PARAGRAPH TO REWRITE:\n${job.text}`,
    `FACTS:\n${job.facts.map((f, i) => `[${i + 1}] ${f.line} (project: ${f.card?.project || "unknown"})`).join("\n")}`,
    fix
  ]
    .filter(Boolean)
    .join("\n\n");

/** The model's paragraph → checked sentences: { items: [{ text, fact?, why? }], missing, problems }. */
export function readAnswer(answer, job, { mustKeep } = {}) {
  const raw = String(answer || "")
    .replace(/^\s*(?:#+ .*|```\w*|(?:NEW |REWRITTEN )?PARAGRAPH:?)\s*$/gim, "")
    .replace(/^\s*(?:NEW |REWRITTEN )?PARAGRAPH:\s*/i, "")
    .replace(/\[(\d+)\](?:\s*,?\s*(?:and\s*)?\[\1\])+/g, "[$1]")
    .replace(/\s+/g, " ")
    .trim();
  const source = `${job.text} ${job.facts.map((f) => withProject(f.line, f.card)).join(" ")}`;
  const seen = new Set();
  const items = [];
  const problems = [];
  for (const s of raw ? sentences(attachCites(raw)) : []) {
    const marks = [...new Set([...s.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
    const text = s
      .replace(/\s*\[\d+\]/g, "")
      .replace(/\s+([.,;:!?])/g, "$1")
      .trim();
    if (!marks.length) {
      const why = /\((?:sid|concept|doc):/i.test(text)
        ? "has a citation"
        : unknown(text, source).length
          ? "a number or file name that is in neither the paragraph nor the facts"
          : null;
      items.push({ text, why });
      if (why) problems.push(`"${text.slice(0, 80)}": ${why}`);
      continue;
    }
    const fact = job.facts[marks[0] - 1];
    const why =
      marks.length > 1
        ? "tells two facts in one sentence"
        : !fact
          ? "marks a fact that does not exist"
          : seen.has(marks[0])
            ? "tells a fact twice"
            : rewriteProblem(text, fact.line, fact.card);
    items.push({ text, fact: marks.length === 1 ? marks[0] : null, why });
    if (!why) seen.add(marks[0]);
    else problems.push(`"${text.slice(0, 80)}": ${why}`);
  }
  const missing = job.facts.map((_, i) => i + 1).filter((n) => !seen.has(n));
  for (const n of missing)
    if (!items.some((x) => x.fact === n)) problems.push(`fact [${n}] is missing`);
  const body = items.map((x) => x.text).join(" ");
  if (mustKeep && mustKeep.test(job.text) && !mustKeep.test(body))
    problems.push("the vampire is gone: keep the paragraph's argument");
  if (wordCount(body) < 0.7 * wordCount(job.text)) problems.push("too short: keep the length");
  return { items, missing, problems };
}

export const factRequest = (job, missing) =>
  missing
    .map(
      (n) =>
        `[${n}] ${job.facts[n - 1].line} (project: ${job.facts[n - 1].card?.project || "unknown"})`
    )
    .join("\n");

/** "[3] sentence" or "3. sentence" lines → Map(3 → text), only those that pass the check. */
export function readFacts(answer, job, missing) {
  const out = new Map();
  for (const m of String(answer || "").matchAll(/^\s*\[?(\d+)[\].):]+\s+(.+?)\s*$/gm)) {
    const n = Number(m[1]);
    const f = missing.includes(n) ? job.facts[n - 1] : null;
    if (f && !out.has(n) && !rewriteProblem(m[2], f.line, f.card)) out.set(n, m[2]);
  }
  return out;
}

/**
 * Build the paragraph from what passed. A fact without a good sentence uses its plain one-sentence
 * version (`single`), and only without that a quote of the card.
 */
export function finishParagraph(job, read, { mustKeep, seq = 0, single = new Map() } = {}) {
  const stats = { rewritten: 0, quoted: 0 };
  const out = [];
  const done = new Set();
  const cite = (text, sid) => `${text.replace(/[.!?\s]+$/, "")} (sid: ${sid}).`;
  const quote = (n) => {
    done.add(n);
    if (single.has(n)) {
      stats.rewritten++;
      out.push(cite(single.get(n), job.facts[n - 1].sid));
      return;
    }
    stats.quoted++;
    out.push(cite(quoteLine(job.facts[n - 1].line, seq + n), job.facts[n - 1].sid));
  };
  // nothing usable came back: the old paragraph's own uncited sentences carry it
  const items = read.items.length
    ? read.items
    : job.old.filter((s) => !sidsIn(s).length).map((text) => ({ text, why: null }));
  for (const x of items) {
    if (!x.fact) {
      if (!x.why) out.push(x.text);
    } else if (!x.why) {
      done.add(x.fact);
      stats.rewritten++;
      out.push(cite(x.text, job.facts[x.fact - 1].sid));
    } else if (read.missing.includes(x.fact) && !done.has(x.fact)) quote(x.fact);
  }
  for (const n of read.missing) if (!done.has(n)) quote(n);
  if (mustKeep && mustKeep.test(job.text) && !mustKeep.test(out.join(" "))) {
    const s = job.old.map(plain).find((x) => mustKeep.test(x) && !specifics(x).length);
    if (s) out.unshift(/[.!?…]["”']?$/.test(s) ? s : `${s}.`);
  }
  // a concept or document citation goes back to the sentence that still says the same
  for (const s of job.old)
    for (const c of s.match(OTHER_CITE) || []) {
      const at = out.findIndex((x) => !sidsIn(x).length && covered(plain(s), x) >= 0.5);
      if (at >= 0 && !out[at].includes(c)) out[at] = out[at].replace(/([.!?]["”']?)?$/, ` ${c}$1`);
    }
  return { md: out.join(" "), stats };
}

/**
 * Ground one section. ask(request, attempt) → the model's text. Two asks per paragraph at most; the
 * better answer is used. Facts it still tells wrongly get one plain ask (attempt "facts"). Returns the
 * new text and counts only.
 */
export async function groundSection(md, { cardOf, ask, mustKeep, ...choice }) {
  const plan = planSection(md, cardOf, choice);
  const title = (/^\s*#+\s*(.+)$/m.exec(md) || [, "(untitled)"])[1].trim();
  const stats = { kept: plan.kept, rewritten: 0, quoted: 0, removed: plan.removed, retried: 0 };
  let seq = 0;
  for (const job of plan.jobs) {
    const at = plan.blocks.indexOf(job.block);
    const prev = at > 0 && isProse(plan.blocks[at - 1].raw) ? plain(plan.blocks[at - 1].raw) : "";
    let best = null;
    for (let attempt = 0; attempt < 2 && (!best || best.problems.length); attempt++) {
      const fix = best
        ? `YOUR LAST VERSION:\n${best.answer}\n\nFIX THESE PROBLEMS:\n- ${best.problems.join("\n- ")}`
        : "";
      if (best) stats.retried++;
      const answer = await ask(groundingRequest(job, title, prev, fix), attempt);
      const read = { answer, ...readAnswer(answer, job, { mustKeep }) };
      const better = (a, b) =>
        a.missing.length - b.missing.length || a.problems.length - b.problems.length;
      if (!best || (read.items.length && better(read, best) < 0)) best = read;
    }
    const single = best.missing.length
      ? readFacts(await ask(factRequest(job, best.missing), "facts"), job, best.missing)
      : new Map();
    const r = finishParagraph(job, best, { mustKeep, seq, single });
    seq += job.facts.length;
    stats.rewritten += r.stats.rewritten;
    stats.quoted += r.stats.quoted;
    job.block.raw = r.md;
  }
  return {
    md: plan.blocks
      .map((b) => b.raw)
      .filter(Boolean)
      .join("\n\n"),
    stats
  };
}
