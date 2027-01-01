// T-091 (C7, owner 2027-01-01): "consider the fact node the spine then add layers of tissue, the
// becomes organs, that create organisms that for organisation and then networks".
//
// This file makes the three lowest layers from the session cards, by code, without a model:
//   fact    one line of a card, with a fixed id, its session, date, era, machine and project
//   spine   the facts in time order: era → day → session
//   tissue  5 to 8 facts that belong together, from at least two sessions
// A fact is what the card recorded. The local model wrote the card, so a fact can be traced to its
// session but is not proven true; `status` stays "recorded" until something else confirms it.
// Each workspace is built from its own cards only, so the public layers never see a private one.
import crypto from "crypto";
import { cardLines, words } from "./citation_grounding.mjs";
import { eraOf } from "./eras.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const KIND = {
  outcomes: "outcome",
  decisions: "decision",
  failures: "failure",
  intent: "intent",
  capabilities: "capability",
  applications: "application",
  open_threads: "open",
  proposed_next: "next"
};
/** What happened. The other kinds describe or plan, so they never start or fill a tissue group. */
export const STORY_KINDS = new Set(["outcome", "decision", "failure", "intent"]);

/** Same line in the same session = same id, on every run and every machine. */
export const factId = (sid, text) => `f_${sha(`${sid}\n${text}`).slice(0, 16)}`;

/**
 * cards: [{ sid, card }]; inventory: LONGVIEW's list. Returns facts in time order. Quarantined
 * sessions are left out. A fact that lacks a date or a project is kept and says why in `unplaced`.
 */
export function buildFacts({ cards, inventory, eras, quarantined = new Set(), audience }) {
  if (!["private", "public"].includes(audience)) throw new Error("audience: private or public");
  const inv = new Map((inventory || []).map((e) => [e.id, e]));
  const facts = [];
  for (const { sid, card } of cards) {
    if (quarantined.has(sid)) continue;
    const e = inv.get(sid) || {};
    const ts = Number(e.timestamp) || null;
    const named = String(card.project || e.project || "").trim();
    const project = /^unknown$/i.test(named) ? "" : named; // "unknown" is not a project
    const unplaced = [];
    if (!ts) unplaced.push("no date");
    if (!project) unplaced.push("no project");
    cardLines(card).forEach(({ text, field }, n) =>
      facts.push({
        id: factId(sid, text),
        sid,
        kind: KIND[field],
        n,
        text,
        ts,
        date: ts ? new Date(ts).toISOString().slice(0, 10) : null,
        era: eraOf(ts, eras),
        machine: String(e.host || "unknown").toLowerCase(),
        project: project || null,
        source: card.takeout ? "takeout" : "session",
        audience,
        status: "recorded",
        ...(unplaced.length ? { unplaced } : {})
      })
    );
  }
  return facts.sort(
    (a, b) =>
      (a.ts ?? Infinity) - (b.ts ?? Infinity) ||
      (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : a.n - b.n)
  );
}

/** Era → day → session → fact ids. Dated facts outside every era hang between the eras, in order. */
export function buildSpine(facts) {
  const eras = new Map();
  for (const f of facts) {
    if (!f.ts) continue;
    const era = f.era || "between";
    if (!eras.has(era)) eras.set(era, new Map());
    const days = eras.get(era);
    if (!days.has(f.date)) days.set(f.date, new Map());
    const day = days.get(f.date);
    if (!day.has(f.sid))
      day.set(f.sid, { sid: f.sid, machine: f.machine, project: f.project, facts: [] });
    day.get(f.sid).facts.push(f.id);
  }
  return [...eras].map(([era, days]) => ({
    era,
    days: [...days].map(([date, s]) => ({ date, sessions: [...s.values()] }))
  }));
}

