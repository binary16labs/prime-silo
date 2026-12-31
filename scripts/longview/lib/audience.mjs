// T-057 (2026-12-25) — LONGVIEW audiences: PRIVATE (longview_v5, everything) and PUBLIC (its own
// workspace, a hard boundary: own inventory, cards, graph, vectors, media record).
//
// Owner decisions 2026-12-25: public = Prime-Silo + Benny sessions and code, plus how it was built
// (tickets, gates, audit trail) with machine names removed, plus AI-learning concepts Benny marks
// public_eligible (never titles). Shareable, NOT published.
//
// The public set is a deterministic allow-list (never a model's judgement), and the public check is
// fail-closed: any address, path, email, private project or private session id in a public
// deliverable stops the public edition.
//
// T-068 (owner 2026-12-27, chat: "Machine names are fine, let's move to the challenger"): machine
// names may appear in public. ONE switch below decides it for every public rule list — the slice
// redaction, the check, the T-067 scrub (audience_scrub.mjs imports MACHINE_RULES) and the Python
// mirror in runtime/scripts/togaf_epic_v8_parts.py (tests/longview_audience_machine_test.mjs keeps
// that mirror in step). Flip it back to false and every list redacts and withholds machine names again.
export const PUBLIC_MACHINE_NAMES_ALLOWED = true;
// The machine-name rules, used only while machine names are NOT allowed in public.
export const MACHINE_NAME_RULES = [
  [/\bt480\b/gi, "the workstation"],
  [/\boptimus\b/gi, "the desktop"],
  [/\b(asus|vivobook)\b/gi, "the laptop"]
];
export const MACHINE_RULES = PUBLIC_MACHINE_NAMES_ALLOWED ? [] : MACHINE_NAME_RULES;

export const PUBLIC_PROJECTS = new Set([
  "prime-silo",
  "space-agent",
  "benny",
  "benny studio",
  "longview",
  "longview-self-learning",
  "longview-c1",
  "memo-ray",
  "memoray",
  "home_code"
]);
// binary16 = the workspace root: mixed. A binary16 card is public only when it is about the product
// or the method, and carries none of the private marks.
const PUBLIC_ANCHOR =
  /\b(prime-silo|prime silo|benny|longview|memo-ray|memoray|home_code|ticket|verifier|author ≠ verifier|gate|audit|ledger|lineage|sad|togaf)\b/i;
// Card filter (broad, fail-closed): a card with any of these stays private. Words with a common
// software meaning ("child process", "model family", "memory bank") are matched only in their
// personal sense.
export const PRIVATE_MARK =
  /\b(cv|curriculum vitae|resume|résumé|job application|job interview|cover letter|recruiter|salary|hsbc|apexleader|music|playlist|yt[-_ ]?md|yt_music|youtube watch|watch history|takeout|cookies?\.txt|password|my family|child profile|my (?:wife|husband|kids?|children|son|daughter)|medical|bank account|mortgage)\b/i;
// Deliverable check (narrow): what must never appear in a public SAD or book, even in passing.
export const PUBLIC_FORBIDDEN =
  /\b(cv|curriculum vitae|résumé|job application|cover letter|recruiter|salary|hsbc|apexleader|playlist|yt[-_ ]?md|yt_music|watch history|cookies?\.txt|child profile|bank account|mortgage)\b/i;

const text = (c) =>
  [
    c.project,
    c.intent,
    ...(c.concepts || []),
    ...(c.applications || []),
    ...(c.capabilities || []),
    ...(c.decisions || []),
    ...(c.outcomes || [])
  ]
    .map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
    .join(" ");

/** Is this card in the public set? Fail-closed: any private mark excludes it, whatever the project. */
export function isPublicCard(card) {
  if (!card) return false;
  const t = text(card);
  if (PRIVATE_MARK.test(t)) return false;
  // T-067: the deliverable-forbidden topics are checked over the WHOLE card (C4: 5 public cards carried
  // them in fields the mark above never reads — failures, open threads, skills).
  if (PUBLIC_FORBIDDEN.test(JSON.stringify(card))) return false;
  const p = String(card.project || "")
    .toLowerCase()
    .trim();
  if (PUBLIC_PROJECTS.has(p)) return true;
  return p === "binary16" && PUBLIC_ANCHOR.test(t);
}

/**
 * T-088: every way a local path is written. The card redaction, the output scrub and the final check all
 * use THIS list. Each had its own before: none knew "C:/x", and the check knew less than the scrub, so
 * paths with forward slashes stayed in the C4, C5 and C6 public editions and the check said "clean".
 * A path runs on through a placeholder ("C:/Users/[user]/x"), so an older scrub leaves no tail behind.
 */
