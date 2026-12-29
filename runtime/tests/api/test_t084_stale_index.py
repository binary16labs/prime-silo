"""T-084: a store changed by another process is searched as it is now, not as it was.

C5 public: a cleanup moved 89 chunks out while the server ran. The server kept its old index, so
part of the searches answered 500 and 14 book sections were written without evidence. New rows were
missed without any error. The other process here is a real one: ChromaDB caches the index per process.
"""

import json
import os
import subprocess
import sys
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from benny.api.server import app
from benny.core import embeddings as emb
from benny.tools import knowledge as kn

KEY = "t084-test-key"
WS = "t084"

OTHER = """
import json, sys
import chromadb
from chromadb.config import Settings
a = json.loads(sys.argv[1])
c = chromadb.PersistentClient(path=a["path"], settings=Settings(anonymized_telemetry=False))
col = c.get_collection("knowledge", embedding_function=None)
if a["delete"]:
    col.delete(ids=a["delete"])
if a["add"]:
    col.add(ids=["new"], embeddings=[a["add"]], documents=["new text"], metadatas=[{"source": "new.md"}])
if a["mark"]:
    sys.path[:0] = a["sys"]
    from benny.tools import knowledge as kn
    from pathlib import Path
    kn.get_workspace_path = lambda *_: Path(a["path"])
    kn.mark_store_changed("t084")
"""


def _vec(text, *_, **__):
    vec = [0.01] * 768
    for i, ch in enumerate(text[:700]):
        vec[(ord(ch) * 7 + i) % 768] += 1.0
    return vec


@pytest.fixture
def store(tmp_path, monkeypatch):
    path = tmp_path / "chromadb"
    monkeypatch.setenv("BENNY_API_KEY", KEY)
    monkeypatch.setattr(kn, "get_workspace_path", lambda *_: path)
    monkeypatch.setattr(kn, "_seen_change", {})
    monkeypatch.setattr(emb, "get_embedding_sync", _vec)
    col = kn.get_knowledge_collection(kn.get_chromadb_client(WS))
    texts = [f"card number {i} about topic {i % 7}" for i in range(60)]
    col.add(
        ids=[str(i) for i in range(60)],
        documents=texts,
        metadatas=[{"source": f"s{i}.md"} for i in range(60)],
    )
    return path


def _other_process(path, delete=(), add=None, mark=False):
    arg = {"path": str(path), "delete": list(delete), "add": add, "mark": mark, "sys": sys.path}
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)}
    subprocess.run([sys.executable, "-c", OTHER, json.dumps(arg)], check=True, env=env, timeout=90)


def _ask(query="card number 3 about topic 3", k=20):
    client = TestClient(app, headers={"X-Benny-API-Key": KEY})
    return client.post("/api/rag/query", json={"workspace": WS, "query": query, "top_k": k})


def test_a1_deleted_by_another_process_without_a_mark(store):
    before = [r["source"] for r in _ask().json()["results"]]
    _other_process(store, delete=[s[1:-3] for s in before[:10]])
    after = _ask()
    assert after.status_code == 200, after.text
    names = [r["source"] for r in after.json()["results"]]
    assert len(names) == 20 and not set(names) & set(before[:10])


def test_added_by_another_process_is_found_when_marked(store):
    assert _ask().status_code == 200
    _other_process(store, add=_vec("a brand new idea"), mark=True)
    names = [r["source"] for r in _ask("a brand new idea").json()["results"]]
    assert names[0] == "new.md"


def test_a_mark_reopens_once_and_only_that_store(store):
    kn.get_chromadb_client(WS)
    with patch.object(kn, "_drop_cached_store", wraps=kn._drop_cached_store) as drop:
        kn.get_chromadb_client(WS)
        drop.assert_not_called()
        kn.mark_store_changed(WS)
        for _ in range(3):
            kn.get_chromadb_client(WS)
    drop.assert_called_once_with(store)


def test_records_still_missing_after_reopening_is_an_error(store):
    class Broken:
        name = "knowledge"

        def query(self, **_):
            return {"documents": [["text", None]], "metadatas": [[{}, None]]}

    with patch.object(kn, "get_chromadb_client") as client:
        client.return_value.get_collection.return_value = Broken()
        with pytest.raises(kn.StaleIndex):
            kn.query_collection(WS, Broken(), query_texts=["x"])
    with patch("benny.api.rag_routes.query_collection", side_effect=kn.StaleIndex("records gone")):
        r = _ask()
    assert r.status_code == 503 and "records gone" in r.json()["detail"]


def test_marking_never_creates_a_store(tmp_path, monkeypatch):
    monkeypatch.setattr(kn, "get_workspace_path", lambda *_: tmp_path / "none")
    kn.mark_store_changed("none")
    assert not (tmp_path / "none").exists()


def test_no_route_searches_a_store_directly():
    """The choke point: a new direct collection.query() would bring the fault back."""
    from pathlib import Path

    root = Path(kn.__file__).resolve().parents[1]
    direct = [
        f"{p.name}:{i}"
        for p in root.rglob("*.py")
        for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1)
        if "collection.query(" in line and p.name != "knowledge.py"
    ]
    assert direct == []


def test_failed_batch_embeddings_are_not_stored():
    from benny.api import graph_routes as gr

    vectors = {"good": [0.1, 0.0], "zeros": [0.0, 0.0], "empty": [], "none": None}
    with patch.object(gr, "set_concept_embedding") as save:
        assert gr._store_concept_embeddings(vectors, WS) == 1
    save.assert_called_once_with("good", [0.1, 0.0], WS)
