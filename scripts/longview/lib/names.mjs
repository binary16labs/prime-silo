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

const ACTS = Object.entries({
  read: "read understand analy[sz] trac inspect locat search navigat interpret identif determin explor comprehen review research recogni[sz] pars extract discover examin",
  fault: "debug diagnos troubleshoot reproduc isolat repro",
  check:
    "verif valid test check confirm audit measur re-?deriv re-?run re-?measur re-?verif compar cross-?referenc cross-?check reconcil detect prov diff assess inspect monitor correlat",
  change:
    "refactor updat refin restor revert patch optimi[sz] migrat fix replac remov renam clean simplif consolidat rewrit modif edit extend harden adapt convert",
  make: "writ creat build implement add design develop integrat structur author generat append scaffold draft configur set setup establish plan specif defin orchestrat automat compos construct document packag deploy schedul"
}).map(([act, stems]) => [act, new RegExp(`^(?:${stems.split(" ").join("|")})`, "i")]);
const DOING =
  /(?:ing|tion|sis|ment|review|audit|check|search|discovery|recovery|diagnosis|proof)s?$/i;
const SIDE =
  /[(:;,\u2013\u2014]| - | (?:without|to|for|with|by|inside|within|in|into|on|onto|across|under|using|via|from|after|before|during|rather|instead|so|when|while|where|which|that|following|based|against|over|through|despite|as|at|until|because|if|of how) /i;

/**
 * What a line says was done, and its main phrase: "debugging the process tree (without stopping
 * Neo4j)" is debugging a process tree, and has nothing to do with Neo4j. The first word says what was
 * done; in a phrase such as "state machine testing" the last one does.
 */
export function doing(line) {
  const text = plainWords(line).replace(
    /^(?:\w+ly|systematic|careful|precise|deep|advanced) (?=\w+ing\b)/i,
    ""
  );
  const [head, next = ""] = text.split(SIDE).filter((x) => x.trim());
  const main = (/\s/.test((head || "").trim()) ? head : `${head || text} ${next}`).trim();
  const words = main.split(/\s+/);
  const of = (w) => (ACTS.find(([, re]) => re.test(w)) || [])[0];
  const first = /ing$|^(?:read|write|build|diagnose|verify|reproduce|create|update|debug)$/i.test(
    words[0]
  );
  const noun = main.match(/(\S+) of /i)?.[1];
  const last = noun && DOING.test(noun) ? noun : words.at(-1);
  return { main, act: (first && of(words[0])) || (DOING.test(last) && of(last)) || "none" };
}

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
    return {
      acts: ["make", "change", "none"],
      ...s,
      re: new RegExp(s.rule, "i"),
      no: s.not ? new RegExp(s.not, "i") : null
    };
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
  const all = items.flatMap(({ sid, lines }) => lines.map((l) => ({ sid, l })));
  const unnamed = all.filter((x) => !skillsOf(x.l, skills).length).length;
  // a line that holds a known subject is no new skill, even when it did not practise the known one
  let open = all
    .filter(({ l }) => !skillsOf(l, skills).length && !skills.some((s) => s.re.test(plainWords(l))))
    .map((x) => ({ ...x, p: phrases(x.l).filter((k) => !asked.has(k)) }));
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

/** The one skill that a line shows, as a list of none or one; [] when the line fits no rule. */
export function skillsOf(line, skills) {
  const { main, act } = doing(line);
  const pairs = skills.some((s) => s.keys.length) ? new Set(phrases(line)) : null;
  const hit =
    skills.find((s) => s.keys.some((k) => pairs.has(k))) ||
    skills.find((s) => s.acts.includes(act) && s.re.test(main) && !s.no?.test(main));
  return hit ? [hit.id] : [];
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

/**
 * A failure is answered when an outcome or decision of the same project, in the same session or up to
 * `days` later, names the same rare thing and says that it was fixed. Anything less stays open.
 */
export function answeredBy(facts, { rare = 8, days = 45 } = {}) {
  const byName = new Map();
  for (const f of facts)
    for (const a of anchorsOf(f.text)) (byName.get(a) || byName.set(a, []).get(a)).push(f);
  const out = [];
  for (const f of facts) {
    if (f.kind !== "failure" || !f.ts) continue;
    const fits = (x, a) =>
      ["outcome", "decision"].includes(x.kind) &&
      x.project === f.project &&
      x.ts &&
      (x.sid === f.sid || x.ts > f.ts) &&
      x.ts - f.ts <= days * DAY &&
      FIXES.test(x.text) &&
      !/^(?:creat|writ|re-?run)/i.test(x.text) &&
      saysChanged(x.text, a);
    const found = new Map();
    for (const a of anchorsOf(f.text))
      if (byName.get(a).length <= rare)
        for (const x of byName.get(a))
          if (fits(x, a)) (found.get(x) || found.set(x, []).get(x)).push(a);
    const best = [...found].sort(
      ([p, a], [q, b]) => b.length - a.length || p.ts - q.ts || p.n - q.n
    )[0];
    if (best)
      out.push({
        from: f.id,
        rel: "answered_by",
        to: best[0].id,
        strength: "recorded",
        proof: `both name ${best[1].sort().join(", ")}, and the second says it was fixed`,
        date: best[0].date
      });
  }
  return out;
}

const MAKES =
  /\b(?:add|append|author|creat|rewr|wr(?:ite|ote|itten|iting)|updat|fix|correct|chang|edit|modif|extend|replac|refactor|reformat|implement|remov|delet|patch|renam|introduc|import|insert|repoint|wir(?:e|ed)\b|mov(?:e|ed|ing)\b|buil[dt])\w*/gi;
const LEAVES =
  /\b(?:reads?|reading|reus\w*|us(?:e|es|ed|ing)|existing|confirm\w*|verif\w*|identif\w*|pass(?:es|ed)?|remains?|green|already|instead|without|rather|never|unchanged|untouched|not|no|ran|runs?|execut\w*|mutat\w*|treat|see|per|against|from|tests? for|calls?|propos\w*)\b/i;
const FIXES =
  /\b(?:fix\w*|correct(?:ed|s|ing)?|resolv\w*|repair\w*|replac\w*|import\w*|mov(?:e|ed|ing)|now)\b/i;
/**
 * Does the text say that this file was made or changed? A word of change must stand before the name in
 * the same clause, and between the two nothing that says it was only read, used or checked.
 */
export function saysChanged(text, name) {
  return String(text)
    .split(/[;]|\.\s|,? but |,? so that |\n/)
    .some((clause) => {
      const at = clause.indexOf(name);
      if (at < 0) return false;
      const before = clause.slice(0, at);
      const verb = [...before.matchAll(MAKES)].at(-1);
      if (!verb)
        return new RegExp(
          `^.{0,4}${name.replace(/\W/g, "\\$&")}\\W{1,3}(?:now|was |is now|updated|created|added|rewritten|fixed|content)`,
          "i"
        ).test(clause.slice(Math.max(0, at - 4)));
      const between = before.slice(verb.index + verb[0].length);
      const lead = before.slice(0, verb.index);
      return (
        between.length <= 70 &&
        !LEAVES.test(between) &&
        !/\b(?:us(?:e|es|ing)|reus\w*|existing|propos\w*|plans?)\b/i.test(lead) &&
        !/^ (?:link|tests?)\b/i.test(clause.slice(at + name.length)) &&
        !/\b(?:not|never|without|instead of|rather than|avoid\w*|before|to be|needs? to|must|should|will)\b[^,]{0,20}$/i.test(
          lead
        )
      );
    });
}

/** commits: Map(file name → sorted days on which a commit touched it). */
export function confirmedBy(facts, commits, project) {
  const out = [];
  for (const f of facts) {
    if (!["outcome", "decision"].includes(f.kind) || !f.ts || !project(f)) continue;
    for (const a of anchorsOf(f.text).filter((x) => saysChanged(f.text, x))) {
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
    // one broad skill in common is no shared subject: a concept or a tool is, or two skills
    if (both.some((k) => !k.startsWith("SK-")) || both.length > 1)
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
