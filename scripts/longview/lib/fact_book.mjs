// T-095: book method V3.5. Code chooses the facts first, the model writes around them, code checks.
//
// Until V3.4 a section was written from search results and its citations were repaired afterwards, so
// facts were dropped into paragraphs that were about something else. Here a section IS a group of facts
// that belong together (T-093): the model sees numbered facts and never a session id, every sentence
// that tells a fact carries its number, and a sentence that says more than its fact is rewritten once
// or left out. Everything in this file is pure; the model is a function that is handed in.
import { covered, rewriteProblem, sentences, specifics, words } from "./citation_grounding.mjs";

export const BOOK_FACTS_METHOD = "ai_vampire_v3_5";
export const PLAN = Object.freeze({
  sections: 128, // written from facts; the prologue, recaps and interludes come on top
  thin: 30, // an era with fewer story facts than this has no groups: it goes by date
  small: 10, // most sections for an era whose groups are few
  perChapter: 4,
  sameMatter: 3, // two threads sharing this many of their six main words tell the same matter
  never: 100, // what the same matter costs: only when nothing else is left
  leadNew: 0.5, // what one session the book has not shown is worth, for the thread that leads
  nextNew: 1.2, // and for what joins it
  details: 8, // further lines of the same sessions, as background
  scene: 14 // the same for one session told as a scene: it has no other source
});
const STORY = new Set(["outcome", "decision", "failure", "intent"]);
/** "1 item(s), 2026-02-08 to 2026-02-08": a counter from a watch log. True, but nothing happened in it. */
export const tellable = (f) => !/^\d+ item\(s\)/.test(f.text);
const overlap = (a, b) => a.filter((x) => b.includes(x)).length;
const byDate = (a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.id < b.id ? -1 : 1);

/** How many sections an era gets: what its facts can carry. `eras`: { id: { facts, groups, sessions } }. */
export function sectionsPerEra(eras, o = PLAN) {
  const out = {};
  const big = [];
  for (const [id, { facts, groups, sessions }] of Object.entries(eras)) {
    if (!facts) out[id] = 0;
    else if (facts < o.thin)
      out[id] = Math.min(3, Math.floor(facts / 4)); // one or two facts: the recap tells them
    else if (groups <= 2 * o.small) out[id] = Math.min(o.small, groups);
    else big.push([id, groups, sessions]);
  }
  const left = o.sections - Object.values(out).reduce((a, n) => a + n, 0);
  const total = big.reduce((a, [, , n]) => a + n, 0);
  for (const [id, groups, n] of big) out[id] = Math.min(groups, Math.round((left * n) / total));
  return out;
}

/** An era with a handful of facts: every story fact once, in order of time, one to four to a section. */
export function smallGroups(facts, n) {
  const list = facts
    .filter((f) => STORY.has(f.kind))
    .sort((a, b) =>
      (a.date || "") < (b.date || "") ? -1 : (a.date || "") > (b.date || "") ? 1 : a.n - b.n
    );
  const size = Math.min(4, Math.ceil(list.length / Math.max(1, n)));
  const out = [];
  for (let i = 0; i < list.length && out.length < n; i += size) {
    const part = list.slice(i, i + size);
    out.push({
      id: `small-${out.length + 1}`,
      type: "small",
      facts: part.map((f) => f.id),
      sessions: [...new Set(part.map((f) => f.sid))],
      projects: [...new Set(part.map((f) => f.project).filter(Boolean))],
      from: part[0].date || "",
      to: part[part.length - 1].date || "",
      about: []
    });
  }
  return out;
}

/**
 * How much of a story a group is. Shared words alone favour lists of file names: what makes a story is
 * that something was wanted, something went wrong, something was decided and something came out, in one
 * project and within weeks, not months. `kinds` comes from the facts (factOutline adds it).
 */
export function storyValue(g) {
  const kinds = new Set(g.kinds || []);
  const days = (Date.parse(g.to) - Date.parse(g.from)) / 864e5 || 0;
  return (
    4 * (g.hold || 0) +
    0.6 * kinds.size +
    (kinds.has("failure") ? 0.8 : 0) +
    // a scene has one session to live on: with few facts it gets thin (238 words in the trial)
    (g.type === "session" ? Math.min(2, (g.rich || 0) / 10) : 0) -
    0.4 * Math.max(0, (g.projects || []).length - 1) -
    Math.min(1.5, days / 40) -
    0.4 * (g.about || []).filter((w) => /[._/]/.test(w)).length
  );
}

