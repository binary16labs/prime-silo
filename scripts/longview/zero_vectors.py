#!/usr/bin/env python
"""T-080: count blank (all-zero) vectors already stored in a workspace. Read-only, counts only.

A blank vector was stored when the embedding model was down. It can never be found by a search, so the
card it belongs to is missing from every book and chat until that file is ingested again.
``files`` is how many different files are affected. The last line is one JSON object;
exit 0 = none, 1 = some found, 2 = could not check.
"""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memory_graph as mg  # noqa: E402

BATCH = 500


def is_blank(vector) -> bool:
    return vector is None or len(vector) == 0 or not any(float(x) for x in vector)


def count_chunks(collection) -> dict:
    total = collection.count()
    seen, blank, files = 0, 0, set()
    while seen < total:
        got = collection.get(limit=BATCH, offset=seen, include=["embeddings", "metadatas"])
        ids = got["ids"]
        if not ids:
            break
        for vector, meta in zip(got["embeddings"], got["metadatas"]):
            if is_blank(vector):
                blank += 1
                files.add((meta or {}).get("source"))
        seen += len(ids)
    return {"checked": seen, "expected": total, "blank": blank, "files": len(files)}


def count_nodes(ws: str) -> dict:
    with mg.read_session() as s:
        row = s.run(
            "MATCH (n) WHERE n.workspace = $ws AND (n:Concept OR n:CodeEntity) AND n.embedding IS NOT NULL "
            "RETURN count(n) AS checked, "
            "sum(CASE WHEN all(x IN n.embedding WHERE x = 0.0) THEN 1 ELSE 0 END) AS blank",
            ws=ws,
        ).single()
    return {"checked": row["checked"], "blank": row["blank"] or 0}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", required=True)
    a = ap.parse_args()
    out = {"workspace": a.workspace, "ok": False, "chunks": None, "nodes": None, "errors": []}
    try:
        if not mg.get_workspace_path(a.workspace, "chromadb").exists():
            raise ValueError("this workspace has no vector store")
        out["chunks"] = count_chunks(mg.get_knowledge_collection(mg.get_chromadb_client(a.workspace)))
        if out["chunks"]["checked"] != out["chunks"]["expected"]:
            raise ValueError("the vector store changed while it was being read")
        out["nodes"] = count_nodes(a.workspace)
    except Exception as e:  # a check that could not run is never a pass
        out["errors"].append(str(e)[:300])
        print(json.dumps(out))
        return 2
    blank = out["chunks"]["blank"] + out["nodes"]["blank"]
    out["ok"] = blank == 0
    print(json.dumps(out))
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
