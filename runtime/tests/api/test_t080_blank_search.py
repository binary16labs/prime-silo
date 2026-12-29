"""T-080: a search without an embedding model is an error, never an answer.

The C5 private book was written from 39 sources: the embedding model was not loaded, a failed embedding
became 768 zeros, and /rag/query answered 200 with the same cards for every question. These tests use a
real ChromaDB and a fake provider, so the zeros path itself is exercised, not a mock of it.
"""

import asyncio
from unittest.mock import patch

import chromadb
import pytest
from fastapi.testclient import TestClient

from benny.api.server import app
from benny.core import embeddings as emb
from benny.tools.knowledge import get_knowledge_collection

KEY = "t080-test-key"


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setenv("BENNY_API_KEY", KEY)
    return TestClient(app, headers={"X-Benny-API-Key": KEY})


class _Reply:
    def __init__(self, status, body):
        self.status_code, self._body, self.text = status, body, str(body)

    def json(self):
        return self._body


class _Provider:
    """Stands in for LM Studio. mode: up | down (400, model not loaded) | zeros (200, blank vector)."""

    def __init__(self):
        self.mode = "up"

    def _answer(self, text):
        if self.mode == "down":
            return _Reply(400, {"error": "Failed to load embedding model"})
        if self.mode == "zeros":
            return _Reply(200, {"data": [{"embedding": [0.0] * 768}]})
        vec = [0.01] * 768
        for i, ch in enumerate(text[:700]):
            vec[(ord(ch) * 7 + i) % 768] += 1.0
        return _Reply(200, {"data": [{"embedding": vec}]})

    def post(self, url, json=None, **_):
        return self._answer(json.get("input") or json.get("prompt") or "")

    def get(self, url, **_):
        return _Reply(200, {"data": [{"id": "text-embedding-nomic"}]})


@pytest.fixture
def provider(monkeypatch):
    p = _Provider()

    class _Async:
        async def post(self, url, json=None, **kw):
            return p.post(url, json=json)

    monkeypatch.setattr(emb, "_get_sync_client", lambda: p)
    monkeypatch.setattr(emb, "_get_async_client", lambda: _Async())
    monkeypatch.setattr(emb, "_embed_model_cache", {})
    return p


@pytest.fixture
def store(tmp_path, provider):
    client = chromadb.PersistentClient(path=str(tmp_path / "chroma"))
    col = get_knowledge_collection(client)
    texts = ["alpha backup drive", "beta failing test", "gamma user interface"]
    col.add(ids=["a", "b", "c"], documents=texts, metadatas=[{"source": f"{t[:4]}.md"} for t in texts])
    with patch("benny.api.rag_routes.get_chromadb_client", return_value=client), patch(
        "benny.core.adaptive_rag.get_chromadb_client", return_value=client
    ), patch("benny.api.chat_routes.get_chromadb_client", return_value=client):
        yield client


@pytest.mark.parametrize("mode", ["down", "zeros"])
def test_no_vector_is_an_error_in_both_clients(provider, mode):
    provider.mode = mode
    with pytest.raises(emb.EmbeddingUnavailable):
        emb.get_embedding_sync("x")
    with pytest.raises(emb.EmbeddingUnavailable):
        asyncio.run(emb.get_embedding_async("x"))
    with pytest.raises(emb.EmbeddingUnavailable):
        emb.LocalEmbeddingFunction()(["x"])


def test_query_works_and_then_answers_503_without_results(api, store, provider):
    ok = api.post("/api/rag/query", json={"query": "beta failing test", "top_k": 3})
    assert ok.status_code == 200 and ok.json()["count"] == 3
    provider.mode = "down"
    bad = api.post("/api/rag/query", json={"query": "beta failing test", "top_k": 3})
    assert bad.status_code == 503
    assert "results" not in bad.json() and "Embedding provider unavailable" in bad.json()["detail"]


def test_embed_check_follows_the_provider(api, provider):
    assert api.get("/api/rag/embed-check").json()["dimensions"] == 768
    provider.mode = "zeros"
    assert api.get("/api/rag/embed-check").status_code == 503


@pytest.mark.parametrize("query", ["tell me", "what about the beta file"])  # general / names a source
def test_chat_does_not_answer_without_its_documents(api, store, provider, query):
    provider.mode = "down"
    with patch("benny.api.rag_routes.get_active_model", side_effect=AssertionError) as model:
        r = api.post("/api/rag/chat", json={"query": query, "mode": "semantic"})
    model.assert_not_called()
    assert r.status_code == 503, r.text


def test_notebook_context_and_adaptive_retrieval_raise(store, provider):
    from benny.api.chat_routes import retrieve_context
    from benny.core.adaptive_rag import retrieve_multi_hop, retrieve_single_step

    nb = store.create_collection("notebook_n1", embedding_function=emb.LocalEmbeddingFunction())
    nb.add(ids=["1"], documents=["delta"], metadatas=[{"source": "delta.md"}])
    provider.mode = "down"
    for q in ("anything", "the delta file"):
        with pytest.raises(emb.EmbeddingUnavailable):
            retrieve_context("n1", q, 3)
    with patch("benny.core.adaptive_rag.multi_hop_traversal", return_value=[]):
        for step in (retrieve_single_step, retrieve_multi_hop):
            with pytest.raises(emb.EmbeddingUnavailable):
                asyncio.run(step({"query": "q", "workspace": "default"}))


def test_notebook_chat_answers_503_and_calls_no_model(api, store, provider):
    nb = store.create_collection("notebook_n2", embedding_function=emb.LocalEmbeddingFunction())
    nb.add(ids=["1"], documents=["delta"], metadatas=[{"source": "delta.md"}])
    provider.mode = "down"
    with patch("benny.api.chat_routes.get_active_model", side_effect=AssertionError) as model:
        r = api.post("/api/chat/query", json={"notebook_id": "n2", "message": "anything"})
    model.assert_not_called()
    assert r.status_code == 503 and "Embedding provider unavailable" in r.json()["detail"]


def test_graph_search_and_embed_refuse_a_blank_vector(api):
    async def blank(*_a, **_k):
        return [0.0] * 768

    with patch("benny.api.graph_routes.get_embedding", blank), patch(
        "benny.api.graph_routes.vector_search"
    ) as search, patch("benny.api.graph_routes.set_concept_embedding") as save:
        assert api.post("/api/graph/search", json={"query": "q"}).status_code == 503
        assert api.post("/api/graph/embed", json={"concept": "c"}).status_code == 503
    search.assert_not_called()
    save.assert_not_called()


def test_ingest_failure_keeps_the_old_vectors(api, store, provider, tmp_path):
    """The provider dies after the preflight: the file reports an error and stays searchable as it was."""
    data_in = tmp_path / "data_in"
    data_in.mkdir()
    (data_in / "alph.md").write_bytes(b"a new version of the text")

    def dies(_path):
        provider.mode = "down"
        return "a new version of the text"

    with patch("benny.api.rag_routes.get_workspace_path", return_value=data_in), patch(
        "benny.api.rag_routes.extract_structured_text", dies
    ):
        r = api.post("/api/rag/ingest", json={"workspace": "default", "files": ["alph.md"]})
    provider.mode = "up"
    assert "Embedding provider unavailable" in r.text
    kept = get_knowledge_collection(store).get(where={"source": "alph.md"})
    assert kept["documents"] == ["alpha backup drive"]
