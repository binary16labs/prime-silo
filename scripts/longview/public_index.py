#!/usr/bin/env python
"""T-082: withdraw sessions that are no longer public from the PUBLIC graph and vectors.

Input: the public session ids (8 characters each) as a JSON list. Every ``longview_card_<id>`` Source or
chunk whose id is not in that list is stale. Nodes and chunks are MOVED to the ``--target`` workspace with
memory_graph.py; the links that would still join them to public nodes, and the links between two public
ideas that only a stale card asserted, are written to ``--journal`` first and then cut.

Counts only on stdout; the last line is one JSON object. ``--dry-run`` writes nothing.
"""
import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memory_graph as mg  # noqa: E402

CARD = re.compile(r"^longview_card_([0-9a-f]{8})", re.I)
SID = re.compile(r"^[0-9a-f]{8}", re.I)

# After the move: links between a public node and a withdrawn one, and public-public links a stale card made.
CUT = (
    "MATCH (a)-[r]->(b) WHERE (a.workspace = $ws AND b.workspace = $dst) "
    "OR (a.workspace = $dst AND b.workspace = $ws) "
    "OR (a.workspace = $ws AND b.workspace = $ws AND r.source_file IN $names) "
)


def stale_names(names, public_ids) -> list:
    pub = {m.group(0).lower() for i in public_ids if (m := SID.match(str(i or "")))}
    if not pub:
        raise ValueError("the public list has no session id: refusing to call every card stale")
    return sorted({n for n in names if (m := CARD.match(n or "")) and m.group(1).lower() not in pub})


def graph_sources(ws: str) -> list:
    with mg.read_session() as s:
        return [r["n"] for r in s.run("MATCH (s:Source {workspace: $ws}) RETURN s.name AS n", ws=ws)]


def link_sources(ws: str) -> list:
    """Cards named on links inside ws: these outlive their Source node when a run stops before the cut."""
    with mg.read_session() as s:
        return [r["n"] for r in s.run(
            "MATCH ({workspace: $ws})-[r]->({workspace: $ws}) WHERE r.source_file IS NOT NULL "
            "RETURN DISTINCT r.source_file AS n", ws=ws)]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--target", required=True)
    ap.add_argument("--public-ids", required=True, help="JSON list of public session ids")
    ap.add_argument("--journal", required=True, help="where the cut links are written before they are cut")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    errors: list = []
    out = {"ok": False, "dry_run": a.dry_run, "stale_sources": 0, "stale_chunks": 0, "sources_moved": 0,
           "concepts_moved": 0, "chunks_moved": 0, "links_found": 0, "links_cut": 0, "errors": errors}
    try:
        if a.workspace == a.target:
            raise ValueError("--workspace and --target must differ")
        ids = json.loads(Path(a.public_ids).read_text(encoding="utf-8"))
        g_stale = stale_names(graph_sources(a.workspace), ids)
        col, key, v_stale = None, "source", []
        if mg.get_workspace_path(a.workspace, "chromadb").exists():
            col = mg.get_knowledge_collection(mg.get_chromadb_client(a.workspace))
            key = mg.detect_source_key(col, g_stale)
            metas = col.get(include=["metadatas"])["metadatas"] or []
            v_stale = stale_names([(m or {}).get(key) for m in metas], ids)
        # A run that stopped halfway leaves no stale Source here: its cards are found again on the links they made,
        # and among the Sources it already moved (their ideas may still be here).
        left = stale_names(link_sources(a.workspace), ids) + stale_names(graph_sources(a.target), ids)
        names = sorted(set(g_stale) | set(v_stale) | set(left))
        out["stale_sources"] = len(g_stale)
        plan = mg.classify_graph(a.workspace, a.target, names)
        out["concepts_moved"] = len(plan["exclusive_concepts"])
        chunks = mg.fetch_matching_chunks(col, key, names, errors) if (col is not None and names) else {"ids": []}
        out["stale_chunks"] = len(chunks["ids"])
        if not a.dry_run and not errors:
            out.update(mg.move_graph_nodes(a.workspace, a.target, plan, errors))
            if chunks["ids"] and not errors:
                dst = mg.get_knowledge_collection(mg.get_chromadb_client(a.target))
                try:
                    out["chunks_moved"] = mg.move_chunks(col, dst, chunks, errors)
                finally:  # T-084: a running server must drop its old index, also after half a move
                    mg.mark_store_changed(a.workspace)
                    mg.mark_store_changed(a.target)
        if not errors:
            p = {"ws": a.workspace, "dst": a.target, "names": names}
            with mg.read_session() as s:
                links = s.run(CUT + "RETURN elementId(r) AS id, type(r) AS type, a.name AS from, a.workspace AS from_ws, "
                              "b.name AS to, b.workspace AS to_ws, properties(r) AS props", **p).data()
            out["links_found"] = len(links)
            if links and not a.dry_run:
                Path(a.journal).parent.mkdir(parents=True, exist_ok=True)
                Path(a.journal).write_text(json.dumps(links, default=str), encoding="utf-8")
                with mg.write_session() as s:
                    out["links_cut"] = s.run(
                        "MATCH ()-[r]->() WHERE elementId(r) IN $ids DELETE r RETURN count(r) AS n",
                        ids=[x["id"] for x in links]).single()["n"]
        out["ok"] = not errors
    except Exception as e:  # honest failure, never a silent pass
        errors.append(str(e)[:300])
    print(json.dumps(out))
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
