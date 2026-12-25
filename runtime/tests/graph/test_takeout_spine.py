"""T-059b: the Takeout spine reader and its opt-in hook in CodeGraphAnalyzer."""

import json
import os

from benny.graph.takeout_spine import is_spine_root, parse_card, read_spine


def _w(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:  # write_bytes: no CRLF on Windows
        f.write(text.encode("utf-8"))


def _card(fm, body=""):
    lines = [f"{k}: {json.dumps(fm[k])}" for k in sorted(fm)]
    return "---\n" + "\n".join(lines) + "\n---\n" + body + "\n"


EXP = "20261224T220427Z"


def _tree(root):
    _w(os.path.join(root, "MANIFEST.json"), json.dumps({"schema": "takeout.spine/1", "export_id": EXP, "audience": "private"}))
    _w(os.path.join(root, "youtube", "MANIFEST.json"), json.dumps({"schema": "takeout.product/1"}))
    col = os.path.join(root, "youtube", "ERA-5", "some-channel")
    _w(os.path.join(col, "CARD.md"), _card({"schema": "takeout.collection/1", "id": "c" * 32, "node_id": f"takeout:{EXP}:L2:{'c' * 32}", "layer": "L2", "product": "youtube", "bucket": "ERA-5", "title": 'Chan: "x"', "concepts": ["agent skills", "home repo"], "inspired": []}))
    _w(os.path.join(col, ("a" * 32) + ".card.md"), _card({"schema": "takeout.card/1", "id": "a" * 32, "node_id": f"takeout:{EXP}:L3:{'a' * 32}", "layer": "L3", "product": "youtube", "bucket": "ERA-5", "concepts": ["Home repo", "agent skills"], "inspired": ["aaaaaaaa1111"]}, "About: home repo."))
    _w(os.path.join(root, "notebooklm", "MANIFEST.json"), json.dumps({"schema": "takeout.product/1"}))
    nb = os.path.join(root, "notebooklm", "n" * 32)
    _w(os.path.join(nb, "CARD.md"), _card({"schema": "takeout.collection/1", "id": "n" * 32, "node_id": f"takeout:{EXP}:L2:{'n' * 32}", "layer": "L2", "product": "notebooklm", "bucket": "GAP-ERA-1-ERA-2", "concepts": ["togaf"]}))
    _w(os.path.join(nb, "sources", ("s" * 32) + ".card.md"), _card({"schema": "takeout.card/1", "id": "s" * 32, "node_id": f"takeout:{EXP}:L3:{'s' * 32}", "layer": "L3", "product": "notebooklm", "bucket": "GAP-ERA-1-ERA-2", "concepts": ["sad"], "inspired": []}))


def test_parse_card_reads_flat_json_frontmatter_and_refuses_anything_else():
    fm, body = parse_card(_card({"title": 'a: "b" #c', "arr": ["x"]}, "hello"))
    assert fm == {"arr": ["x"], "title": 'a: "b" #c'} and body == "hello"
    assert parse_card("# just markdown") is None
    assert parse_card("---\nnot: json here\n---\n") is None


def test_read_spine_types_edges_and_inspired_links(tmp_path):
    root = str(tmp_path / "spine")
    _tree(root)
    assert is_spine_root(root)
    g = read_spine(root, "src/takeout")
    types = {n[0]: n[2] for n in g["nodes"]}
    assert types[f"takeout:{EXP}:L0:private"] == "TakeoutExport"
    assert types[f"takeout:{EXP}:L1:youtube"] == "TakeoutProduct"
    assert types[f"takeout:{EXP}:bucket:ERA-5"] == "Era"
    assert types[f"takeout:{EXP}:bucket:GAP-ERA-1-ERA-2"] == "Gap"
    assert types[f"takeout:{EXP}:L2:{'c' * 32}"] == "TakeoutCollection"
    assert types[f"takeout:{EXP}:L3:{'a' * 32}"] == "TakeoutItem"
    assert types["takeout:concept:home repo"] == "Concept"  # "Home repo" and "home repo" fold
    e = set(g["edges"])
    assert (f"takeout:{EXP}:L0:private", f"takeout:{EXP}:L1:youtube", "CONTAINS") in e
    assert (f"takeout:{EXP}:L1:youtube", f"takeout:{EXP}:bucket:ERA-5", "CONTAINS") in e
    assert (f"takeout:{EXP}:bucket:ERA-5", f"takeout:{EXP}:L2:{'c' * 32}", "CONTAINS") in e
    assert (f"takeout:{EXP}:L2:{'c' * 32}", f"takeout:{EXP}:L3:{'a' * 32}", "CONTAINS") in e
    assert (f"takeout:{EXP}:L3:{'a' * 32}", "takeout:concept:home repo", "MENTIONS") in e
    # a notebook source (in sources/) belongs to its notebook collection
    assert (f"takeout:{EXP}:L2:{'n' * 32}", f"takeout:{EXP}:L3:{'s' * 32}", "CONTAINS") in e
    assert g["source_links"] == [(f"takeout:{EXP}:L3:{'a' * 32}", "aaaaaaaa")]
    paths = {n[0]: n[3] for n in g["nodes"]}
    assert paths[f"takeout:{EXP}:L3:{'a' * 32}"].startswith("src/takeout/youtube/ERA-5/")


def test_read_spine_is_deterministic(tmp_path):
    root = str(tmp_path / "spine")
    _tree(root)
    assert read_spine(root, "src/takeout") == read_spine(root, "src/takeout")


def _code_ws(ws):
    _w(os.path.join(ws, "src", "prime-silo", "pkg", "mod.py"), "class A:\n    def f(self):\n        return 1\n")
    _w(os.path.join(ws, "src", "prime-silo", "README.md"), "# readme\n")


def test_analyzer_normal_scan_unchanged_and_spine_only_adds(tmp_path):
    from benny.graph.code_analyzer import CodeGraphAnalyzer

    ws = str(tmp_path / "ws")
    _code_ws(ws)
    a = CodeGraphAnalyzer(ws)
    base = a.analyze_workspace("src/prime-silo")
    assert not any(n["type"].startswith("Takeout") for n in base["nodes"])
    assert a.source_links == []

    _tree(os.path.join(ws, "src", "takeout"))  # the opt-in link (a plain folder in the test)
    b = CodeGraphAnalyzer(ws)
    withspine = b.analyze_workspace("src/prime-silo")
    code_ids = lambda g: sorted(n["id"] for n in g["nodes"] if not n["id"].startswith("takeout:"))
    code_edges = lambda g: sorted((e["source"], e["target"], e["type"]) for e in g["edges"] if not e["source"].startswith("takeout:"))
    assert code_ids(withspine) == code_ids(base)
    assert code_edges(withspine) == code_edges(base)
    assert any(n["type"] == "TakeoutItem" for n in withspine["nodes"])
    assert b.source_links == [(f"takeout:{EXP}:L3:{'a' * 32}", "aaaaaaaa")]


def test_analyzer_reads_a_spine_inside_the_scanned_folder_by_its_marker(tmp_path):
    from benny.graph.code_analyzer import CodeGraphAnalyzer

    ws = str(tmp_path / "ws")
    _code_ws(ws)
    _tree(os.path.join(ws, "src", "prime-silo", "data", "spine"))
    g = CodeGraphAnalyzer(ws).analyze_workspace("src/prime-silo")
    docs = [n for n in g["nodes"] if n["type"] == "Documentation" and "/data/spine/" in n["file_path"]]
    assert docs == []  # cards are typed nodes, not Documentation files
    assert any(n["type"] == "TakeoutCollection" for n in g["nodes"])