/** Nothing floats: every fact is on the spine or on the not-placed list, once. Throws if not. */
export function checkLayers(facts, spine) {
  const on = spine.flatMap((e) => e.days.flatMap((d) => d.sessions.flatMap((s) => s.facts)));
  const ids = new Set(facts.map((f) => f.id));
  if (ids.size !== facts.length)
    throw new Error(`${facts.length - ids.size} fact ids are not unique`);
  if (new Set(on).size !== on.length) throw new Error("a fact is on the spine twice");
  const undated = facts.filter((f) => !f.ts).length;
  if (on.length + undated !== facts.length || on.some((id) => !ids.has(id)))
    throw new Error(
      `${facts.length} facts, but ${on.length} on the spine and ${undated} without a date`
    );
  return { on_spine: on.length, undated };
}

const unit = (v) => {
  const len = Math.sqrt([...v.values()].reduce((a, x) => a + x * x, 0)) || 1;
  return new Map([...v].map(([w, x]) => [w, x / len]));
};
const dot = (a, b) => {
  const [s, l] = a.size < b.size ? [a, b] : [b, a];
  let t = 0;
  for (const [w, x] of s) if (l.has(w)) t += x * l.get(w);
  return t;
};

export const TISSUE = Object.freeze({
  min: 5, // facts in a group
  max: 8,
  sessions: 2, // a thread joins at least this many different sessions
  perSession: 3, // and takes at most this many facts from one of them
  near: 0.2, // how close a fact must be to the whole group
  shared: 2, // and how many of the group's own words it must use, one of them telling
  plain: 3, // or this many when none of them is telling
  same: 0.6 // a line with this share of its words in another one says the same thing again
});

/** "Work on prime-silo: …" opens hundreds of intents and says nothing about what was done. */
const said = (f) => f.text.replace(/^work(ed|ing)? on [^:]{1,60}:\s*/i, "");

// Words of the work itself, whatever it is about: 2 of 10 threads in the T-091 check hung on them.
const WORKFLOW = words(
  "spawn process pending revision verify verification attempt initial session task agent test check run review update status step plan report"
);
/** A file name, an identifier, a ticket or a port; or a word the cards list as a concept. */
const telling = (w, named) => /[_./\d-]/.test(w) || (named.has(w) && !WORKFLOW.has(w));

/**
 * How much each word ties facts together, learned from ALL facts of the workspace (an era alone is
 * too small to know that "implement" is everywhere). Rare counts more; a file name, an identifier or
 * a word the cards list as a concept counts double; a word in over 2% of the facts counts nothing.
 */
export function wordWeights(facts, concepts = []) {
  const df = new Map();
  for (const f of facts) for (const w of words(said(f))) df.set(w, (df.get(w) || 0) + 1);
  const named = new Set(concepts.flatMap((c) => [...words(c)]));
  const out = new Map();
  for (const [w, n] of df) {
    if (n < 2 || n > facts.length * 0.02) continue;
    out.set(w, Math.log(facts.length / n) * (telling(w, named) ? 2 : 1));
  }
  return out;
}

/**
 * Groups of facts that belong together, in two kinds:
 *   thread   the same matter in two or more sessions ("the junction to node_modules" in June and
 *            again in October), found by shared telling words
 *   session  one piece of work from start to end, for sessions whose facts are in no thread
 * Greedy and deterministic. Facts that fit nowhere are returned too.
 */
