// T-056/T-058 book helpers: genesis prologue + era records (moved OUT of eras.mjs on 2026-12-25).
// eras.mjs is part of the SIGNED judge closure (delivery/rubrics/longview-rubric-v1.judge.signature.json):
// any byte change there unsigns the judge (C3 scoring was refused: INVALID_JUDGE_TAMPER). New book
// code lives here; eras.mjs stays byte-identical to the signed version.
import fs from "fs";
import { BOOK_ERA_METHOD } from "./eras.mjs";

// ---------------------------------------------------------------------------------------------
// T-056 (2026-12-24, owner: "the SAD should be v8.1 I wanted with the AI vampire with all the
// genesis and lineage of the eras"): book challenger V3.2 = V3 + ONE change class, "genesis +
// era record". It reads the estate record the V8.1 SAD harvests (<ws>/longview/lineage/
// estate-record.json: git genesis, the repo line, commits/sessions/other chats/audit/lineage per
// era — counts and dates only), opens with a prologue part on what came before the first
// session, and puts each era's record under its part heading. The era prose itself is V3's: the
// challenger seeds from the champion's sections, so the comparison isolates this one change.
export const BOOK_GENESIS_METHOD = "ai_vampire_v3_2";
// T-058: V3.3 = V3.2 + era recaps + interludes (media.mjs owns that change).
// T-070: V3.4 = V3.3 + citation grounding, so it keeps the eras, the genesis and the media parts.
export const MEDIA_BOOK_METHODS = new Set([
  "ai_vampire_v3_3",
  "ai_vampire_v3_4",
  "ai_vampire_v3_5"
]);
export const GENESIS_BOOK_METHODS = new Set([BOOK_GENESIS_METHOD, ...MEDIA_BOOK_METHODS]);
export const ERA_BOOK_METHODS = new Set([BOOK_ERA_METHOD, ...GENESIS_BOOK_METHODS]);

/** The estate record written by the V8 SAD harvest, or null with a reason. */
export function loadEstateRecord(file, read = (p) => fs.readFileSync(p, "utf8")) {
  try {
    const r = JSON.parse(read(file));
    if (r?.schema !== "longview.estate-record/1")
      return { rec: null, why: `unexpected schema ${r?.schema}` };
    return { rec: r, why: null };
  } catch (e) {
    return {
      rec: null,
      why: `estate record unreadable (${e.code || e.message}) — run the V8.1 SAD first`
    };
  }
}

const n0 = (x) => Number(x || 0);
const cell = (s) =>
  String(s ?? "")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim();

/** Facts of the genesis, one per line (for the writer and the prologue header). */
export function genesisFacts(rec) {
  const g = rec?.genesis || {};
  const ge = g.genesis || {};
  const fc = ge.first_commit;
  const fs1 = ge.first_session;
  const oc = g.other_chats || {};
  const ec = oc.earliest_chat;
  const out = [];
  if (fc) out.push(`First commit in the estate's own code: ${fc.date} (repository ${fc.repo}).`);
  if (n0((g.commits_by_era || {})["BEFORE-ERA-1"]))
    out.push(`${g.commits_by_era["BEFORE-ERA-1"]} commits were made before Era 1 began.`);
  if (ec)
    out.push(
      `Earliest AI chat found anywhere: ${ec.date} ${ec.time_utc || ""}Z in ${ec.tool} on ${ec.machine}${ec.note ? ` (${ec.note})` : ""}.`
    );
  if (fs1)
    out.push(
      `First session in the memo-ray store: ${fs1.date} ${fs1.time_utc || ""}Z, ${fs1.agent || "agent"} on ${fs1.machine || "unknown machine"}.`
    );
  if (ge.genesis_event)
    out.push(
      `The genesis event is the first ${ge.genesis_event} (the earlier of first commit and first session).`
    );
  if (n0(oc.total))
    out.push(
      `${oc.total} AI chats live in tools memo-ray cannot read yet (${n0(oc.before)} before Era 1, ${n0(oc.between)} between eras) — counted, not read.`
    );
  const spine = g.spine || [];
  if (spine.length)
    out.push(
      `The line from genesis to now runs through ${spine.length} repositories, oldest first: ${spine.map((s) => s.key).join(" → ")}.`
    );
  return out;
}

/** Markdown: the repo line, genesis to now (names, dates, counts — no paths). */
export function lineageTable(rec) {
  const spine = rec?.genesis?.spine || [];
  if (!spine.length) return "";
  const rows = [
    "| Repository | First commit | Last commit | Commits | Grew from (shared files) |",
    "|---|---|---|---|---|"
  ];
  for (const s of spine)
    rows.push(
      `| ${cell(s.key)} | ${cell(s.first)} | ${cell(s.last)} | ${n0(s.commits)} | ${s.parent ? `${cell(s.parent)} (${n0(s.parent_shared_files)})` : "— (next by date)"} |`
    );
  return rows.join("\n");
}

