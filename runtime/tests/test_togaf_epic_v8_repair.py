"""T-053: V8.1 section gate repair. Pure: no LLM, no Neo4j (both stubbed).

    python runtime/tests/test_togaf_epic_v8_repair.py      (from the repo root)
"""

import sys
from pathlib import Path

RUNTIME = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RUNTIME))
import scripts.togaf_epic as base  # noqa: E402
import scripts.togaf_epic_v3 as v3  # noqa: E402
import scripts.togaf_epic_v5 as v5  # noqa: E402
import scripts.togaf_epic_v8_repair as r  # noqa: E402

SYNTAX = "{neo4j_code: Neo.ClientError.Statement.SyntaxError} {message: Invalid input}"


def test_normalize_quoted_alias():
    q = 'MATCH (c:Concept) RETURN c.name AS "Relationship Type", count(*) AS n LIMIT 5'
    assert r.normalize_cypher(q) == 'MATCH (c:Concept) RETURN c.name AS `Relationship Type`, count(*) AS n LIMIT 5'
    assert r.normalize_cypher("MATCH (n) RETURN n.x AS ok") == "MATCH (n) RETURN n.x AS ok"


def _cypher_stub(good):
    def run(q, **_):
        if q in good:
            return [{"n": 1}]
        raise RuntimeError(SYNTAX)
    return run


def test_runner_clean_normalised_repaired_failed():
    calls = []
    fixed = "MATCH (n:Concept) RETURN n.name AS name LIMIT 40"
    base._cypher = _cypher_stub({fixed, "MATCH (n) RETURN n.x AS `A B` LIMIT 40"})

    def llm(prompt, **kw):
        calls.append(prompt)
        return "```cypher\n" + fixed + "\n```"
    run = r.make_query_runner("SCHEMA", llm=llm)
    # clean: no repair call
    assert run(fixed) == ([{"n": 1}], None, None) and not calls
    # deterministic alias fix: still no model call
    assert run('MATCH (n) RETURN n.x AS "A B"') == ([{"n": 1}], None, "aliases normalised") and not calls
    # broken -> one repair call that sees the Neo4j error, then runs
    rows, err, note = run("MATCH (n) WITH count(n) AS c RETURN total_concepts")
    assert rows and err is None and note == "repaired" and len(calls) == 1
    assert "SyntaxError" in calls[0] and "total_concepts" in calls[0]
    # repair that still fails is REPORTED, never passed off
    run2 = r.make_query_runner("SCHEMA", llm=lambda p, **k: "MATCH (n) RETURN still_bad LIMIT 3")
    rows, err, note = run2("MATCH (n) RETURN bad")
    assert rows == [] and err.startswith("failed (unrepaired)") and note is None
    # unsafe repair (a write) is refused by the same read-only guard
    run3 = r.make_query_runner("SCHEMA", llm=lambda p, **k: "MATCH (n) DETACH DELETE n RETURN 1")
    assert run3("MATCH (n) RETURN bad")[1].startswith("failed (repair unsafe)")


def test_needs_repair_only_failed_gates():
    assert r.needs_repair({"txt": "x", "gate": {"ok": False}})
    assert not r.needs_repair({"txt": "x", "gate": {"ok": True}})
    assert not r.needs_repair({"txt": "x", "gate": {"ok": False, "deferred": True}})
    assert not r.needs_repair({"txt": "x", "gate": {"ok": False, "skeleton": True}})
    assert not r.needs_repair({"gate": {"ok": False}})  # nothing stored


def _leaf_world(prompts):
    v3.evidence_bundle = lambda kind, ev, rob: ("[EV-ITEM] facts", ["EV-ITEM: item"])
    good = "x " * 300 + "[EV-ITEM]\nReferences: [EV-ITEM]"

    def llm(prompt, **kw):
        prompts.append(prompt)
        return good
    v3.llm = llm
    ch = {"id": "heritage", "title": "Heritage", "evidence": ["item"]}
    leaf = {"title": "ERA-1", "goal": "g"}
    return ch, leaf


