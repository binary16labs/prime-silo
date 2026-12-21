// T-050 F1b — cards are conclusions a model drew from sessions (owner rule 2026-12-21).
//
// Re-do cards only for a new model, and then re-derive them from the SESSIONS into a
// new workspace, keeping the old cards as the baseline. Never top up one card set with
// a second model: the set would silently mix two models' conclusions, and a later model
// reading those cards would be reading inferred data, not the source.
import fs from "node:fs";
import path from "node:path";

/** Count existing cards by the model that made them (reads <id>.meta.json only). */
export function cardModelCounts(cardsDir, fsImpl = fs) {
  const counts = {};
  let names = [];
  try {
    names = fsImpl.readdirSync(cardsDir);
  } catch {
    return counts;
  }
  for (const f of names) {
    if (!f.endsWith(".meta.json")) continue;
    let model = "unknown";
    try {
      model = JSON.parse(fsImpl.readFileSync(path.join(cardsDir, f), "utf8")).model || "unknown";
    } catch {
      model = "unreadable";
    }
    counts[model] = (counts[model] || 0) + 1;
  }
  return counts;
}

/**
 * Decide whether mapping with `currentModel` may add cards to this set.
 * Returns { ok, other } — other = cards made by any other model.
 */
export function modelMixVerdict(counts, currentModel, allowMix = false) {
  const other = Object.entries(counts)
    .filter(([m]) => m !== currentModel)
    .reduce((n, [, c]) => n + c, 0);
  return { ok: allowMix || other === 0, other };
}

export function modelMixMessage(counts, currentModel, workspace) {
  const others = Object.entries(counts)
    .filter(([m]) => m !== currentModel)
    .map(([m, c]) => `${c} by ${m}`)
    .join(", ");
  return (
    `[map] STOP: this card set was made by another model (${others}); LONGVIEW_MODEL is ${currentModel}.\n` +
    `      A new model re-derives cards from the sessions into a NEW workspace, so the old cards stay as the baseline:\n` +
    `      set LONGVIEW_WORKSPACE to a new name (current: ${workspace}) and run map again.\n` +
    `      To top up this set with the new model on purpose, re-run with --allow-model-mix (recorded in the ledger).`
  );
}
