// T-097: one name for each skill, concept and tool, and the relations between them, each with its
// proof. Pure functions, no model. The cards word the same skill differently every time: of 2,535
// skill texts 41 occurred in two sessions, so nothing could be followed through the years.
//
// Strength of a relation, and what a text may make of it:
//   confirmed   something outside the cards shows it (a commit touched that file on that day)
//   recorded    a card says so
//   time        two things lie close in time; never a cause
export const STRENGTHS = ["confirmed", "recorded", "time"];
const DAY = 86400e3;
const one = (w) => (w.length > 3 && /[^sui]s$/.test(w) ? w.slice(0, -1) : w);

/** Rules for our systems and the outside tools: the first that fits names the thing. */
export const compileThings = (list) =>
  ["systems", "tools"].flatMap((kind) =>
    list[kind].map((t) => ({
      ...t,
      kind: kind === "systems" ? "System" : "Tool",
      re: new RegExp(t.rule, "i")
    }))
  );
export const thingOf = (text, things) => things.find((t) => t.re.test(String(text).trim()))?.id;

/** What a line says, without the code in it: `read_install_key` is no installing. */
export const plainWords = (s) =>
  String(s)
    .replace(/`[^`]*`/g, " ")
    .replace(/(?<![\w/])[\w.-]*[\\/][\w.\\/-]+\.\w+/g, " ")
    .replace(/\b\w*_\w+\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** A card often puts several skills in one text, with semicolons between them. */
export const skillLines = (card) =>
  (card.skills_observed || [])
    .flatMap((x) => String(x).split(/;\s+/))
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * The fixed list plus what the owner decided since (T-098): a phrase that joins a skill, or a skill of
 * its own. decisions: [{ key, answer: "no" | "join" | "new", to, name, in }].
 */
export function compileSkills(list, decisions = []) {
  const ids = new Set();
  const added = decisions
    .filter((d) => d.answer === "new")
    .map((d) => ({ id: d.to, name: d.name, in: d.in, rule: "(?!)", added: true, keys: [d.key] }));
  const all = [...list.skills.map((s) => ({ ...s, keys: [] })), ...added];
  for (const d of decisions.filter((x) => x.answer === "join")) {
    const s = all.find((x) => x.id === d.to);
    if (!s) throw new Error(`"${d.key}" joins ${d.to}, which is not in the list`);
    s.keys.push(d.key);
  }
  return all.map((s) => {
    if (ids.has(s.id)) throw new Error(`skill ${s.id} is in the list twice`);
    if (!list.groups[s.in]) throw new Error(`skill ${s.id}: no group ${s.in}`);
    ids.add(s.id);
    return { ...s, re: new RegExp(s.rule, "i"), no: s.not ? new RegExp(s.not, "i") : null };
  });
}

const FILLER = new Set(
  "a an and any are as at be been before after between both but by can each for from had has have how if in into is it its more most must no not of on only or other over own rather should so than that the their them then there these they this those through to under until up used using via was were what when where which while who why with within without new existing multiple different specific complex actual correct real given based across against own one two several system systems file files code task tasks data step steps reading writing identifying understanding using creating adding updating implementing ensuring applying handling making running checking finding following working".split(
    " "
  )
);
/** The pairs of neighbouring words in a line that say something, in one spelling. */
export const phrases = (line) => {
  const w = (
    plainWords(line)
      .toLowerCase()
      .match(/[a-z][a-z0-9-]{2,}/g) || []
  ).map((x) => (FILLER.has(x) ? null : one(x)));
  return [
    ...new Set(w.slice(1).flatMap((x, i) => (x && w[i] && x !== w[i] ? [`${w[i]} ${x}`] : [])))
  ];
};

/**
 * Skills that are not in the list yet: a phrase that lines without a name share in `min` sessions or
 * more. One phrase takes its lines out before the next is counted, so one skill is suggested once.
 * What the owner has answered is never asked again. items: [{ sid, lines: [text] }].
 */
export function suggestSkills(items, skills, decisions = [], { min = 5 } = {}) {
  const asked = new Set(decisions.map((d) => d.key));
  let open = items.flatMap(({ sid, lines }) =>
    lines
      .filter((l) => !skillsOf(l, skills).length)
      .map((l) => ({ sid, l, p: phrases(l).filter((k) => !asked.has(k)) }))
  );
  const unnamed = open.length;
  const out = [];
  for (;;) {
    const by = new Map();
    for (const x of open)
      for (const k of x.p) (by.get(k) || by.set(k, new Set()).get(k)).add(x.sid);
    const top = [...by].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))[0];
    if (!top || top[1].size < min) break;
    const mine = open.filter((x) => x.p.includes(top[0]));
    out.push({ key: top[0], sessions: top[1].size, examples: mine.slice(0, 3).map((x) => x.l) });
    open = open.filter((x) => !x.p.includes(top[0]));
  }
  return { unnamed, suggestions: out };
}

/** What the list itself shows: a skill nobody practised lately, or one so wide that it says little. */
export function reviewSkills(lines, { sessions, today, quiet = 90, wide = 1 / 3 }) {
  const used = lines.filter((s) => s.sessions);
  return {
    quiet: used
      .filter((s) => Date.parse(today) - Date.parse(s.last) > quiet * DAY)
      .map((s) => s.id),
    wide: used.filter((s) => s.sessions > sessions * wide).map((s) => s.id)
  };
}

/** The skills one line shows, two at most; the list runs from special to general. */
export function skillsOf(line, skills, max = 2) {
  const t = plainWords(line);
  const pairs = skills.some((s) => s.keys.length) ? new Set(phrases(line)) : null;
  return skills
    .filter((s) => (s.re.test(t) && !s.no?.test(t)) || s.keys.some((k) => pairs.has(k)))
    .slice(0, max)
    .map((s) => s.id);
}

/** The same term however it is written: case, hyphens, brackets and plural do not count. */
export const termKey = (s) =>
  String(s)
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9+#.]+/g, " ")
    .replace(/(^|\s)\.+|\.+(?=\s|$)/g, " ")
    .trim()
    .split(/\s+/)
    .map(one)
    .join(" ");

/**
 * Terms that at least `min` sessions share. Another wording joins a term only when it holds all of
 * its words in a row ("mutation testing harness" → "mutation testing") and the term has two words or
 * more: a single word is a term of its own, it never collects others.
 * items: [{ sid, terms: [text] }] → { terms: [{ id, name, other, sessions }], of: Map(key → id) }
 */
export function sharedTerms(items, { prefix, min = 3, join = {}, drop = [] }) {
  const into = new Map(Object.entries(join).map(([a, b]) => [termKey(a), termKey(b)]));
  const out = new Set(drop.map(termKey));
  const seen = new Map();
  for (const { sid, terms } of items)
    for (const t of terms) {
      const k = termKey(t);
      if (k.length < 3 || k.split(" ").length > 6) continue;
      if (!seen.has(k)) seen.set(k, { sids: new Set(), forms: new Map() });
      const e = seen.get(k);
      e.sids.add(sid);
      const f = String(t).trim();
      e.forms.set(f, (e.forms.get(f) || 0) + 1);
    }
  const targets = new Set(into.values());
  const keys = [...seen]
    .filter(([k, e]) => (e.sids.size >= min || targets.has(k)) && !out.has(k) && !into.has(k))
    .map(([k]) => k);
  const wide = keys.filter((k) => k.includes(" ")).sort((a, b) => b.length - a.length);
  const home = new Map(keys.map((k) => [k, k]));
  for (const [a, b] of into) if (seen.has(a) && home.has(b)) home.set(a, b);
  for (const k of seen.keys())
    if (!home.has(k) && !out.has(k)) {
      const t = wide.find((w) => ` ${k} `.includes(` ${w} `));
      if (t) home.set(k, t);
    }
  const terms = new Map(keys.map((k) => [k, { sids: new Set(), forms: new Map(), other: [] }]));
  for (const [k, t] of home) {
    const all = terms.get(t);
    const e = seen.get(k);
    e.sids.forEach((x) => all.sids.add(x));
    if (k === t) all.forms = e.forms;
    else all.other.push([...e.forms].sort(byCount)[0][0]);
  }
  const id = (k) => `${prefix}-${k.replace(/[^a-z0-9]+/g, "-")}`;
  return {
    terms: [...terms]
      .map(([k, e]) => ({
        id: id(k),
        name: [...e.forms].sort(byCount)[0][0].replace(/\s*\([^)]*\)/g, ""),
        other: e.other.sort(),
        sessions: e.sids.size
      }))
      .sort((a, b) => b.sessions - a.sessions || (a.id < b.id ? -1 : 1)),
    of: new Map([...home].map(([k, t]) => [k, id(t)]))
  };
}
const byCount = (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1);

/** Names in a fact that point at one thing: a file, a ticket, a long identifier. */
export function anchorsOf(text) {
  const t = String(text);
  return [
    ...new Set([
      ...(t.match(
        /\b[\w-]+\.(?:mjs|js|ts|tsx|jsx|py|css|html|json|jsonl|ya?ml|ps1|cmd|sh|md|sql|toml)\b/g
      ) || []),
      ...(t.match(/\b(?:T-\d{3}|EP-[A-Z]{1,2}\d*|[A-Z]{1,3}\d{1,2}-[A-Z]?\d{1,3})\b/g) || []),
      ...(t.match(/\b[a-z]+(?:_[a-z0-9]+){1,}\b|\b[a-z]+(?:[A-Z][a-z0-9]+){2,}\b/g) || [])
    ])
  ];
}

const SMALL = new Set(
  "after again against also because before being between could does down each every from have into just made make more most only other over same should some such than that their them then there these they this those through under until used using very were what when where which while with without would failed failure error fixed added implemented updated created".split(
    " "
  )
);
const wordsOf = (t) =>
  new Set(
    (
      plainWords(t)
        .toLowerCase()
        .match(/[a-z][a-z0-9-]{3,}/g) || []
    )
      .map(one)
      .filter((w) => !SMALL.has(w))
  );

/**
 * A failure and what answered it: the nearest outcome or decision in the same project, in the same
 * session or up to `days` later, that names the same rare thing. Rare = a file or ticket in at most
 * `rare` facts, or three words that are each in at most `rareWord` facts. A shared subject is not enough.
 */
export function answeredBy(facts, { rare = 8, rareWord = 12, days = 45 } = {}) {
  const index = (of) => {
    const m = new Map();
    for (const f of facts) for (const a of of(f.text)) (m.get(a) || m.set(a, []).get(a)).push(f);
    return m;
  };
  const byName = index(anchorsOf);
  const byWord = index(wordsOf);
  const out = [];
  for (const f of facts) {
    if (f.kind !== "failure" || !f.ts) continue;
    const fits = (x) =>
      ["outcome", "decision"].includes(x.kind) &&
      x.project === f.project &&
      x.ts &&
      (x.sid === f.sid || x.ts > f.ts) &&
      x.ts - f.ts <= days * DAY;
    const found = new Map();
    const note = (x, a, v) => {
      const e = found.get(x.id) || found.set(x.id, { x, names: [], words: [] }).get(x.id);
      e[v].push(a);
    };
    for (const a of anchorsOf(f.text))
      if (byName.get(a).length <= rare)
        byName
          .get(a)
          .filter(fits)
          .forEach((x) => note(x, a, "names"));
    for (const w of wordsOf(f.text))
      if (byWord.get(w).length <= rareWord)
        byWord
          .get(w)
          .filter(fits)
          .forEach((x) => note(x, w, "words"));
    const best = [...found.values()]
      .filter((e) => e.names.length || e.words.length > 2)
      .sort(
        (p, q) =>
          2 * q.names.length + q.words.length - (2 * p.names.length + p.words.length) ||
          p.x.ts - q.x.ts ||
          p.x.n - q.x.n
      )[0];
    if (best)
      out.push({
        from: f.id,
        rel: "answered_by",
        to: best.x.id,
        strength: "recorded",
        proof: `both name ${[...new Set([...best.names, ...best.words])].sort().join(", ")}`,
        date: best.x.date
      });
  }
  return out;
}

/** commits: Map(file name → sorted days on which a commit touched it). */
export function confirmedBy(facts, commits, project) {
  const out = [];
  for (const f of facts) {
    if (!["outcome", "decision"].includes(f.kind) || !f.ts || !project(f)) continue;
    for (const a of anchorsOf(f.text)) {
      const day = (commits.get(a) || []).find((d) => {
        const off = (Date.parse(d) - Date.parse(f.date)) / DAY;
        return off >= 0 && off <= 2;
      });
      if (!day) continue;
      out.push({
        from: f.id,
        rel: "change_committed",
        to: a,
        strength: "confirmed",
        proof: `a commit changed ${a} on ${day}; that it worked is not proven`,
        date: day
      });
      break;
    }
  }
  return out;
}

/** What is known about a skill over time: dates only, no "better" and no "because". */
export function skillLine(id, sessions, { quiet = 45 } = {}) {
  const days = [...new Set(sessions.map((s) => s.date))].sort();
  const back = days.filter((d, i) => i && Date.parse(d) - Date.parse(days[i - 1]) > quiet * DAY);
  const months = {};
  for (const s of sessions) months[s.date.slice(0, 7)] = (months[s.date.slice(0, 7)] || 0) + 1;
  return { id, first: days[0], last: days.at(-1), sessions: sessions.length, months, back };
}

/**
 * All relations of the chosen eras.
 * cards: [{ sid, card, date, era }]; moments: "watched, then built" records, with their concepts.
 */
export function buildRelations({
  cards,
  facts,
  skills,
  concepts,
  things,
  moments = [],
  commits,
  ours
}) {
  const out = [];
  const add = (from, rel, to, strength, proof, date) =>
    out.push({ from, rel, to, strength, proof, date });
  const has = new Map();
  for (const { sid, card, date } of cards) {
    const s = new Map();
    for (const l of skillLines(card)) for (const k of skillsOf(l, skills)) s.has(k) || s.set(k, l);
    for (const [k, l] of s) add(sid, "practised", k, "recorded", `card: ${l}`, date);
    const c = new Map();
    for (const t of card.concepts || []) {
      const k = concepts.of.get(termKey(t));
      if (k && !c.has(k)) c.set(k, t);
    }
    for (const [k, t] of c) add(sid, "used_concept", k, "recorded", `card: ${t}`, date);
    has.set(sid, c);
    const a = new Map();
    for (const t of card.applications || []) {
      const k = thingOf(t, things);
      if (k && !a.has(k)) a.set(k, t);
    }
    for (const [k, t] of a)
      add(sid, k.startsWith("SY-") ? "worked_on" : "used_tool", k, "recorded", `card: ${t}`, date);
  }
  // A video's ideas are worded like no card, so they go through the same rules. What both share must
  // say something: a skill that more than one session in eight practises ("debugging") does not.
  const often = new Map();
  for (const x of out) often.set(x.to, (often.get(x.to) || 0) + 1);
  const broad = (k) => (often.get(k) || 0) > cards.length / 8;
  const names = new Map();
  for (const x of out) (names.get(x.from) || names.set(x.from, new Set()).get(x.from)).add(x.to);
  for (const m of moments) {
    const mine = names.get(m.sid);
    if (!mine) continue;
    const ideas = m.concepts.flatMap((t) => [
      concepts.of.get(termKey(t)),
      thingOf(t, things),
      ...skillsOf(t, skills)
    ]);
    const both = [...new Set(ideas)].filter((k) => k && mine.has(k) && !broad(k)).sort();
    if (both.length)
      add(
        `V-${m.video_id}`,
        "watched_before",
        m.sid,
        "time",
        `both hold ${both.join(", ")}; ${Math.round(m.lag_h / 24)} day(s) apart; not a cause`,
        String(m.watched_at).slice(0, 10)
      );
  }
  return [...out, ...answeredBy(facts), ...confirmedBy(facts, commits, ours)];
}