export function buildTissue(facts, opts = {}) {
  const o = { ...TISSUE, ...opts };
  const weight = o.weights || wordWeights(facts);
  const named = new Set((o.concepts || []).flatMap((c) => [...words(c)]));
  const anchors = new Set([...weight.keys()].filter((w) => telling(w, named)));
  const pool = facts.filter((f) => STORY_KINDS.has(f.kind) && f.ts && f.project);
  const vec = pool.map((f) =>
    unit(new Map([...words(said(f))].filter((w) => weight.has(w)).map((w) => [w, weight.get(w)])))
  );
  const full = pool.map((f) => words(said(f)));
  const repeats = (i, j) => {
    const [a, b] = full[i].size < full[j].size ? [full[i], full[j]] : [full[j], full[i]];
    let both = 0;
    for (const w of a) if (b.has(w)) both++;
    return both > o.same * a.size;
  };
  const has = new Map();
  vec.forEach((v, i) => {
    for (const w of v.keys()) (has.get(w) || has.set(w, []).get(w)).push(i);
  });
  const near = vec.map((v, i) => {
    const score = new Map();
    for (const [w, x] of v)
      for (const j of has.get(w))
        if (j !== i) score.set(j, (score.get(j) || 0) + x * vec[j].get(w));
    return [...score].filter(([, s]) => s >= o.near).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  });
  const used = new Set();
  const groups = [];
  const add = (type, group) => {
    for (const i of group) used.add(i);
    const sum = new Map();
    for (const i of group) for (const [w, x] of vec[i]) sum.set(w, (sum.get(w) || 0) + x);
    const centre = unit(sum);
    const list = group.map((i) => pool[i]).sort((a, b) => a.ts - b.ts || a.n - b.n);
    groups.push({
      id: `t_${sha(
        list
          .map((f) => f.id)
          .sort()
          .join("\n")
      ).slice(0, 12)}`,
      type,
      facts: list.map((f) => f.id),
      sessions: [...new Set(list.map((f) => f.sid))],
      projects: [...new Set(list.map((f) => f.project))],
      machines: [...new Set(list.map((f) => f.machine))],
      from: list[0].date,
      to: list[list.length - 1].date,
      about: [...sum]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 6)
        .map(([w]) => w),
      hold: +(group.reduce((a, i) => a + dot(centre, vec[i]), 0) / group.length).toFixed(3)
    });
  };

  const pull = near.map((n) => n.slice(0, o.max).reduce((a, [, s]) => a + s, 0));
  for (const seed of pool.map((_, i) => i).sort((a, b) => pull[b] - pull[a] || a - b)) {
    if (used.has(seed)) continue;
    const group = [seed];
    const sum = new Map(vec[seed]);
    // the group's own words: those at least two of its facts use (the seed's, until there are two)
    const uses = new Map([...vec[seed].keys()].map((w) => [w, 1]));
    const options = new Set(near[seed].map(([j]) => j).filter((j) => !used.has(j)));
    while (group.length < o.max) {
      const centre = unit(sum);
      let best = null;
      for (const j of options) {
        if (group.includes(j)) continue;
        if (group.filter((g) => pool[g].sid === pool[j].sid).length >= o.perSession) continue;
        if (group.some((g) => repeats(g, j))) continue;
        const own = [...vec[j].keys()].filter(
          (w) => (uses.get(w) || 0) >= Math.min(2, group.length)
        );
        if (own.length < (own.some((w) => anchors.has(w)) ? o.shared : o.plain)) continue;
        const s = dot(centre, vec[j]) + (pool[j].project === pool[seed].project ? 0.05 : 0);
        if (!best || s > best.s || (s === best.s && j < best.j)) best = { j, s };
      }
      if (!best || best.s < o.near + 0.02 * group.length) break; // a fuller group asks for more
      group.push(best.j);
      for (const [w, x] of vec[best.j]) {
        sum.set(w, (sum.get(w) || 0) + x);
        uses.set(w, (uses.get(w) || 0) + 1);
      }
    }
    if (group.length >= o.min && new Set(group.map((i) => pool[i].sid)).size >= o.sessions)
      add("thread", group);
  }

  const bySession = new Map();
  pool.forEach((f, i) => {
    if (!used.has(i)) (bySession.get(f.sid) || bySession.set(f.sid, []).get(f.sid)).push(i);
  });
  for (const list of bySession.values()) {
    // what was wanted, what went wrong, what was decided, what came out: one of each first
    const order = ["intent", "failure", "decision", "outcome"];
    const queues = order.map((k) => list.filter((i) => pool[i].kind === k));
    const pick = [];
    while (pick.length < o.max && queues.some((q) => q.length))
      for (const q of queues) {
        const i = q.shift();
        if (i === undefined || pick.length >= o.max) continue;
        if (!pick.some((g) => repeats(g, i))) pick.push(i);
      }
    if (pick.length >= o.min) add("session", pick);
  }
  groups.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.id < b.id ? -1 : 1));
  return {
    groups,
    pool: pool.length,
    used: used.size,
    alone: pool.filter((_, i) => !used.has(i)).map((f) => f.id)
  };
}
