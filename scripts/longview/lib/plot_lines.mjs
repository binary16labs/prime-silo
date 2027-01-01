// T-100: the plot lines of the book. A group of facts belongs to the line its words speak of most; each
// line gets the chapters its groups can carry; the lines follow each other in time. No model.
// The last line of the newest era tells how the book itself was made (owner, 2027-01-01).
import { PLAN, selectTissueForBook } from "./fact_book.mjs";

const line = (id, title, rule, o = {}) => ({ id, title, rule: new RegExp(rule, "gi"), ...o });
export const LINES = [
  line(
    "memory",
    "Making it remember",
    "\\bmemor(?:y|ies)\\b(?! (?:guard|limit|leak|pressure|usage|footprint))|memo.?ray|compact(?:ion|ed)|context (?:loss|window)|session (?:record|card|history)|knowledge graph|\\brag\\b|retriev|hand.?off"
  ),
  line(
    "system",
    "From scripts to a system",
    "architect|contract|schema|manifest|refactor|modular|registry|pipeline|plugin|event bus|packag|\\brelease|install|rebrand|workflow"
  ),
  line(
    "machines",
    "Small machines, many hands",
    "\\be?gpu\\b|vram|\\bram\\b|\\bnpu\\b|lm studio|llama|quanti[sz]|out of memory|memory (?:guard|limit|leak|pressure|usage|footprint)|model (?:load|size|server)|latency|inference|multi.?(?:machine|node|agent)|satellite|\\bhub\\b|\\bsync|\\bssh\\b|tailscale|\\blan\\b|subagent|orchestrat|coordinat|antigravity|optimus|dual.?brain"
  ),
  line(
    "trust",
    "Who checks the checker",
    "verif|\\bgates?\\b|audit|judge|blind|mutation|fail.closed|silent(?:ly)?\\b|signature|evidence|false (?:green|positive|pass)|proof"
  ),
  line(
    "storage",
    "What is kept, and what stays private",
    "backup|quarantin|privac|\\bprivate\\b|dedup|duplicat|catalog|provenance|lineage|\\bleak|restore|onedrive|archive|redact|scrub|retention"
  ),
  line(
    "making",
    "How this book was made",
    "longview|ai vampire|\\bsad\\b|blind (?:check|packet)|\\b(?:champion|challenger)\\b|citation|rubric|scorecard|memory guard",
    { last: true, newest: true, atLeast: 4, fewest: 1 }
  )
];

/** How strongly a text speaks of each line: how many different words of it occur. */
const score = (text, l) => new Set((text.match(l.rule) || []).map((x) => x.toLowerCase())).size;

/** group id → line id. A line with too few groups gives them up to the next best; no words, no line. */
export function linesOf(groups, textOf, { newest = false, least = 4, lines = LINES } = {}) {
  let open = lines.filter((l) => !l.newest || newest);
  const scores = new Map(
    groups.map((g) => [g.id, new Map(open.map((l) => [l.id, score(textOf(g), l)]))])
  );
  for (;;) {
    const of = new Map();
    const size = new Map(open.map((l) => [l.id, 0]));
    for (const g of groups) {
      let top = null;
      for (const l of open) {
        // the book about the book needs more than a passing word
        const v = scores.get(g.id).get(l.id) - (l.last ? 1 : 0);
        if (v > 0 && (!top || v > top.v || (v === top.v && l.last))) top = { id: l.id, v };
      }
      if (top) {
        of.set(g.id, top.id);
        size.set(top.id, size.get(top.id) + 1);
      }
    }
    const weak = open
      .filter((l) => size.get(l.id) < (l.fewest ?? least))
      .sort((a, b) => size.get(a.id) - size.get(b.id))[0];
    if (!weak) return of;
    open = open.filter((l) => l !== weak);
  }
}

/** n sections over the lines: by what each can carry, none under its least, none over what it has. */
export function share(n, sizes, { least = 3, atLeast = {} } = {}) {
  const ids = Object.keys(sizes);
  const out = {};
  for (const id of ids) out[id] = Math.min(sizes[id], Math.max(least, atLeast[id] || 0));
  let left = n - ids.reduce((a, id) => a + out[id], 0);
  while (left < 0) {
    const big = ids
      .filter((id) => out[id] > 0)
      .sort((a, b) => out[b] - out[a] || sizes[a] - sizes[b])[0];
    out[big]--;
    left++;
  }
  while (left > 0) {
    // the line that is furthest below its part goes first
    const next = ids
      .filter((id) => out[id] < sizes[id])
      .sort((a, b) => out[a] / sizes[a] - out[b] / sizes[b])[0];
    if (!next) break;
    out[next]++;
    left--;
  }
  return out;
}

/** The chapters of one era: [{ line, title, groups }]. Too little for lines → null: it goes by date. */
export function chaptersByLine(
  groups,
  n,
  textOf,
  { newest = false, used = new Set(), musts = [], ...o } = {}
) {
  const of = linesOf(groups, textOf, { newest });
  const ids = [...new Set(of.values())];
  if (ids.length < 2 || n < 3 * ids.length) return null;
  const mine = (id) => groups.filter((g) => of.get(g.id) === id);
  const sizes = Object.fromEntries(ids.map((id) => [id, mine(id).length]));
  const atLeast = Object.fromEntries(LINES.filter((l) => l.atLeast).map((l) => [l.id, l.atLeast]));
  const per = share(n, sizes, { atLeast });
  const out = [];
  for (const l of LINES.filter((x) => per[x.id])) {
    const picked = selectTissueForBook(mine(l.id), per[l.id], { ...PLAN, ...o, used, musts });
    const days = picked
      .flat()
      .map((g) => g.from)
      .sort();
    picked.forEach((c, i) =>
      out.push({
        line: l.id,
        last: !!l.last,
        at: days[Math.floor(days.length / 2)],
        title: picked.length > 1 ? `${l.title} (${i + 1} of ${picked.length})` : l.title,
        groups: c
      })
    );
  }
  // one line after the other, the earliest first; the story of the book itself closes the era
  return out.sort((a, b) => a.last - b.last || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
