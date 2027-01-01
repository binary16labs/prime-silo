// T-101: the page of numbers in "How this book was made". Code writes it from the saved records of the
// cycles and from this edition's own list of sessions; the model never touches a number. It holds cycle
// numbers, days and counts only: no session ids, no names, no quotes, so private and public may show it.
import fs from "fs";
import path from "path";
import { spoken } from "./fact_book.mjs";

const readJ = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/** What is on record about each cycle, oldest first. */
export function cycleRecords(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((f) => /^C(\d+)\.json$/.exec(f)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b)
    .map((n) => {
      const closed = readJ(path.join(dir, `C${n}.closed.json`));
      const p = readJ(path.join(dir, `C${n}.promotion.json`));
      // the score of the book that was chosen, from the record of that decision, or nothing
      const book = String(p?.promoted?.edition?.book || "").replace(/^\d{4}-\d\d-\d\d-/, "");
      const scores = p?.evidence?.blind_check?.supported_of_60 || {};
      const key = Object.keys(scores).find((k) => k === book.replace(/-private/, ""));
      return {
        cycle: `C${n}`,
        closed: closed?.closed_at || null,
        decision: p?.decision === "promote" ? "chosen" : p ? "not chosen" : "no decision on record",
        held: key ? scores[key] : null
      };
    });
}

export function makingBlock({ records, inventory }) {
  if (!records.length || !inventory?.length) return "";
  const count = new Map();
  let newest = 0;
  for (const s of inventory) {
    count.set(s.agent, (count.get(s.agent) || 0) + 1);
    const t = Number(s.timestamp); // milliseconds
    if (["Claude", "Antigravity"].includes(s.agent) && t > newest) newest = t;
  }
  const by = (a) => count.get(a) || 0;
  const rows = records.map(
    (r) =>
      `| ${r.cycle} | ${r.closed ? spoken(r.closed) : "still open"} | ${r.decision} | ${r.held == null ? "not on record" : `${r.held} of 60`} |`
  );
  return [
    "*From the record. Code wrote this page, no model did.*",
    "",
    `This edition was made from ${inventory.length} sessions: ${by("Claude")} with Claude, ${by("Antigravity")} with Antigravity and ${inventory.length - by("Claude") - by("Antigravity")} from other sources.${newest ? ` The newest work session in it is from ${spoken(new Date(newest).toISOString())}.` : ""}`,
    "",
    "| Cycle | Closed | The owner's decision | Citations that held in the blind check |",
    "|---|---|---|---|",
    ...rows
  ].join("\n");
}