/**
 * Which groups an era's sections are written from: [[lead thread, story, thread, story], …].
 * The era is cut into equal stretches of time, one chapter each. Leads are chosen for holding together
 * and for sessions the book has not used; a second thread on the same matter waits until nothing else
 * is left. `musts` are tests a group must pass somewhere in the era (the two-brains story, for one).
 */
export function selectTissueForBook(groups, n, { musts = [], used = new Set(), ...opts } = {}) {
  const o = { ...PLAN, ...opts };
  const threads = groups.filter((g) => g.type === "thread").sort(byDate);
  const stories = groups.filter((g) => g.type !== "thread").sort(byDate);
  const taken = new Set();
  const leads = [];
  const fresh = (g) => g.sessions.filter((s) => !used.has(s)).length;
  const same = (g, list) => list.some((x) => overlap(g.about, x.about) >= o.sameMatter);
  const take = (g) => {
    taken.add(g.id);
    for (const s of g.sessions) used.add(s);
    return g;
  };
  const best = (list, score) => {
    let top = null;
    for (const g of list) {
      if (taken.has(g.id)) continue;
      const v = score(g);
      if (!top || v > top.v) top = { g, v };
    }
    return top && take(top.g);
  };
  const worth = (g) => storyValue(g) + o.leadNew * fresh(g) - (same(g, leads) ? o.never : 0);
  const count = Math.max(1, Math.ceil(n / o.perChapter));
  // too few threads to lead every chapter: all of them, and stories spread over the time between
  if (threads.length < count) {
    const pick = threads.slice(0, n).map(take);
    const room = Math.min(n - pick.length, stories.length);
    for (let i = 0; i < room; i++)
      pick.push(take(stories[Math.floor((i * stories.length) / room)]));
    pick.sort(byDate);
    const out = [];
    for (let i = 0; i < pick.length; i += o.perChapter) out.push(pick.slice(i, i + o.perChapter));
    return out;
  }
  const stretch = (i) =>
    threads.slice(
      Math.floor((i * threads.length) / count),
      Math.floor(((i + 1) * threads.length) / count)
    );
  const wanted = musts.filter((m) => !threads.concat(stories).every((g) => !m(g)));
  const chapters = [];
  for (let i = 0; i < count; i++) {
    const here = stretch(i);
    const must = wanted.findIndex((m) => here.some((g) => !taken.has(g.id) && m(g)));
    const list = must >= 0 ? here.filter(wanted[must]) : here;
    const lead = best(list, worth) || best(threads, worth);
    if (!lead) break;
    if (must >= 0) wanted.splice(must, 1);
    leads.push(lead);
    chapters.push([lead]);
  }
  const near = (lead) => (g) =>
    overlap(g.about, lead.about) +
    storyValue(g) +
    0.5 * (overlap(g.projects, lead.projects) > 0) +
    o.nextNew * Math.min(4, fresh(g)) -
    (g.to < lead.from || g.from > lead.to ? 3 : 0);
  let left = n - chapters.length;
  // scene, second thread, scene: one round over all chapters at a time, so none is starved
  for (const kind of ["story", "thread", "story"])
    for (const c of chapters) {
      if (left <= 0) break;
      const lead = c[0];
      const score =
        kind === "story" ? near(lead) : (g) => near(lead)(g) - (same(g, leads) ? o.never : 0);
      const g =
        best(kind === "story" ? stories : threads, score) ||
        best([...stories, ...threads], near(lead));
      if (!g) continue;
      if (g.type === "thread") leads.push(g);
      c.push(g);
      left--;
    }
  return chapters;
}

