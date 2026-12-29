"""T-082: public_index.py against a small in-memory graph. No Neo4j, no Chroma, no model."""
from __future__ import annotations

import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "longview" / "public_index.py"
PUB, GONE, WS, DST = "aaaaaaaa", "bbbbbbbb", "pub", "pub_withdrawn"


def card(sid: str) -> str:
    return f"longview_card_{sid}.md"


class Result(list):
    def data(self):
        return list(self)

    def single(self):
        return self[0]


class Graph:
    """Sources and links, and the few queries public_index.py sends."""

    def __init__(self):
        self.sources = {card(PUB): WS, card(GONE): WS}
        self.links = {
            "public": (WS, WS, card(PUB)),
            "asserted-by-gone": (WS, WS, card(GONE)),
            "to-gone": (WS, "node", None),  # its far end moves with the card
        }
        self.writes, self.fail_move, self.fail_delete, self.on_delete = [], False, False, None

    def ends(self, link):
        a, b, src = self.links[link]
        return a, (self.sources[card(GONE)] if b == "node" else b), src

    def run(self, q, **p):
        if "DELETE r" in q:
            if self.on_delete:
                self.on_delete()
            if self.fail_delete:
                raise RuntimeError("stopped before the cut")
            for i in p["ids"]:
                del self.links[i]
            self.writes.append("cut")
            return Result([{"n": len(p["ids"])}])
        if "DISTINCT r.source_file" in q:
            return Result([{"n": s} for a, b, s in map(self.ends, self.links) if a == b == p["ws"] and s])
        if "MATCH (s:Source" in q:
            return Result([{"n": n} for n, w in self.sources.items() if w == p["ws"]])
        if "(a)-[r]->(b)" in q:
            hit = [i for i in self.links for a, b, s in [self.ends(i)]
                   if {a, b} == {p["ws"], p["dst"]} or (a == b == p["ws"] and s in p["names"])]
            return Result([{"id": i, "type": "RELATES_TO"} for i in hit])
        raise AssertionError(f"unexpected query: {q}")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


@pytest.fixture
def env(monkeypatch, tmp_path):
    g = Graph()
    mg = types.ModuleType("memory_graph")
    mg.read_session = mg.write_session = lambda: g
    mg.get_workspace_path = lambda ws, sub: tmp_path / "no-vectors"
    mg.classify_graph = lambda ws, dst, names: {
        "matched_sources": [n for n in names if g.sources.get(n) == ws], "exclusive_concepts": []}

    def move(ws, dst, plan, errors):
        if g.fail_move:
            errors.append("neo4j write failed")
            return {}
        for n in plan["matched_sources"]:
            g.sources[n] = dst
            g.writes.append("move")
        return {"sources_moved": len(plan["matched_sources"])}

    mg.move_graph_nodes = move
    monkeypatch.setitem(sys.modules, "memory_graph", mg)
    spec = importlib.util.spec_from_file_location("public_index_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    ids, journal = tmp_path / "ids.json", tmp_path / "j" / "cut.json"

    def run(*extra, public=(PUB,)):
        ids.write_text(json.dumps(list(public)), encoding="utf-8")
        monkeypatch.setattr(sys, "argv", ["x", "--workspace", WS, "--target", DST, "--public-ids", str(ids),
                                          "--journal", str(journal), *extra])
        return mod.main()

    return types.SimpleNamespace(g=g, mg=mg, mod=mod, run=run, journal=journal, tmp=tmp_path)


def last(capsys):
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


def test_only_cards_outside_the_public_list_are_stale(env):
    assert env.mod.stale_names([card(PUB), card(GONE), "notes.md", None], [PUB]) == [card(GONE)]


@pytest.mark.parametrize("none", [[], [""], [None], ["not-an-id"]])
def test_a_list_without_ids_is_refused(env, none):
    with pytest.raises(ValueError):
        env.mod.stale_names([card(PUB)], none)
    assert env.run(public=none) == 1
    assert env.g.writes == []


def test_a_run_moves_the_card_and_cuts_only_its_links(env, capsys):
    assert env.run() == 0
    out = last(capsys)
    assert (out["sources_moved"], out["links_cut"]) == (1, 2)
    assert list(env.g.links) == ["public"]
    assert env.g.sources == {card(PUB): WS, card(GONE): DST}
    assert env.run("--dry-run") == 0
    assert last(capsys)["links_found"] == 0


def test_a_dry_run_writes_nothing(env, capsys):
    assert env.run("--dry-run") == 0
    assert last(capsys)["stale_sources"] == 1
    assert env.g.writes == [] and not env.journal.exists() and len(env.g.links) == 3


def test_the_journal_is_on_disk_before_the_cut(env):
    seen = []
    env.g.on_delete = lambda: seen.append(len(json.loads(env.journal.read_text(encoding="utf-8"))))
    assert env.run() == 0
    assert seen == [2]


def test_no_journal_no_cut(env):
    (env.tmp / "j").write_text("a file where the folder should be", encoding="utf-8")
    assert env.run() == 1
    assert "cut" not in env.g.writes and len(env.g.links) == 3


def test_v1_a_run_stopped_before_the_cut_is_finished_by_the_next(env, capsys):
    env.g.fail_delete = True
    assert env.run() == 1
    assert env.g.sources[card(GONE)] == DST and len(env.g.links) == 3
    env.g.fail_delete = False
    assert env.run("--dry-run") == 0
    assert last(capsys)["links_found"] == 2  # the leftover is visible, not a silent zero
    assert env.run() == 0
    assert list(env.g.links) == ["public"]


def test_v1_a_card_known_only_from_the_withdrawn_side_is_still_classified(env):
    env.g.sources[card(GONE)] = DST
    env.g.links = {"public": (WS, WS, card(PUB))}
    asked = []
    env.mg.classify_graph = lambda ws, dst, names: asked.append(names) or {
        "matched_sources": [], "exclusive_concepts": []}
    assert env.run() == 0
    assert asked == [[card(GONE)]]


def test_a_failed_graph_move_leaves_vectors_and_links_alone(env):
    env.g.fail_move = True
    (env.tmp / "no-vectors").mkdir()
    env.mg.get_chromadb_client = lambda ws: ws
    env.mg.get_knowledge_collection = lambda c: types.SimpleNamespace(
        get=lambda include: {"metadatas": [{"source": card(GONE)}]})
    env.mg.detect_source_key = lambda col, names: "source"
    env.mg.fetch_matching_chunks = lambda col, key, names, errors: {"ids": ["c1"]}
    env.mg.move_chunks = lambda *a: env.g.writes.append("chunks") or 1
    assert env.run() == 1
    assert env.g.writes == [] and len(env.g.links) == 3


@pytest.mark.parametrize("breaks", [False, True])
def test_t084_both_stores_are_marked_changed_even_after_half_a_move(env, breaks):
    (env.tmp / "no-vectors").mkdir()
    marked = []

    def move(*_):
        if breaks:
            raise RuntimeError("stopped halfway")
        return 1

    env.mg.get_chromadb_client = lambda ws: ws
    env.mg.get_knowledge_collection = lambda c: types.SimpleNamespace(
        get=lambda include: {"metadatas": [{"source": card(GONE)}]})
    env.mg.detect_source_key = lambda col, names: "source"
    env.mg.fetch_matching_chunks = lambda col, key, names, errors: {"ids": ["c1"]}
    env.mg.move_chunks = move
    env.mg.mark_store_changed = marked.append
    assert env.run() == (1 if breaks else 0)
    assert marked == [WS, DST]
