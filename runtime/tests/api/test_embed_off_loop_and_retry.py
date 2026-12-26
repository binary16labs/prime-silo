"""T-030: concept embedding never blocks the event loop and survives transient transport errors.

Found live 2026-11-23 (LONGVIEW C1 enrich): batch_embed_concepts saved every embedding with a
synchronous, label-less Neo4j MATCH on the event loop. Over a 560k-node workspace each save
froze the loop long enough for the other in-flight requests to hit their connect timeout, and
~40% of concepts came back as the [0.0]*768 failure vector ("Failed to connect ...: " — httpx
timeouts stringify to an empty message). LM Studio itself answered every direct call.
"""

import asyncio
import threading
import time

import httpx

from benny.synthesis import engine


def test_failure_vectors_are_recognised():
    assert engine._is_failed_embedding([0.0] * 768)
    assert engine._is_failed_embedding([])
    assert engine._is_failed_embedding(None)
    assert not engine._is_failed_embedding([0.0] * 767 + [0.1])


class _Session:
    """A Neo4j session stand-in: reads return nothing, writes block like a slow MATCH."""

    def __init__(self, write_delay=0.0):
        self.write_delay = write_delay

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def run(self, *a, **k):
        if self.write_delay:
            time.sleep(self.write_delay)
        return []


def test_slow_neo4j_saves_do_not_freeze_the_event_loop(monkeypatch):
    """The regression itself: with the old inline write this ticks ~0 times."""
    import benny.core.graph_db as gdb

    async def fake_embedding(concept, **kwargs):
        await asyncio.sleep(0)
        return [0.5] * 768

    monkeypatch.setattr(gdb, "read_session", lambda: _Session())
    monkeypatch.setattr(gdb, "write_session", lambda: _Session(write_delay=0.25))
    monkeypatch.setattr(engine, "get_embedding", fake_embedding)

    async def main():
        # Measure the longest stall between heartbeats WHILE the batch runs. (Counting ticks
        # is not enough: gather() waits for the heartbeat, so it always reaches its count.)
        worst = 0.0
        done = asyncio.Event()

        async def heartbeat():
            nonlocal worst
            last = time.perf_counter()
            while not done.is_set():
                await asyncio.sleep(0.02)
                now = time.perf_counter()
                worst = max(worst, now - last)
                last = now

        async def work():
            try:
                return await engine.batch_embed_concepts(["a", "b", "c", "d"], workspace="ws")
            finally:
                done.set()

        res, _ = await asyncio.gather(work(), heartbeat())
        return res, worst

    res, worst = asyncio.run(main())
    assert set(res) == {"a", "b", "c", "d"}
    assert worst < 0.15, f"the event loop was frozen by a Neo4j save for {worst:.2f}s"


def test_workspace_save_is_threaded_and_skips_failures(monkeypatch):
    saved = []
    loop_ids = {}

    def record_save(workspace, concept, embedding):
        saved.append((concept, threading.get_ident()))

    async def fake_embedding(concept, **kwargs):
        return [0.0] * 768 if concept == "bad" else [0.25] * 768

    class _NoRows:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def run(self, *a, **k):
            return []

    import benny.core.graph_db as gdb

    monkeypatch.setattr(gdb, "read_session", lambda: _NoRows())
    monkeypatch.setattr(engine, "_save_embedding_sync", record_save)
    monkeypatch.setattr(engine, "get_embedding", fake_embedding)

    async def main():
        loop_ids["loop"] = threading.get_ident()
        return await engine.batch_embed_concepts(["good", "bad"], workspace="ws")

    res = asyncio.run(main())
    assert [c for c, _ in saved] == ["good"], "a failure vector was persisted"
    assert all(t != loop_ids["loop"] for _, t in saved), "the save ran on the event loop thread"
    assert engine._is_failed_embedding(res["bad"])


def test_transient_transport_errors_are_retried(monkeypatch):
    calls = {"n": 0}

    class _Resp:
        status_code = 200

        def json(self):
            return {"data": [{"embedding": [0.1] * 768}]}

    class _Client:
        async def post(self, url, json):
            calls["n"] += 1
            if calls["n"] < 3:
                raise httpx.ConnectTimeout("")
            return _Resp()

    monkeypatch.setattr(engine, "_get_shared_client", lambda: _Client())
    monkeypatch.setattr(engine, "EMBED_RETRY_BACKOFF_S", 0.0)
    vec = asyncio.run(engine._get_generic_local_embedding("x", "lmstudio", None))
    assert calls["n"] == 3
    assert not engine._is_failed_embedding(vec)


def test_persistent_transport_failure_returns_the_failure_vector(monkeypatch):
    class _Client:
        async def post(self, url, json):
            raise httpx.ReadTimeout("")

    monkeypatch.setattr(engine, "_get_shared_client", lambda: _Client())
    monkeypatch.setattr(engine, "EMBED_RETRY_BACKOFF_S", 0.0)
    vec = asyncio.run(engine._get_generic_local_embedding("x", "lmstudio", None))
    assert engine._is_failed_embedding(vec)


def test_no_inline_neo4j_write_in_embed_one():
    import inspect

    # T-050 F6b moved the embed loop into _embed_missing; the rule covers both functions
    src = inspect.getsource(engine.batch_embed_concepts) + inspect.getsource(engine._embed_missing)
    assert "asyncio.to_thread(_save_embedding_sync" in src
    assert "with write_session()" not in src