/** LONGVIEW_BOOK_TRIAL="ERA-4:28,ERA-2:3" → only these eras, with this many sections. Null = the whole book. */
export function readTrial(text) {
  const out = {};
  for (const x of String(text || "")
    .split(",")
    .filter((y) => y.trim())) {
    const m = /^\s*(ERA-\d+)\s*:\s*(\d+)\s*$/.exec(x);
    if (!m || !+m[2]) throw new Error(`LONGVIEW_BOOK_TRIAL: cannot read "${x.trim()}"`);
    out[m[1]] = +m[2];
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The plan of the book: the outline's own parts, with every chapter the model used to plan replaced by
 * groups of facts. Fixed chapters (prologue, recaps, interludes) stay. Same facts, same plan.
 * layers: { facts: [...], tissue: { "ERA-4": [groups] } }; musts: { "ERA-5": [(text, group) → bool] }.
 */
export function factOutline(
  outline,
  layers,
  { trial = null, musts = {}, isFixed = () => false, withIds, byLine = null, ...o } = {}
) {
  const factById = new Map(layers.facts.map((f) => [f.id, f]));
  const perSession = new Map();
  for (const f of layers.facts.filter((x) => STORY.has(x.kind)))
    perSession.set(f.sid, (perSession.get(f.sid) || 0) + 1);
  const of = (era) => layers.facts.filter((f) => f.era === era);
  const textOf = (g) => g.facts.map((id) => factById.get(id)?.text || "").join(" ");
  const eras = {};
  for (const p of outline.parts.filter((x) => x.era)) {
    const facts = of(p.era);
    eras[p.era] = {
      facts: facts.filter((f) => STORY.has(f.kind)).length,
      groups: (layers.tissue[p.era] || []).length,
      sessions: new Set(facts.map((f) => f.sid)).size
    };
  }
  const per = trial || sectionsPerEra(eras, { ...PLAN, ...o });
  const used = new Set();
  const newest = outline.parts.filter((x) => x.era).at(-1)?.era;
  let n = 1;
  const parts = [];
  for (const p of outline.parts) {
    if (!p.era) {
      if (!trial) parts.push(p);
      continue;
    }
    if (trial && !trial[p.era]) continue;
    const thin = eras[p.era].facts < (o.thin || PLAN.thin);
    const rich = (layers.tissue[p.era] || []).map((g) => ({
      ...g,
      kinds: g.facts.map((id) => factById.get(id)?.kind),
      rich: g.sessions.reduce((a, x) => a + (perSession.get(x) || 0), 0)
    }));
    const opts = { ...o, used, musts: (musts[p.era] || []).map((m) => (g) => m(textOf(g), g)) };
    // T-100: by plot line where the era holds enough for it, else by date as before
    const lined =
      !thin && byLine
        ? byLine(rich, per[p.era], textOf, { ...opts, newest: p.era === newest })
        : null;
    const groups = thin
      ? [smallGroups(of(p.era), per[p.era])].filter((c) => c.length)
      : lined
        ? lined.map((c) => c.groups)
        : selectTissueForBook(rich, per[p.era], opts);
    const fixed = trial ? [] : (p.chapters || []).filter(isFixed);
    const chapters = groups.map((c, at) => {
      const ch = {
        n: n++,
        ...(lined && { line: lined[at].line }),
        title: lined?.[at].title || c[0].about.slice(0, 3).join(", ") || p.title,
        brief: "",
        from_facts: true
      };
      ch.sections = withIds(
        c.map((g, i) => ({
          title: g.about.slice(0, 3).join(", ") || p.title,
          brief: "",
          kind: g.type,
          lead: i === 0,
          group: g.id,
          facts: g.facts,
          sessions: g.sessions
        })),
        p,
        ch
      );
      return ch;
    });
    parts.push({ ...p, forced_chapters: undefined, chapters: [...fixed, ...chapters] });
  }
  return { ...outline, parts, method: BOOK_FACTS_METHOD };
}

const MONTHS =
  "January February March April May June July August September October November December".split(
    " "
  );
export const spoken = (d) => {
  const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d || "");
  return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : "";
};

/**
 * The numbered lines a section is written from: the group's facts, then a few more lines of the same
 * sessions, those nearest to the group. { n, text, sid, head, main }
 */
export function sectionLines(
  group,
  {
    factById,
    factsOf,
    elsewhere = new Set(), // facts that are another section's own: told once in the book
    max = (group.kind || group.type) === "session" ? PLAN.scene : PLAN.details
  }
) {
  const main = group.facts.map((id) => factById.get(id)).filter(Boolean);
  const about = words(main.map((f) => f.text).join(" "));
  const seen = main.map((f) => words(f.text));
  const repeats = (w) =>
    seen.some((s) => [...w].filter((x) => s.has(x)).length > 0.6 * Math.min(w.size, s.size));
  const extra = [];
  for (const f of group.sessions
    .flatMap((sid) => factsOf.get(sid) || [])
    // only what happened: a plan ("next", "open") was told as done in the first trial section
    .filter(
      (f) =>
        STORY.has(f.kind) &&
        !elsewhere.has(f.id) &&
        !group.facts.includes(f.id) &&
        f.text.split(" ").length >= 5
    )
    .map((f) => ({ f, w: words(f.text) }))
    .map((x) => ({
      ...x,
      v: [...x.w].filter((y) => about.has(y)).length / Math.sqrt(x.w.size || 1)
    }))
    .sort((a, b) => b.v - a.v || a.f.n - b.f.n)) {
    if (extra.length >= max) break;
    if (!f.v || repeats(f.w)) continue;
    seen.push(f.w);
    extra.push(f.f);
  }
  return [...main, ...extra].map((f, i) => ({
    n: i + 1,
    sid: f.sid,
    id: f.id,
    main: i < main.length,
    text: f.text.replace(/\s+/g, " ").trim(),
    head: [spoken(f.date), f.machine, f.project, f.kind].filter(Boolean).join(" · ")
  }));
}

/** The request for one section. */
export function sectionRequest({ book, chapter, part, lines, kind, lead, before, worn = [] }) {
  // a date only where time moves on: with one on every line, every sentence began with a date
  let day = "";
  const show = (l) => {
    const [date, ...rest] = l.head.split(" · ");
    const head = date === day || !l.main ? rest : [date, ...rest];
    if (l.main) day = date;
    return `[${l.n}] ${head.join(" · ")}: ${l.text}`;
  };
  const main = lines.filter((l) => l.main);
  const rest = lines.filter((l) => !l.main);
  return [
    `## Book\n${book}`,
    `## Part\n${part}`,
    chapter && `## Chapter\n${chapter}`,
    `## Kind of section\n${
      kind === "thread"
        ? "One matter followed over several sessions. Show how it moved from the first fact to the last."
        : kind === "small"
          ? "A very early time of which little is recorded. Tell the little there is, and say that it is little."
          : "One working session told as a scene: what was wanted, what went wrong, what was decided, what came out."
    }`,
    `## Facts (tell most of these, and at least one from every session: ${new Set(main.map((l) => l.sid)).size} session(s))\n${main.map(show).join("\n")}`,
    rest.length &&
      `## More from the same sessions (use where it helps)\n${rest.map(show).join("\n")}`,
    before && `## The section before this one was called\n${before}`,
    worn.length &&
      `## Phrases this book has used too often (do not use them)\n${worn.map((w) => `- ${w}`).join("\n")}`,
    lead &&
      "## The first two lines\nThis section opens a chapter. Line one: `CHAPTER: ` and a name for the chapter. Line two: `### ` and another, more concrete title for this section."
  ]
    .filter(Boolean)
    .join("\n\n");
}

const MARK = /\s*\[(\d+(?:\s*,\s*\d+)*)\]/g;
const marksIn = (s) => [
  ...new Set([...s.matchAll(MARK)].flatMap((m) => m[1].split(",").map(Number)))
];
const bare = (s) =>
  s
    .replace(MARK, "")
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/g, "$1") // "June 12th" is the 12 June of the fact
    .replace(/\s+/g, " ")
    .trim();
