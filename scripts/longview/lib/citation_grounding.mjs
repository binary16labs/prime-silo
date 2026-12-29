// T-070 (C6-B): every cited sentence says what the cited session's card says.
//
// The writer drafts from memory and attaches "(sid: …)" afterwards. The signed rubric checks that the
// id exists, not that the card backs the sentence: in the C2 blind check 5 of 60 did. The C6 book
// challenger (V3.4) takes the champion's finished sections and changes ONE thing: a cited sentence is
// kept when a line of the card backs it, otherwise it is rewritten from a line of that card, and a
// rewrite that adds something is refused. Citations stay on the same sessions, so coverage is equal.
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

/** The card as separate lines, best evidence first. */
export function cardFacts(card) {
  const out = [];
  for (const field of FACT_FIELDS) {
    const v = card?.[field];
    for (const x of Array.isArray(v) ? v : v ? [v] : []) {
      const text = (typeof x === "string" ? x : Object.values(x || {}).join(" — "))
        .replace(/\s+/g, " ")
        .trim();
      if (text.split(" ").length >= 5) out.push(text);
    }
  }
  return [...new Set(out)];
}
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

/** Is this sentence backed by the card? The best single line decides, not words spread over it. */
export function backed(claim, card, at = KEEP_AT) {
  const facts = cardFacts(card);
  const all = String(cardText(card)).toLowerCase();
  if (specifics(claim).some((w) => !all.includes(w))) return false;
  return facts.some((f) => covered(claim, f) >= at);
}

/** Why a rewrite is refused, or null when it says only what the line says. */
export function rewriteProblem(text, fact, card) {
  const t = String(text || "").trim();
  const n = t.split(/\s+/).filter(Boolean).length;
  if (n < 6) return "too short";
  if (n > 45) return "too long";
  if (sentences(t).length !== 1) return "more than one sentence";
  if (/\((?:sid|concept|doc):/i.test(t)) return "has a citation";
  const known = `${cardText(card)}`.toLowerCase();
  const extra = specifics(t).filter((w) => !known.includes(w));
  if (extra.length) return "a number or name that is not in the card";
  if (covered(t, `${fact} ${card?.project || ""}`) < REWRITE_AT) return "goes beyond the line";
  return null;
}

/** Citations that follow a full stop belong to the sentence before it. */
export const attachCites = (p) =>
  p.replace(/([.!?])((?:\s*\((?:sid|concept|doc):[^)]*\))+)(?=\s|$)/gi, (_, end, c) => {
    return ` ${c.trim()}${end}`;
  });

