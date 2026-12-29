// T-031 (C1 finding, 2026-11-23): a book citation must point at evidence the writer was SHOWN,
// and at a session that exists. Nothing checked that before: the model wrote "(sid: …)" itself,
// the section gate only COUNTED citations (≥4, with an example id "abc123" — six characters), and
// sections given thin evidence met the count by inventing ids. C1: the V2 book cited 11 ids that
// exist nowhere, the V3 book 79 (45 of 127 sections; nearest real id 4-5 of 8 hex chars away).
//
// Rules (pure; opus.mjs and the tests drive them):
//   known    = inventory ids (8-char prefix) minus quarantined, plus superseded duplicate copies
//   allowed  = the known ids that appear in what the section was given (+ its arc sids)
//   a cited id outside `allowed` is a gate error; one still present in the kept draft is
//   REMOVED (never shipped) and counted; assembly re-checks every section against `known`.

const SID_CITE = /\(sid:\s*([^)]*?)\s*\)/gi;
const sid8 = (s) =>
  String(s || "")
    .trim()
    .toLowerCase()
    .slice(0, 8);

/** known ids: inventory (minus quarantined) ∪ superseded copies, as 8-char prefixes. */
export function knownSids({ inventory = [], quarantined = [], superseded = [] } = {}) {
  const q = new Set([...quarantined].map(sid8));
  const out = new Set();
  for (const i of inventory) {
    const s = sid8(i?.id ?? i);
    if (/^[0-9a-f]{8}$/.test(s) && !q.has(s)) out.add(s);
  }
  for (const s of superseded) {
    const k = sid8(s);
    if (/^[0-9a-f]{8}$/.test(k) && !q.has(k)) out.add(k);
  }
  return out;
}

/**
 * T-086: a draft that hits its length limit stops mid-sentence, sometimes inside "(sid: 1a2b". In the
 * assembled book that open bracket runs on to the next ")" and reads as an unknown session. A last
 * prose paragraph without a sentence end is cut back to its last full sentence; with none, it goes.
 */
export function trimCutEnd(text) {
  const t = String(text || "").trimEnd();
  const at = t.lastIndexOf("\n\n") + 2;
  const head = at > 1 ? t.slice(0, at) : "";
  const last = at > 1 ? t.slice(at) : t;
  const open = /\((?:sid|concept|doc):[^)]*$/i.test(last);
  if (!open && (/^\s*(#|```|~~~|\||>|[-*+]\s|\d+\.\s)/.test(last) || last.includes("```")))
    return t;
  if (!open && /[.!?…:]["”’'*_)\]]*(?:\s*\([^)]*\)|\s*\[[^\]]*\])*["”’'*_.]*$/.test(last)) return t;
  if (!open && /\((?:sid|concept|doc):[^)]*\)\s*$/i.test(last)) return t;
  const ends = [...last.matchAll(/[.!?…]["”’'*_)\]]*(?=\s)/g)];
  const end = ends.pop();
  const kept = end ? last.slice(0, end.index + end[0].length) : "";
  return (head + kept).trimEnd();
}

/**
 * T-085: the model often cites a real session in the wrong form: "(1a2b3c4d)", "[1a2b3c4d]",
 * "[longview_card_1a2b3c4d.md]", "[sid: 1a2b3c4d]". The gate reads "(sid: X)" only, so the citation
 * counted as none, and an id outside the evidence was never checked. Every bracket that holds nothing
 * but KNOWN session ids becomes "(sid: X)", one per id. Any other bracket (a commit hash, a link, a
 * remark) is left exactly as it is. Returns the text + how many brackets were changed.
 */
const CITE_ITEM = String.raw`(?:sid:\s*|session:?\s+)?(?:longview_card_)?[0-9a-f]{8}(?:[0-9a-f-]{0,28})(?:\.md)?`;
const CITE_GROUP = new RegExp(
  String.raw`(\(|\[)\s*(${CITE_ITEM}(?:\s*(?:,|;|&|and)\s*${CITE_ITEM})*)\s*(\)|\])(?!\()`,
  "gi"
);
export function normaliseCitations(text, known) {
  let changed = 0;
  const out = String(text || "").replace(CITE_GROUP, (whole, open, body, close) => {
    if ((open === "(") !== (close === ")")) return whole;
    const ids = body
      .split(/\s*(?:,|;|&|\band\b)\s*/i)
      .map((x) => sid8(x.replace(/^(?:sid:|session:?)\s*/i, "").replace(/^longview_card_/i, "")));
    if (!ids.every((i) => known.has(i))) return whole;
    const right = [...new Set(ids)].map((i) => `(sid: ${i})`).join(" ");
    if (right !== whole) changed++;
    return right;
  });
  return { text: out, changed };
}

/** Every id cited as "(sid: X)" — normalised, malformed ones included (they must fail). */
export function citedSids(text) {
  return [...String(text || "").matchAll(SID_CITE)].map((m) => sid8(m[1]));
}

/** The known ids the writer was shown: any 8-hex token in `given` that is a known id. */
export function shownSids(given, known, extra = []) {
  const out = new Set();
  // aligned to the START of a hex run (a session id is a prefix: "longview_card_<id…>")
  for (const m of String(given || "").matchAll(/(?<![0-9a-f])[0-9a-f]{8}/gi)) {
    const s = m[0].toLowerCase();
    if (known.has(s)) out.add(s);
  }
  for (const e of extra) {
    const s = sid8(e);
    if (known.has(s)) out.add(s);
  }
  return out;
}

/** Split a text's citations into valid (in allowed) and invalid (everything else). */
export function checkCitations(text, allowed) {
  const cited = citedSids(text);
  const valid = cited.filter((s) => allowed.has(s));
  const invalid = [...new Set(cited.filter((s) => !allowed.has(s)))];
  return { cited: cited.length, valid: [...new Set(valid)], invalid };
}

/**
 * Remove every "(sid: X)" whose X is not allowed. Never rewrites prose: only the citation
 * token goes, and the whitespace it leaves before punctuation. Returns the text + what went.
 */
export function stripInvalidCitations(text, allowed) {
  const removed = [];
  const out = String(text || "")
    .replace(/[ \t]*\(sid:\s*([^)]*?)\s*\)/gi, (whole, id) => {
      const s = sid8(id);
      if (allowed.has(s)) return whole;
      removed.push(s);
      return "";
    })
    .replace(/[ \t]+([.,;:!?])/g, "$1");
  return { text: out, removed };
}

/** The block the section prompt gets: the only ids it may cite, written out in full. */
export function allowedBlock(allowed, max = 40) {
  const ids = [...allowed].slice(0, max);
  if (!ids.length)
    return "## Session ids you may cite\n(none in this evidence — cite (concept: X) or (doc: name) instead; never write a (sid: …) for this section)";
  return `## Session ids you may cite — ONLY these, exactly as written (8 characters)\n${ids.join(", ")}\nA (sid: …) that is not in this list will be rejected. If you need more citations, use (concept: X) or (doc: name).`;
}