/** A mark after the full stop belongs to the sentence before it. */
const pullMarks = (p) =>
  p.replace(
    /([.!?])((?:\s*\[\d+(?:\s*,\s*\d+)*\])+)(?=\s|$)/g,
    (_, end, m) => ` ${m.trim()}${end}`
  );
const withMarks = (text, marks) =>
  text.replace(
    /([.!?]["”)]?)?\s*$/,
    (_, end) => ` ${marks.map((n) => `[${n}]`).join("")}${end || "."}`
  );
const source = (ls) => ls.map((l) => `${l.head} ${l.text}`).join(" ");

const WE = /\b(?:[Ww]e|[Oo]urs?|us|[Mm]y)\b|\bI (?=[a-z])/;

/** What is wrong with one sentence, and the numbers it may keep. */
export function checkSentence(raw, lines, worn = []) {
  const text = bare(raw);
  const marks = marksIn(raw);
  const cited = marks.map((n) => lines.find((l) => l.n === n)).filter(Boolean);
  const low = text.toLowerCase();
  const old = worn.find((w) => low.includes(w));
  // some cards were written by an agent that says "we"; the book is told from outside
  if (WE.test(text.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, "")))
    return { text, marks: cited.map((l) => l.n), why: 'says "we" or "I"' };
  if (!marks.length) {
    // a fact told without its number: give it the number of the line it comes from
    const fits = lines
      .map((l) => ({ l, v: covered(text, source([l])) }))
      .sort((a, b) => b.v - a.v)[0];
    if (fits && fits.v >= 0.5 && !rewriteProblem(text, source([fits.l]), null))
      return { text, marks: [fits.l.n] };
    if (specifics(text).length)
      return { text, marks: [], why: "a number or file name, and no fact is named" };
    if (old) return { text, marks: [], why: `uses a worn phrase: "${old}"` };
    return { text, marks: [] };
  }
  if (!cited.length) return { text, marks: [], why: "names a fact that does not exist" };
  // a number that adds nothing to the sentence is a citation that will not hold
  const own = cited.filter((l) => cited.length === 1 || covered(text, source([l])) >= 0.15);
  const use = own.length ? own : cited;
  const why = rewriteProblem(text, source(use), null);
  return { text, marks: use.map((l) => l.n), ...(why ? { why } : {}) };
}

/** Split a draft in title, paragraphs and sentences, each sentence checked. */
export function readDraft(md, lines, { worn = [], fallback = "" } = {}) {
  const chapter =
    /^\s*\**CHAPTER:\**\s*(.+)$/im
      .exec(md)?.[1]
      .replace(/[*#"`]/g, "")
      .trim() || null;
  const body = md.replace(/^\s*\**CHAPTER:.*$/im, "").trim();
  const own = /^#{1,4}\s+(.+)$/m.exec(body)?.[1];
  const title = (own || fallback).replace(/[*"`]|\[\d+\]/g, "").trim();
  const paragraphs = body
    .replace(/^#{1,6}\s.*$/gm, "")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "").trim())
    .filter((p) => p && !/^(```|---|\|)/.test(p))
    .map((p) => sentences(pullMarks(p)).map((s) => checkSentence(s, lines, worn)));
  return { title, named: Boolean(own), chapter, paragraphs };
}

export const badSentences = (draft) => draft.paragraphs.flat().filter((s) => s.why);

/**
 * What to ask for again: one fact for each sentence that does not hold, unless the section already tells
 * that fact. A sentence without a fact is not asked for; it goes.
 */
export function toRepair(draft) {
  const all = draft.paragraphs.flat();
  const told = new Set(all.filter((s) => !s.why).flatMap((s) => s.marks));
  const out = [];
  for (const s of all.filter((x) => x.why)) {
    const n = s.marks.find((x) => !told.has(x));
    if (n === undefined) continue;
    told.add(n);
    out.push({ sentence: s, n });
  }
  return out;
}

/**
 * Only the fact is shown. Shown its own sentence, the model copies it back (14 of 14 in the first trial
 * section).
 */
export function repairRequest(list, lines) {
  if (!list.length) return "";
  const facts = list.map(({ n }, i) => `${i + 1}: ${lines.find((l) => l.n === n).text}`);
  return `${list.length} fact(s), so ${list.length} sentence(s):\n${facts.join("\n")}`;
}

/** Put the answers in place. A sentence that still does not hold is left out. */
export function applyRepair(draft, list, answer, lines, worn = []) {
  const said = new Map();
  for (const m of String(answer || "").matchAll(/^\s*(\d+)[.:)]\s*(.+)$/gm))
    if (!said.has(+m[1])) said.set(+m[1], bare(m[2]).replace(/^"(.*)"$/, "$1"));
  const done = new Map();
  list.forEach(({ sentence, n }, i) => {
    const t = said.get(i + 1);
    if (!t) return;
    const c = checkSentence(withMarks(t, [n]), lines, worn);
    if (!c.why) done.set(sentence, c);
  });
  const bad = badSentences(draft).length;
  const paragraphs = draft.paragraphs
    .map((p) => p.map((s) => (s.why ? done.get(s) : s)).filter(Boolean))
    .filter((p) => p.length);
  return { draft: { ...draft, paragraphs }, fixed: done.size, left_out: bad - done.size };
}

/** The finished section: fact numbers become session ids, in the one form the gate reads. */
export function renderSection(draft, lines) {
  const sidOf = (n) => lines.find((l) => l.n === n).sid.slice(0, 8);
  const body = draft.paragraphs.map((p) =>
    p
      .map((s) => {
        const sids = [...new Set(s.marks.map(sidOf))];
        if (!sids.length) return s.text;
        return s.text.replace(
          /([.!?]["”)]?)?\s*$/,
          (_, end) => ` ${sids.map((x) => `(sid: ${x})`).join(" ")}${end || "."}`
        );
      })
      .join(" ")
  );
  return `### ${draft.title}\n\n${body.join("\n\n")}\n`;
}

const grams = (text, n) => {
  const w =
    text
      .replace(/^#.*$/gm, " ")
      .replace(/\((?:sid|concept|doc):[^)]*\)/g, " ")
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9'’-]*|[.!?]/g) || [];
  const out = [];
  for (let i = 0; i + n <= w.length; i++) {
    const g = w.slice(i, i + n);
    if (!g.some((x) => /[.!?]/.test(x))) out.push(g.join(" "));
  }
  return { out, words: w.filter((x) => !/[.!?]/.test(x)).length };
};

/** Phrases of four words found in at least `min` sections, the most used first. */
export function wornPhrases(texts, { n = 4, min = 3, max = 14 } = {}) {
  const inSections = new Map();
  for (const t of texts)
    for (const g of new Set(grams(t, n).out)) inSections.set(g, (inSections.get(g) || 0) + 1);
  const out = [];
  for (const [g, c] of [...inSections]
    .filter(([, c]) => c >= min)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    if (out.length >= max) break;
    if (words(g).size < 1) continue; // "at the end of": ordinary language
    if (!out.some((x) => overlap(x.split(" "), g.split(" ")) >= n - 1)) out.push(g);
  }
  return out;
}

/** Repeated phrases per 10,000 words: five words in a row that stand in three or more sections. */
export function repeatRate(texts, { n = 5, min = 3 } = {}) {
  const count = new Map();
  let total = 0;
  const all = texts.map((t) => grams(t, n));
  for (const { out, words: w } of all) {
    total += w;
    for (const g of new Set(out)) count.set(g, (count.get(g) || 0) + 1);
  }
  let hits = 0;
  for (const { out } of all) for (const g of out) if (count.get(g) >= min) hits++;
  return { hits, words: total, per_10k: total ? +((hits / total) * 1e4).toFixed(1) : 0 };
}

const SHORT_WORDS = 560; // the gate refuses below 400; the aim is 650

/** Paragraphs the model wrote to be put in, each under a line "AFTER n:". Checked like all others. */
export function readInserts(answer, lines, worn = []) {
  const parts = String(answer || "").split(/^\W*AFTER\s+(\d+)\W*$/im);
  const out = [];
  for (let i = 1; i < parts.length; i += 2) {
    const { paragraphs } = readDraft(parts[i + 1], lines, { worn });
    for (const p of paragraphs) out.push({ after: +parts[i], p });
  }
  return out;
}

const numbered = (draft) =>
  draft.paragraphs.map((p, i) => `(${i + 1}) ${p.map((s) => s.text).join(" ")}`).join("\n\n");
const untold = (draft, lines) => {
  const told = new Set(draft.paragraphs.flat().flatMap((s) => s.marks));
  return lines.filter((l) => !told.has(l.n));
};

/** What the model gets to add to a section that is there but short, or that lacks the book's picture. */
export function addRequest(draft, lines, kind) {
  const facts = kind === "more" ? untold(draft, lines) : [];
  return [
    `## The section: ${draft.title}\n${numbered(draft)}`,
    facts.length && `## Facts not told yet\n${facts.map((l) => `[${l.n}] ${l.text}`).join("\n")}`
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Put the new paragraphs in, in their own order; one without a proven fact only fills, and stays out. */
export function insertParagraphs(draft, inserts) {
  const n = draft.paragraphs.length;
  const paragraphs = [];
  for (let i = 0; i <= n; i++) {
    if (i) paragraphs.push(draft.paragraphs[i - 1]);
    for (const x of inserts) if (Math.min(Math.max(x.after, 1), n) === i) paragraphs.push(x.p);
  }
  return { ...draft, paragraphs };
}

/**
 * Write one section: draft, one repair, and a second draft only when the gate fails.
 * ask(kind, user, attempt) → text. gate(md) → { errs, cites, words }.
 */
export async function writeFactSection({ lines, request, gate, ask, worn = [], fallback }) {
  let best = null;
  const stats = { drafts: 0, repairs: 0, added: 0, fixed: 0, left_out: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const fix = best
      ? `\n\n## Your previous draft\n${best.raw}\n\n## Write it again with these problems solved\n- ${best.gate.errs.join("\n- ")}`
      : "";
    const raw = String(await ask("draft", request + fix, attempt)).trim();
    stats.drafts++;
    let draft = readDraft(raw, lines, { worn, fallback });
    const list = toRepair(draft);
    let answer = "";
    if (list.length) {
      stats.repairs++;
      answer = await ask("repair", repairRequest(list, lines), attempt);
    }
    const r = applyRepair(draft, list, answer, lines, worn);
    draft = r.draft;
    let md = renderSection(draft, lines);
    let g = gate(md);
    // The checks take sentences out, so a good draft can end up short. Writing it all again gave the
    // same length (12 of 21 sections of the first trial); what helps is telling the facts it left out.
    if (g.words < SHORT_WORDS && draft.paragraphs.length && untold(draft, lines).length > 1) {
      const more = readInserts(
        await ask("more", addRequest(draft, lines, "more"), attempt),
        lines,
        worn
      );
      const told = new Set(draft.paragraphs.flat().flatMap((s) => s.marks));
      for (const x of more) {
        x.p = x.p.filter((s) => s.why || !s.marks.length || s.marks.some((m) => !told.has(m)));
        x.p.forEach((s) => s.why || s.marks.forEach((m) => told.add(m)));
      }
      const extra = { ...draft, paragraphs: more.map((x) => x.p) };
      // a fact the section tells already needs no second sentence
      const fix = toRepair(extra).filter((x) => !told.has(x.n));
      const said = fix.length ? await ask("repair", repairRequest(fix, lines), attempt) : "";
      const ok = more
        .map((x) => ({
          after: x.after,
          ...applyRepair({ ...extra, paragraphs: [x.p] }, fix, said, lines, worn)
        }))
        .filter((x) => x.draft.paragraphs[0]?.some((s) => s.marks.length))
        .map((x) => ({ after: x.after, p: x.draft.paragraphs[0] }));
      stats.added += ok.length;
      draft = insertParagraphs(draft, ok);
      md = renderSection(draft, lines);
      g = gate(md);
    }
    if (g.errs.some((e) => /vampire/i.test(e)) && draft.paragraphs.length) {
      const [x] = readInserts(
        await ask("theme", addRequest(draft, lines, "theme"), attempt),
        lines,
        worn
      );
      const p = x?.p.filter((s) => !s.why && !s.marks.length) || [];
      if (p.some((s) => /vampir/i.test(s.text))) {
        stats.added++;
        draft = insertParagraphs(draft, [{ after: x.after, p }]);
        md = renderSection(draft, lines);
        g = gate(md);
      }
    }
    if (!best || g.errs.length < best.gate.errs.length) best = { raw, md, gate: g, draft, r };
    if (!g.errs.length) break;
  }
  // the model leaves the title out now and then; the plan's own words ("lock, file, stale") are no title
  if (!best.draft.named) {
    const t = String(await ask("title", best.md.replace(/^###.*\n/, "").slice(0, 2500), 0))
      .split("\n")[0]
      .replace(/^(title|###?)[:\s]*/i, "")
      .replace(/[*"`#.]/g, "")
      .trim();
    if (t && t.split(/\s+/).length <= 12) {
      best.draft = { ...best.draft, title: t };
      best.md = renderSection(best.draft, lines);
    }
  }
  stats.fixed = best.r.fixed;
  stats.left_out = best.r.left_out;
  return {
    md: best.md,
    raw: best.raw,
    gate: best.gate,
    title: best.draft.title,
    chapter: best.draft.chapter,
    facts: [...new Set(best.draft.paragraphs.flat().flatMap((s) => s.marks))].map(
      (n) => lines.find((l) => l.n === n).id
    ),
    stats
  };
}