const isProse = (b) => !/^\s*(#|```|~~~|\||>|[-*+]\s|\d+\.\s)/.test(b);

/**
 * What must change in one section: { blocks, jobs }. A job is one cited session in one sentence that
 * its card does not back. `line` is the card line the new sentence must be written from.
 */
export function planSection(md, cardOf) {
  const blocks = String(md)
    .split(/\n\s*\n/)
    .map((raw) => ({ raw, items: null }));
  const jobs = [];
  const used = new Set();
  // A fact a kept sentence already states is not told again by a rewritten one.
  for (const text of sentences(attachCites(String(md)))) {
    const [sid, more] = sidsIn(text);
    const card = sid && !more ? cardOf(sid) : null;
    if (card && backed(plain(text), card))
      for (const f of cardFacts(card)) if (covered(plain(text), f) >= KEEP_AT) used.add(sid + f);
  }
  let kept = 0,
    fenced = false;
  for (const b of blocks) {
    const marks = (b.raw.match(/^\s*(```|~~~)/gm) || []).length;
    const inside = fenced || marks > 0;
    if (marks % 2) fenced = !fenced;
    if (inside || !isProse(b.raw) || !sidsIn(b.raw).length) continue;
    b.items = sentences(attachCites(b.raw)).map((text, i, all) => {
      const sids = sidsIn(text);
      if (!sids.length) return { text };
      const claim = plain(text);
      if (sids.length === 1 && cardOf(sids[0]) && backed(claim, cardOf(sids[0]))) {
        kept++;
        return { text };
      }
      const parts = sids.map((sid) => {
        const card = cardOf(sid);
        const facts = card ? cardFacts(card) : [];
        const best = facts
          .map((f, rank) => ({ f, score: covered(claim, f) - rank / 1000 }))
          .sort((x, y) => y.score - x.score);
        const pick = best.find((x) => !used.has(sid + x.f)) || best[0];
        if (!pick) return { sid, line: null };
        used.add(sid + pick.f);
        const job = {
          n: jobs.length + 1,
          sid,
          claim,
          before: plain(all[i - 1] || ""),
          line: pick.f,
          card
        };
        jobs.push(job);
        return { sid, line: pick.f, n: job.n };
      });
      return { text, claim, parts, other: text.match(OTHER_CITE) || [] };
    });
  }
  return { blocks, jobs, kept };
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

/**
 * Put the section back together. `answers` maps job number → accepted sentence; a job without one
 * quotes the card line. keepProse(claim) = true keeps the original sentence WITHOUT its citation in
 * front (used only for sentences that carry the book's theme, never for one with numbers or names).
 */
export function renderSection({ blocks }, answers, keepProse = () => false) {
  const stats = { rewritten: 0, quoted: 0, uncited: 0, removed: 0 };
  const md = blocks
    .map((b) => {
      if (!b.items) return b.raw;
      return b.items
        .map((it) => {
          if (!it.parts) return it.text;
          const out = [];
          if (keepProse(it.claim) && !specifics(it.claim).length) {
            stats.uncited++;
            out.push(/[.!?…]["”']?$/.test(it.claim) ? it.claim : `${it.claim}.`);
          }
          const live = it.parts.filter((p) => p.line);
          stats.removed += it.parts.length - live.length;
          live.forEach((p, i) => {
            const good = answers.get(p.n);
            stats[good ? "rewritten" : "quoted"]++;
            const text = (good || quoteLine(p.line, p.n)).replace(/[.!?\s]+$/, "");
            const other = i === live.length - 1 && it.other.length ? ` ${it.other.join(" ")}` : "";
            out.push(`${text}${other} (sid: ${p.sid}).`);
          });
          return out.join(" ");
        })
        .filter(Boolean)
        .join(" ");
    })
    .join("\n\n");
  return { md, stats };
}

export const groundingRequest = (jobs) =>
  jobs
    .map(
      (j) =>
        `${j.n}.\nFACT: ${j.line}\nPROJECT: ${j.card?.project || "unknown"}\nOLD SENTENCE: ${j.claim.slice(0, 400)}\nSENTENCE BEFORE: ${j.before.slice(-200) || "(none)"}`
    )
    .join("\n\n");

/** "3. text" lines → Map(3 → text). */
export function parseAnswers(text) {
  const out = new Map();
  for (const m of String(text || "").matchAll(/^\s*\**(\d+)[.):]\**\s+(.+?)\s*$/gm))
    if (!out.has(Number(m[1])))
      out.set(Number(m[1]), m[2].replace(/^(?:NEW )?SENTENCE:\s*/i, "").replace(/^"(.*)"$/, "$1"));
  return out;
}

/**
 * Ground one section. ask(request, attempt) → the model's text. Two asks at most; what is still
 * refused is quoted from the card. Returns the new text and counts only.
 */
export async function groundSection(md, { cardOf, ask, keepProse, batch = 8 }) {
  const plan = planSection(md, cardOf);
  const answers = new Map();
  const refused = {};
  let todo = plan.jobs;
  for (let attempt = 0; attempt < 2 && todo.length; attempt++) {
    for (let i = 0; i < todo.length; i += batch) {
      const part = todo.slice(i, i + batch);
      const got = parseAnswers(await ask(groundingRequest(part), attempt));
      for (const j of part) {
        const why = got.has(j.n) ? rewriteProblem(got.get(j.n), j.line, j.card) : "no answer";
        if (!why) answers.set(j.n, got.get(j.n));
        else if (attempt === 1) refused[why] = (refused[why] || 0) + 1;
      }
    }
    todo = todo.filter((j) => !answers.has(j.n));
  }
  const render = (keep) => {
    const r = renderSection(plan, answers, keep);
    return { md: r.md, stats: { kept: plan.kept, ...r.stats, refused } };
  };
  return { ...render(), withProse: () => render(keepProse) };
}