def test_champion_prompt_unchanged_and_strict_labels():
    champ, chall = [], []
    ch, leaf = _leaf_world(champ)
    v5.write_leaf_v5(ch, leaf, {}, {}, 260)
    ch, leaf = _leaf_world(chall)
    v5.write_leaf_v5(ch, leaf, {}, {}, 260, strict_labels=True)
    # champion (default) still carries the original wording — byte-for-byte path
    assert "Lead with the SPECIFIC evidence in [EV-SEC]/[EV-ITEM] where present" in champ[0]
    assert "cite labels inline like [EV-SEC]" in champ[0]
    # challenger names ONLY the labels this section holds: no [EV-SEC] anywhere
    assert "The ONLY citation labels you may use are: [EV-ITEM]" in chall[0]
    assert "[EV-SEC]" not in chall[0]


def test_bad_citation_gate_still_fails():
    """The gate is not loosened: a section citing a label it was not given fails."""
    prompts = []
    ch, leaf = _leaf_world(prompts)
    v3.llm = lambda p, **k: "x " * 300 + "[EV-SEC]\nReferences: [EV-SEC]"
    _, gate, _ = v5.write_leaf_v5(ch, leaf, {}, {}, 260, strict_labels=True)
    assert gate["ok"] is False and gate["bad_cites"] == ["[EV-SEC]"]


def test_input_changed_rewrites_v8_leaf_only_when_its_evidence_moved():
    """T-055: new input -> new section; same input -> reuse; planned (non-v8) leaves are never affected."""
    leaf = {"kind": "v8", "item": {"era": "ERA-1", "record": {"sessions": 4}}}
    sha = r.item_sha(leaf)
    assert sha and sha == r.item_sha({"kind": "v8", "item": {"record": {"sessions": 4}, "era": "ERA-1"}})
    assert not r.input_changed({"txt": "t", "item_sha": sha}, leaf)
    assert r.input_changed({"txt": "t", "item_sha": sha}, {**leaf, "item": {"era": "ERA-1", "record": {"sessions": 5}}})
    assert r.input_changed({"txt": "t"}, leaf)  # written before fingerprints: not proven current
    assert not r.input_changed(None, leaf) and not r.input_changed({"gate": {}}, leaf)
    assert r.item_sha({"kind": "chapter", "item": {"x": 1}}) is None
    assert not r.input_changed({"txt": "t"}, {"kind": "chapter", "item": {"x": 1}})


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)


def test_t060_revise_tail_shows_the_failed_draft_and_asks_to_expand():
    from scripts.togaf_epic_v5 import revise_tail

    draft = "The eGPU served the map [EV-SEC]. " * 10
    t = revise_tail(draft, 70, 260)
    assert draft.strip() in t
    assert "floor is 260" in t and "ADD" in t
    assert "floor" not in revise_tail(draft, 300, 260)
    assert revise_tail("", 0, 260) == ""


def test_t060_session_uuid_folders_are_not_components(monkeypatch):
    rows = [
        {"area": "runtime", "m1": "brain", "m2": "71353fd0-8e70-4eb5-a0d0-b75c4f2db2b9", "t": "File", "n": 99},
        {"area": "runtime", "m1": "benny", "m2": "api", "t": "File", "n": 5},
    ]
    monkeypatch.setattr(v5.base, "_cypher", lambda *a, **k: rows)
    titles = [c["title"] for c in v5.inventory_components(10)]
    assert "runtime/benny/api" in titles
    assert not any("71353fd0" in t for t in titles)


def test_t061_unwrap_prose_drops_only_the_outer_markdown_wrapper():
    from scripts.togaf_epic_v5 import unwrap_prose

    body = "The hub runs on the T480 [EV-SEC].\n\n```python\nx = 1\n```\n\nReferences: [EV-SEC]"
    assert unwrap_prose("```markdown\n" + body + "\n```\n") == body
    assert unwrap_prose("\n```md\n" + body + "\n```") == body
    assert unwrap_prose(body) == body  # nothing to unwrap
    assert unwrap_prose("```python\nx = 1\n```") == "```python\nx = 1\n```"  # real code stays