/** Markdown block printed under the prologue heading. */
export function genesisBlock(rec) {
  const facts = genesisFacts(rec);
  if (!facts.length) return "";
  const ce = rec?.genesis?.commits_by_era || {};
  const order = ["BEFORE-ERA-1", ...(rec?.eras || []).map((e) => e.era_id)];
  const commits = order
    .filter((k) => k in ce)
    .map((k) => `${k} ${ce[k]}`)
    .join(" · ");
  return [
    "**Genesis record** — from git history and the chat-source manifest (counts and dates only)\n",
    ...facts.map((f) => `- ${f}`),
    commits ? `\n**Commits by era:** ${commits}\n` : "",
    lineageTable(rec)
  ]
    .filter(Boolean)
    .join("\n");
}

/** Markdown block printed under an era part heading: every evidence class, counted, gaps named. */
export function eraRecordBlock(eraId, rec) {
  const r = rec?.records?.[eraId];
  if (!r) return "";
  const tools = Object.entries(r.other_chats_by_tool || {})
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  return [
    `**Era record** — every evidence class, counted (gaps are named, never hidden)\n`,
    `| Sessions | Other AI chats | Cards | Commits | Audit executions | Ledger events | Lineage runs |`,
    `|---|---|---|---|---|---|---|`,
    `| ${n0(r.sessions)} | ${n0(r.other_chats)} | ${n0(r.cards)} | ${n0(r.code_commits)} | ${n0(r.audit_executions)} | ${n0(r.audit_ledger_events)} | ${n0(r.lineage_runs)} |`,
    tools ? `\nOther AI chats by tool: ${tools}.` : "",
    (r.gaps || []).length ? `\nGaps: ${(r.gaps || []).join("; ")}.` : ""
  ]
    .filter(Boolean)
    .join("\n");
}

/** Writer evidence for an era section in V3.2 (facts only; the citations still come from cards). */
export function eraRecordFacts(eraId, rec) {
  const r = rec?.records?.[eraId];
  if (!r) return "";
  return (
    `## Era record (${eraId}, counts only — weave in where it serves the story; do not cite these as sessions)\n` +
    `sessions ${n0(r.sessions)}, other AI chats ${n0(r.other_chats)}, cards ${n0(r.cards)}, commits ${n0(r.code_commits)}, ` +
    `audit executions ${n0(r.audit_executions)}, ledger events ${n0(r.audit_ledger_events)}, lineage runs ${n0(r.lineage_runs)}` +
    ((r.gaps || []).length ? `; gaps: ${r.gaps.join("; ")}` : "")
  );
}

export const PROLOGUE_TITLE = "Prologue: Origins and Lineage";

/** The prologue part: fixed chapter + sections (deterministic — never planned by the model). */
export function genesisPart(rec) {
  const facts = genesisFacts(rec);
  const first = rec?.genesis?.genesis?.first_commit?.date || "?";
  const e1 = (rec?.eras || [])[0];
  const until = e1 ? String(e1.date_span).split("..")[0] : "Era 1";
  const sec = (i, title, brief, query) => ({ id: `p0c0s${i}`, title, brief, query, genesis: true });
  return {
    n: 0,
    title: PROLOGUE_TITLE,
    theme: `${first}..${until} · what came before the first session, and the line that runs from it to now`,
    genesis: true,
    chapters: [
      {
        n: 0,
        title: "Before the First Session",
        forced: "genesis",
        brief:
          "Where the estate began: the code that came before any recorded AI session, the first conversations, and how one line of repositories runs from that genesis to the estate of today.",
        sections: [
          sec(
            1,
            "The Code That Came First",
            "The first commits and the repositories that predate Era 1 — what was being built, by hand, before an AI partner was in the room. Use the genesis record; cite the earliest sessions that look back on that work.",
            "first repository origins earliest code benny opencode genesis history"
          ),
          sec(
            2,
            "The First Conversations",
            "The earliest AI chats — the tools and the machine they ran on — and the first session the memory store holds. Name what was still outside memory (counted, not read).",
            "first session opencode open webui optimus earliest chat local model"
          ),
          sec(
            3,
            "One Line, Genesis to Now",
            "Walk the line of repositories from the first commit to the estate of today, era by era: which repository grew from which, and what the commit counts say about where the work went.",
            "lineage repository grew from prime-silo benny home_code estate history"
          )
        ]
      }
    ],
    facts
  };
}

/** Outline with the prologue in front (idempotent). Era parts are left exactly as they were. */
export function withGenesis(outline, rec) {
  const parts = (outline.parts || []).filter((p) => !p.genesis);
  return {
    ...outline,
    subtitle: `Genesis and ${parts.length} eras of building an estate with a stochastic partner`,
    method: BOOK_GENESIS_METHOD,
    arc: `Prologue → ${parts.map((p) => p.era || p.title).join(" → ")}`,
    parts: [genesisPart(rec), ...parts]
  };
}
