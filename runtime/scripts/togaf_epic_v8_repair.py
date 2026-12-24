"""TOGAF EPIC V8.1 — section gate repair (T-053, 2026-12-24).

The V8 challenger (C2) left 77 of 267 written sections below the citation gate and
28 planner queries rejected by Neo4j. Three root causes, measured from the build
state (togaf_epic_v8_state.json), each fixed at the class, not per section:

  1. INVALID CITATIONS (35 failures) — the shared prompt told EVERY section to
     "lead with [EV-SEC]", so sections that had no section query cited a label
     they were never given. Fix: write_leaf_v5(strict_labels=True) names the exact
     labels each section holds.
  2. INVALID CYPHER (28 queries) — the planner is an LLM; it wrote
     `AS "Relationship Type"` (Neo4j needs backticks), ORDER BY on a non-returned
     aggregate, and variables dropped by WITH. A failed query leaves the section
     with no evidence, so it comes out short or uncited. Fix: a deterministic
     alias normalisation, then ONE model repair pass that sees the exact Neo4j
     error. A query that still fails is reported as failed — never passed off.
  3. FAILED SECTIONS WERE REUSED — V8 seeds from the champion's state and
     --resume keeps every written section, so a below-gate section was carried
     forward for ever. Fix: --repair-below-gate rewrites ONLY sections whose
     recorded gate failed; every passing section is kept as written (derived-work
     rule: redo only what has a reason to change).

The word floor and the gate itself are unchanged — this repairs inputs, it does not
move a threshold.
"""
from __future__ import annotations

import hashlib
import json
import re

import scripts.togaf_epic as base
import scripts.togaf_epic_v3 as v3
import scripts.togaf_epic_v5 as v5

# `AS "Relationship Type"` -> AS `Relationship Type` (Neo4j: double quotes make a
# string literal, which is not a valid alias).
_DQ_ALIAS = re.compile(r'\bAS\s+"([^"`]+)"', re.I)
_FENCE = re.compile(r"```(?:cypher)?|```", re.I)

REPAIR_RULES = (
    "Neo4j 5 Cypher rules that the failing query broke one of:\n"
    "- Aliases containing spaces use backticks: AS `Relationship Type`, never double quotes.\n"
    "- After WITH, only the variables listed in that WITH exist; carry every variable you use later.\n"
    "- When RETURN or WITH aggregates (count, collect, ...), ORDER BY may only use returned aliases.\n"
    "- In a WITH/RETURN with DISTINCT or an aggregation, ORDER BY may only use projected names.\n"
    "- A list comprehension is [x IN list WHERE cond | expr].\n"
)


def normalize_cypher(q: str) -> str:
    """Deterministic, meaning-preserving fixes only."""
    return _DQ_ALIAS.sub(lambda m: f"AS `{m.group(1)}`", q)


def _run(q: str):
    try:
        return [dict(r) for r in (base._cypher(q) or [])], None
    except Exception as e:  # the driver error text carries the Neo4j code
        return [], str(e)


def make_query_runner(schema_text: str, llm=None):
    """Return query_runner(q) -> (rows, err, note) for write_leaf_v5.

    note is None (clean), "aliases normalised" or "repaired"; err is set only when
    the query could not be made to run.
    """
    llm = llm or v3.llm

    def runner(q):
        hard = v5.safe_cypher(q or "")
        if not hard:
            return [], "rejected (not a safe read-only MATCH...RETURN)", None
        fixed = normalize_cypher(hard)
        note = "aliases normalised" if fixed != hard else None
        rows, err = _run(fixed)
        if err is None:
            return rows, None, note
        if "SyntaxError" not in err and "Neo.ClientError.Statement" not in err:
            return [], f"failed: {err[:120]}", None
        prompt = (
            "This read-only Cypher query failed in Neo4j. Return ONLY the corrected query, "
            "one statement, no prose, no code fence. Keep its intent and its LIMIT.\n\n"
            f"{schema_text[:3000]}\n\n{REPAIR_RULES}\n"
            f"QUERY:\n{fixed}\n\nNEO4J ERROR:\n{err[:400]}\n"
        )
        try:
            cand = _FENCE.sub("", llm(prompt, max_tokens=500, temperature=0.0) or "").strip()
        except Exception as e:
            return [], f"failed (repair call: {str(e)[:60]}): {err[:100]}", None
        cand = v5.safe_cypher(normalize_cypher(cand))
        if not cand:
            return [], f"failed (repair unsafe): {err[:110]}", None
        rows2, err2 = _run(cand)
        if err2 is not None:
            return [], f"failed (unrepaired): {err2[:110]}", None
        base._emit(f"cypher repaired: {err[:70]}")
        return rows2, None, "repaired"

    return runner


def needs_repair(rec: dict | None) -> bool:
    """A stored section is rewritten only when its recorded gate failed."""
    if not rec or "txt" not in rec:
        return False
    g = rec.get("gate") or {}
    return not g.get("ok", True) and not g.get("skeleton") and not g.get("deferred")


def item_sha(leaf: dict) -> str | None:
    """Fingerprint of a V8 leaf's deterministic input (its evidence item). None for planned leaves."""
    if leaf.get("kind") != "v8" or "item" not in leaf:
        return None
    raw = json.dumps(leaf["item"], sort_keys=True, default=str, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def input_changed(rec: dict | None, leaf: dict) -> bool:
    """T-055: a stored V8 section is rewritten when its evidence item changed (new input -> new
    section; the owner's input+model rule). A record written before fingerprints existed counts as
    changed, because nothing proves it was written from today's input."""
    sha = item_sha(leaf)
    if sha is None or not rec or "txt" not in rec:
        return False
    return rec.get("item_sha") != sha