const PATH_REST = "(?:\\[[a-z ]+\\]|[^\\s\"'`|)\\]<>*])+";
const PATH_STARTS = [
  "(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]", // C:\x  C:/x  file:///C:/x
  "(?<![A-Za-z0-9])[A-Za-z]%3A(?:%5C|%2F|[\\\\/])", // the same, URL-encoded
  "/(?:mnt/)?[cdf]/", // Git Bash and WSL
  "/Users/",
  "\\\\\\\\[A-Za-z0-9.-]+\\\\" // \\\\host\share
];
export const PATH_RULES = PATH_STARTS.map((s) => [new RegExp(s + PATH_REST, "gi"), "[path]"]);

// Machine names → roles (only while not allowed, see above); addresses, paths, emails and the user
// folder → placeholders. Paths first: nothing may split a path before it is matched.
const REDACTIONS = [
  ...PATH_RULES,
  ...MACHINE_RULES,
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[address]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/\bnsdha\b/gi, "[user]"],
  [/\btailscale\b/gi, "the private network"],
  [/\btailnet\b/gi, "the private network"]
];
export function redact(s) {
  let out = String(s);
  for (const [re, to] of REDACTIONS) out = out.replace(re, to);
  return out;
}
export function redactDeep(x) {
  if (typeof x === "string") return redact(x);
  if (Array.isArray(x)) return x.map(redactDeep);
  if (x && typeof x === "object")
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, redactDeep(v)]));
  return x;
}
export const hostRole = (h) =>
  PUBLIC_MACHINE_NAMES_ALLOWED
    ? String(h || "") || "machine"
    : { t480: "workstation", optimus: "desktop" }[String(h || "").toLowerCase()] || "machine";

/**
 * Pure: the public slice of a workspace. inventory/cards from the private workspace →
 * {sids:Set, inventory, cards:[{sid, card}], excluded: {private_mark, project, no_card}}.
 */
export function publicSlice(inventory, cards, quarantined = new Set()) {
  const bySid = new Map(cards.map((c) => [String(c.session_id || ""), c]));
  const sids = new Set();
  const excluded = { quarantined: 0, no_card: 0, not_public: 0, takeout: 0 };
  const inv = [];
  const out = [];
  for (const it of inventory || []) {
    if (quarantined.has(it.id)) {
      excluded.quarantined++;
      continue;
    }
    // T-059c: private Takeout cards never cross; the public tree is woven into the public workspace.
    if (it.agent === "takeout") {
      excluded.takeout++;
      continue;
    }
    const c = bySid.get(it.id);
    if (!c) {
      excluded.no_card++;
      continue;
    }
    if (!isPublicCard(c)) {
      excluded.not_public++;
      continue;
    }
    sids.add(it.id);
    inv.push({ ...redactDeep({ ...it, title: undefined }), host: hostRole(it.host), title: null });
    out.push({ sid: it.id, card: redactDeep(c) });
  }
  return { sids, inventory: inv, cards: out, excluded };
}

const PUBLIC_LEAKS = [
  ...MACHINE_RULES.map(([re]) => [new RegExp(re.source, "i"), "machine name"]),
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "address"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "email"],
  ...PATH_RULES.map(([re]) => [new RegExp(re.source, "i"), "local path"]),
  [/\bnsdha\b/i, "user folder"],
  [PUBLIC_FORBIDDEN, "private topic"]
];

/**
 * T-081: matches the short code of any private session wherever it stands. The first check looked only on
 * lines containing "sid", so "(handoff (1a2b3c4d)" and "card_1a2b3c4d.md" passed (C5 public, 12-29).
 * Null when there is nothing private to look for. Codes that are not 8 hex characters are ignored.
 */
export function privateSidPattern(privateSids = [], flags = "i") {
  const codes = [...new Set(privateSids.map((s) => String(s).slice(0, 8).toLowerCase()))].filter(
    (c) => /^[0-9a-f]{8}$/.test(c)
  );
  return codes.length
    ? new RegExp(`(?<![0-9a-f])(?:${codes.join("|")})[0-9a-f]*(?:-[0-9a-f]{4,12})*`, flags)
    : null;
}

/** Fail-closed public check over deliverable text: [{line, kind}] (kinds only; the hit itself is not echoed). */
export function scanPublic(textBody, privateSids = []) {
  const hits = [];
  const sidRe = privateSidPattern(privateSids);
  String(textBody)
    .split(/\r?\n/)
    .forEach((line, i) => {
      for (const [re, kind] of PUBLIC_LEAKS) if (re.test(line)) hits.push({ line: i + 1, kind });
      if (sidRe && sidRe.test(line)) hits.push({ line: i + 1, kind: "private session id" });
    });
  return hits;
}
