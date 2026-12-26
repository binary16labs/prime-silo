"""T-050 F6 + F1b (C2 resume, 2026-12-21).

C2's resumed code phase failed at semantic_correlate after 48.8 min; Benny then ran deaf
(process alive, nothing listening on :8005) and the run waited 90 min for nothing.
Root causes replayed here:
  F6a  an accept error closed the listening socket (Windows Proactor) -> accept guard
  F6b  correlation held one request for the whole suite and blocked the event loop with
       synchronous Neo4j calls -> background task + worker threads + skip-if-unchanged
  F6c  community naming on gemma returned 0-char content (reasoning not turned off)
  F6e  "code scan done" meant "code nodes exist" (true from earlier scans) -> real task
  F1b  derived data is keyed by its input AND its model (owner rule 2026-12-21)
"""

import asyncio
import json
import socket
import sys
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

import benny_cli
from benny.api import accept_guard, rag_routes
from benny.api.server import app
from benny.core import model_profiles
from benny.core.models import thinking_off_extra
from benny.synthesis import correlation
from benny.tools import knowledge


def _winerr(code):
    e = OSError(22, "The specified network name is no longer available")
    e.winerror = code
    return e


# ── F6a accept guard (fake proactor) ─────────────────────────────────────────


class _Listener:
    def __init__(self):
        self.closed = False

    def fileno(self):
        return -1 if self.closed else 3


def _scripted_accept(loop, outcomes):
    """accept() that resolves each call with the next outcome (exception or value)."""
    calls = []

    def accept(listener):
        calls.append(listener)
        f = loop.create_future()
        out = outcomes.pop(0)
        if isinstance(out, BaseException):
            loop.call_soon(f.set_exception, out)
        else:
            loop.call_soon(f.set_result, out)
        return f

    return accept, calls


def test_guard_rearms_after_winerror_64_and_returns_the_next_connection():
    loop = asyncio.new_event_loop()
    try:
        accept, calls = _scripted_accept(loop, [_winerr(64), ConnectionResetError(), ("conn", "addr")])
        guarded = accept_guard.guard_accept(loop, accept)
        assert loop.run_until_complete(guarded(_Listener())) == ("conn", "addr")
        assert len(calls) == 3  # two transient failures re-armed, third accepted
    finally:
        loop.close()


def test_guard_passes_real_errors_through():
    loop = asyncio.new_event_loop()
    try:
        accept, _ = _scripted_accept(loop, [_winerr(10022)])  # WSAEINVAL: not per-connection
        with pytest.raises(OSError):
            loop.run_until_complete(accept_guard.guard_accept(loop, accept)(_Listener()))
    finally:
        loop.close()


def test_guard_does_not_spin_on_a_closed_listener():
    loop = asyncio.new_event_loop()
    try:
        lst = _Listener()
        lst.closed = True
        accept, calls = _scripted_accept(loop, [_winerr(64)])
        with pytest.raises(OSError):
            loop.run_until_complete(accept_guard.guard_accept(loop, accept)(lst))
        assert len(calls) == 1
    finally:
        loop.close()


def test_guard_cancel_cancels_the_inflight_accept():
    loop = asyncio.new_event_loop()
    try:
        inner = loop.create_future()
        outer = accept_guard.guard_accept(loop, lambda _l: inner)(_Listener())
        outer.cancel()
        loop.run_until_complete(asyncio.sleep(0))
        assert inner.cancelled()
    finally:
        loop.close()


def test_install_is_idempotent_and_skips_non_proactor_loops():
    fake = MagicMock()
    fake._proactor.accept = lambda l: None
    if sys.platform == "win32":
        assert accept_guard.install_accept_guard(fake) is True
        first = fake._proactor.accept
        assert accept_guard.install_accept_guard(fake) is True
        assert fake._proactor.accept is first  # not wrapped twice
    no_proactor = MagicMock(spec=[])
    assert accept_guard.install_accept_guard(no_proactor) is False


@pytest.mark.skipif(sys.platform != "win32", reason="the Proactor listener bug is Windows-only")
def test_replay_c2_real_proactor_listener_survives_an_accept_failure():
    """Real ProactorEventLoop + real socket: inject one WinError 64 into the accept path.

    Without the guard, asyncio logs "Accept failed on a socket" and closes the listener,
    so the client below cannot connect (the C2 deaf-server state)."""
    loop = asyncio.ProactorEventLoop()
    asyncio.set_event_loop(loop)
    try:
        proactor = loop._proactor
        real_accept = proactor.accept
        state = {"failed": False}

        def flaky_accept(listener):
            if not state["failed"]:
                state["failed"] = True
                f = loop.create_future()
                loop.call_soon(f.set_exception, _winerr(64))
                return f
            return real_accept(listener)

        proactor.accept = flaky_accept
        assert accept_guard.install_accept_guard(loop) is True

        async def scenario():
            served = asyncio.Event()

            async def handle(reader, writer):
                writer.write(b"ok")
                await writer.drain()
                writer.close()
                served.set()

            server = await asyncio.start_server(handle, "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            await asyncio.sleep(0.1)  # first accept fails and is re-armed
            reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 5)
            data = await asyncio.wait_for(reader.read(2), 5)
            writer.close()
            await asyncio.wait_for(served.wait(), 5)
            server.close()
            await server.wait_closed()
            return data

        assert loop.run_until_complete(scenario()) == b"ok"
        assert state["failed"] is True
    finally:
        loop.close()
        asyncio.set_event_loop(None)


# ── F6c reasoning off for community naming ───────────────────────────────────


def test_community_naming_is_a_suppressed_role_for_gemma_agent():
    assert "community_naming" in model_profiles.suppress_roles("lmstudio")
    assert model_profiles.get_thinking_capability("lmstudio/gemma-4-e4b-agent", "lmstudio") == "capable"
    assert model_profiles.should_suppress_thinking(
        "lmstudio/gemma-4-e4b-agent", "lmstudio/gemma-4-e4b-agent", None, "community_naming"
    )


def test_lmstudio_gets_reasoning_effort_none():
    assert thinking_off_extra("lmstudio/gemma-4-e4b-agent")["reasoning_effort"] == "none"
    assert "reasoning_effort" not in thinking_off_extra("lemonade/Qwen3-8B-Hybrid")


def test_name_community_calls_the_naming_role():
    from benny.synthesis import engine

    async def fake_call_llm(prompt, **kw):
        fake_call_llm.kw = kw
        return json.dumps({"community_name": "X", "justification": "y"})

    with patch.object(engine, "call_llm", fake_call_llm):
        out = asyncio.run(engine.name_community(["a", "b"], workspace="w"))
    assert out["community_name"] == "X" and fake_call_llm.kw["role"] == "community_naming"


# ── F6b correlation: fingerprint, skip, background ───────────────────────────


def _fp(**over):
    args = dict(
        concept_names=["b", "a"], symbol_texts=["s: x"], entity_types=["function"],
        threshold=0.82, top_k_per_concept=32, use_ann=True, embed_model="lmstudio/nomic",
    )
    args.update(over)
    return correlation.correlation_fingerprint(**args)


def test_fingerprint_is_order_free_and_keyed_by_inputs_and_model():
    assert _fp() == _fp(concept_names=["a", "b"])
    assert _fp() != _fp(concept_names=["a", "b", "c"])  # new concept
    assert _fp() != _fp(symbol_texts=["s: y"])  # code changed
    assert _fp() != _fp(embed_model="lmstudio/other-embedder")  # new model
    assert _fp() != _fp(threshold=0.7)


def _suite(prior, links, model="lmstudio/nomic", force=False):
    ran = {"safe": 0, "agg": 0, "saved": None}

    async def safe(ws):
        ran["safe"] += 1
        return 2

    async def agg(ws, **kw):
        ran["agg"] += 1
        return 3

    async def model_id(ws):
        return model

    fp_now = _fp(concept_names=["a"], symbol_texts=["s: x"], embed_model=model)
    prior_rec = {"fingerprint": fp_now} if prior == "same" else ({"fingerprint": "old"} if prior else {})
    with patch.object(correlation, "_fetch_inputs", return_value=(["function"], [{"name": "a", "id": 1}], [{"name": "s", "summary": "x", "id": 2, "type": "function"}])), \
         patch.object(correlation, "_embedding_model_id", model_id), \
         patch.object(correlation, "_load_fingerprint", return_value=prior_rec), \
         patch.object(correlation, "_count_links", return_value=links), \
         patch.object(correlation, "_save_fingerprint", side_effect=lambda ws, rec: ran.__setitem__("saved", rec)), \
         patch.object(correlation, "run_safe_correlation", safe), \
         patch.object(correlation, "run_aggressive_correlation", agg), \
         patch("benny.synthesis.schema_adapter.SchemaAdapter.invalidate"):
        res = asyncio.run(correlation.run_full_correlation_suite.__wrapped__("w", force=force)
                          if hasattr(correlation.run_full_correlation_suite, "__wrapped__")
                          else correlation.run_full_correlation_suite("w", force=force))
    return res, ran


def test_unchanged_inputs_and_model_skip_the_suite():
    res, ran = _suite(prior="same", links=40)
    assert res["status"] == "unchanged" and res["total_links"] == 40
    assert ran["safe"] == ran["agg"] == 0


def test_changed_inputs_rerun_and_record_the_new_fingerprint():
    res, ran = _suite(prior="old", links=40)
    assert res["status"] == "completed" and ran["safe"] == ran["agg"] == 1
    assert ran["saved"]["fingerprint"] == res["fingerprint"] and ran["saved"]["embed_model"] == "lmstudio/nomic"


def test_same_fingerprint_but_no_links_reruns():
    _res, ran = _suite(prior="same", links=0)
    assert ran["agg"] == 1


def test_unknown_embedding_model_never_skips_and_never_vouches():
    _res, ran = _suite(prior="same", links=40, model=None)
    assert ran["agg"] == 1 and ran["saved"] is None


def test_force_reruns():
    _res, ran = _suite(prior="same", links=40, force=True)
    assert ran["agg"] == 1


@pytest.fixture
def tm():
    with patch("benny.api.rag_routes.task_manager") as mock:
        yield mock


def test_correlate_background_returns_at_once_and_records_the_result(tm):
    async def suite(ws, **kw):
        assert kw["force"] is False and callable(kw["on_progress"])
        return {"status": "completed", "total_links": 7}

    with patch("benny.synthesis.correlation.run_full_correlation_suite", suite):
        with TestClient(app) as c:
            r = c.post("/api/rag/correlate", params={"workspace": "w", "background": "true"})
            assert r.status_code == 200 and r.json()["status"] == "accepted"
            tid = r.json()["task_id"]
            c.get("/api/health")  # let the background job run on the app loop
    tm.create_task.assert_called_once_with("w", "correlate", task_id=tid)
    done = [k for _a, k in tm.update_task.call_args_list if k.get("status") == "completed"]
    assert done and done[-1]["metadata"]["result"]["total_links"] == 7


def test_correlate_background_failure_is_recorded(tm):
    async def suite(ws, **kw):
        raise RuntimeError("neo4j gone")

    with patch("benny.synthesis.correlation.run_full_correlation_suite", suite):
        with TestClient(app) as c:
            c.post("/api/rag/correlate", params={"workspace": "w", "background": "true"})
            c.get("/api/health")
    failed = [k for _a, k in tm.update_task.call_args_list if k.get("status") == "failed"]
    assert failed and "neo4j gone" in failed[-1]["message"]


# ── F6e code scan has a real end; CLI waits for it ───────────────────────────


def test_code_scan_registers_a_task_and_completes_it_after_clustering():
    order = []
    with patch("benny.api.graph_routes.task_manager") as tmg, \
         patch("benny.api.graph_routes.CodeGraphAnalyzer") as an, \
         patch("benny.api.graph_routes.get_workspace_path", return_value="."), \
         patch("benny.graph.clustering_service.ClusteringService.run_lpa_on_workspace") as lpa:
        an.return_value.analyze_workspace.side_effect = lambda *a, **k: order.append("scan")

        async def fake_lpa(ws, on_progress=None):
            order.append("cluster")
            on_progress("naming 1/1")

        lpa.side_effect = fake_lpa
        r = TestClient(app).post("/api/graph/code/generate", json={"workspace": "w", "root_dir": "src"})
    run_id = r.json()["run_id"]
    tmg.create_task.assert_called_once_with("w", "code_scan", task_id=run_id)
    statuses = [k.get("status") for _a, k in tmg.update_task.call_args_list]
    assert order == ["scan", "cluster"] and statuses[-1] == "completed"
    assert any(k.get("message") == "naming 1/1" for _a, k in tmg.update_task.call_args_list)
    # F6f: the long stages report progress into the same task
    assert callable(an.return_value.analyze_workspace.call_args.kwargs.get("on_progress"))
    assert callable(an.return_value.save_to_neo4j.call_args.kwargs.get("on_progress"))


def _client(routes):
    """httpx client whose GETs answer from routes[path] (a list consumed in order)."""

    def handler(request):
        seq = routes[request.url.path]
        item = seq.pop(0) if len(seq) > 1 else seq[0]
        code, body = item
        return httpx.Response(code, json=body)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def _nosleep(_s):
    return None


def test_cli_waits_for_the_scan_task_not_for_any_code_nodes():
    routes = {
        "/api/tasks/tasks/scan1": [
            (200, {"status": "running", "message": "analyzing"}),
            (200, {"status": "running", "message": "analyzing"}),
            (200, {"status": "running", "message": "naming 3/40"}),
            (200, {"status": "completed", "message": "code graph ready"}),
        ],
        "/api/graph/code": [(200, {"nodes": [1, 2, 3]})],
    }

    async def go():
        async with _client(routes) as c:
            with patch.object(benny_cli.asyncio, "sleep", _nosleep):
                return await benny_cli._wait_code_scan(c, "http://x", {}, "w", "scan1", poll_s=0, sleep=_nosleep)

    out = asyncio.run(go())
    assert out["status"] == "complete" and out["code_nodes"] == 3
    assert routes["/api/tasks/tasks/scan1"] == [(200, {"status": "completed", "message": "code graph ready"})]


def test_cli_scan_failure_fails_the_step():
    routes = {"/api/tasks/tasks/scan1": [(200, {"status": "failed", "message": "code scan failed: boom"})]}

    async def go():
        async with _client(routes) as c:
            return await benny_cli._wait_code_scan(c, "http://x", {}, "w", "scan1", poll_s=0, sleep=_nosleep)

    with pytest.raises(RuntimeError, match="boom"):
        asyncio.run(go())


def test_cli_old_server_without_scan_task_falls_back():
    routes = {"/api/tasks/tasks/scan1": [(404, {"detail": "nope"})]}

    async def go():
        async with _client(routes) as c:
            return await benny_cli._wait_code_scan(c, "http://x", {}, "w", "scan1")

    assert asyncio.run(go()) is None


def test_cli_follows_a_background_correlation_to_its_result():
    routes = {
        "/api/tasks/tasks/c1": [
            (200, {"status": "running", "message": "aggressive correlation"}),
            (200, {"status": "completed", "metadata": {"result": {"status": "unchanged", "total_links": 9}}}),
        ]
    }

    async def go():
        async with _client(routes) as c:
            return await benny_cli._follow_correlate(
                c, "http://x", {}, {"status": "accepted", "task_id": "c1"}, poll_s=0, sleep=_nosleep
            )

    out = asyncio.run(go())
    assert out == {"status": "unchanged", "total_links": 9, "task_id": "c1"}


def test_cli_sync_correlate_result_passes_through():
    out = asyncio.run(benny_cli._follow_correlate(None, "http://x", {}, {"status": "completed", "total_links": 1}))
    assert out["total_links"] == 1


# ── F1b ingest keyed by content AND embedding model ──────────────────────────


def _col(meta_by_source, conflict=None):
    col = MagicMock()

    def get(where=None, limit=None, include=None):
        where = where or {}
        if "embed_model" in where:
            return {"metadatas": [{"embed_model": conflict}] if conflict else []}
        m = meta_by_source.get(where.get("source"))
        return {"metadatas": [m] if m else []}

    col.get.side_effect = get
    return col


def test_unchanged_needs_same_content_and_same_model():
    col = _col({"a.md": {"content_sha256": "s1", "embed_model": "m1"}, "legacy.md": {"content_sha256": "s1"}})
    assert rag_routes.unchanged_in_index(col, "a.md", "s1", "m1") is True
    assert rag_routes.unchanged_in_index(col, "a.md", "s1", "m2") is False  # new model: re-embed
    assert rag_routes.unchanged_in_index(col, "a.md", "s2", "m1") is False  # new content
    assert rag_routes.unchanged_in_index(col, "a.md", "s1", None) is False  # unknown model vouches nothing
    assert rag_routes.unchanged_in_index(col, "legacy.md", "s1", "m1") is False  # unstamped: re-embed once


def test_index_model_conflict():
    assert rag_routes.index_model_conflict(_col({}, conflict="old-embedder"), "new-embedder") == "old-embedder"
    assert rag_routes.index_model_conflict(_col({}), "new-embedder") is None
    assert rag_routes.index_model_conflict(_col({}, conflict="x"), None) is None


@pytest.fixture
def ws(tmp_path):
    with patch("benny.api.rag_routes.get_workspace_path") as m1, \
         patch("benny.core.workspace.get_workspace_path") as m2:
        resolve = lambda ws_id="default", subdir="": tmp_path / subdir if subdir else tmp_path
        m1.side_effect = resolve
        m2.side_effect = resolve
        (tmp_path / "data_in").mkdir()
        yield tmp_path


def _ingest(ws, files, col, model="lmstudio/nomic", **body):
    for name, text in files.items():
        (ws / "data_in" / name).write_bytes(text.encode("utf-8"))
    client = MagicMock()
    with patch("benny.api.rag_routes.task_manager"), \
         patch("benny.api.rag_routes.get_chromadb_client", return_value=client), \
         patch("benny.api.rag_routes.get_knowledge_collection", return_value=col), \
         patch("benny.api.rag_routes.heal_collection_dimension", side_effect=lambda c, coll, n, v: coll), \
         patch("benny.api.rag_routes.extract_structured_text", side_effect=lambda p: p.read_text(encoding="utf-8")), \
         patch("benny.core.embeddings.get_embedding_sync", return_value=[0.1] * 768), \
         patch("benny.core.embeddings.current_embedding_model_id", return_value=model):
        return TestClient(app).post("/api/rag/ingest", json={"workspace": "w", "files": sorted(files), **body})


def test_new_chunks_are_stamped_with_the_embedding_model(ws):
    col = _col({})
    r = _ingest(ws, {"a.md": "# A\n\ntext"}, col)
    assert r.status_code == 200, r.text
    metas = [m for c in col.add.call_args_list for m in c.kwargs["metadatas"]]
    assert metas and all(m["embed_model"] == "lmstudio/nomic" for m in metas)


def test_a_new_embedding_model_refuses_to_mix_into_the_old_index(ws):
    col = _col({}, conflict="lmstudio/old-embedder")
    r = _ingest(ws, {"a.md": "# A"}, col)
    assert r.status_code == 409 and "new index" in r.json()["detail"]
    assert col.add.call_count == 0 and col.delete.call_count == 0


def test_force_reembeds_into_the_index_on_purpose(ws):
    col = _col({}, conflict="lmstudio/old-embedder")
    r = _ingest(ws, {"a.md": "# A"}, col, force=True)
    assert r.status_code == 200, r.text
    assert col.add.call_count >= 1


def test_dimension_change_keeps_the_old_index_aside():
    client, col = MagicMock(), MagicMock()
    col.add.side_effect = Exception("Embedding dimension 1024 does not match collection dimensionality 768")
    with patch.object(knowledge, "get_knowledge_collection", return_value="NEW") as gkc:
        out = knowledge.heal_collection_dimension(client, col, "knowledge", [0.1] * 1024)
    assert out == "NEW"
    col.modify.assert_called_once()
    assert col.modify.call_args.kwargs["name"].startswith("knowledge__prev_")
    client.delete_collection.assert_not_called()
    gkc.assert_called_once_with(client, "knowledge")


def test_get_knowledge_collection_conflict_archives_instead_of_deleting():
    client, existing, fresh = MagicMock(), MagicMock(), MagicMock()
    err = ValueError("Embedding function conflict: persisted: default")
    client.get_or_create_collection.side_effect = [err, fresh]
    client.get_collection.return_value = existing
    out = knowledge.get_knowledge_collection(client, "knowledge")
    assert out is fresh
    client.delete_collection.assert_not_called()
    existing.modify.assert_called_once()
    assert existing.modify.call_args.kwargs["name"].startswith("knowledge__prev_")


def test_get_knowledge_collection_conflict_refuses_409_when_archive_fails():
    from fastapi import HTTPException

    client = MagicMock()
    client.get_or_create_collection.side_effect = ValueError(
        "Embedding function conflict: persisted: default"
    )
    client.get_collection.side_effect = RuntimeError("cannot open")
    with pytest.raises(HTTPException) as exc_info:
        knowledge.get_knowledge_collection(client, "knowledge")
    assert exc_info.value.status_code == 409
    client.delete_collection.assert_not_called()


def test_archived_name_fits_chroma_limits():
    name = knowledge.archived_collection_name("notebook_" + "x" * 80)
    assert 3 <= len(name) <= 63 and "__prev_" in name


def test_server_startup_installs_the_accept_guard():
    with patch("benny.api.accept_guard.install_accept_guard", return_value=True) as inst:
        with TestClient(app):
            pass
    assert inst.call_count == 1


def test_correlation_database_work_runs_off_the_event_loop():
    import threading

    seen = {}

    def fetch(ws):
        seen["fetch"] = threading.get_ident()
        return (["function"], [], [])

    def load(ws):
        seen["load"] = threading.get_ident()
        return {}

    async def model_id(ws):
        return "m"

    async def go():
        seen["loop"] = threading.get_ident()
        with patch.object(correlation, "_fetch_inputs", fetch), \
             patch.object(correlation, "_load_fingerprint", load), \
             patch.object(correlation, "_embedding_model_id", model_id), \
             patch.object(correlation, "_save_fingerprint"), \
             patch.object(correlation, "run_safe_correlation", return_value=0), \
             patch.object(correlation, "run_aggressive_correlation", return_value=0), \
             patch("benny.synthesis.schema_adapter.SchemaAdapter.invalidate"):
            await correlation.run_full_correlation_suite("w")

    asyncio.run(go())
    assert seen["fetch"] != seen["loop"] and seen["load"] != seen["loop"]


# ── F6f code scan writes in batches and reports progress ─────────────────────


def _analyzer_with(n_nodes, n_edges):
    from benny.graph import code_analyzer as ca

    an = ca.CodeGraphAnalyzer.__new__(ca.CodeGraphAnalyzer)
    an.workspace_root = "."
    an.nodes = {f"n{i}": ca.CodeNode(f"n{i}", f"name{i}", "Function", f"f{i}.py") for i in range(n_nodes)}
    an.edges = [ca.CodeEdge(f"n{i}", f"n{i + 1}", "CALLS") for i in range(n_edges)]
    return an


def test_scan_save_is_batched_and_reports_progress():
    an = _analyzer_with(1200, 1001)
    session = MagicMock()
    ctx = MagicMock()
    ctx.__enter__.return_value = session
    progress = []
    with patch("benny.core.graph_db.write_session", return_value=ctx), \
         patch("benny.core.graph_db.create_code_scan"):
        an.save_to_neo4j("w", "snap", on_progress=progress.append, batch_size=500)
    unwinds = [c for c in session.run.call_args_list if "UNWIND $rows" in c.args[0]]
    assert len(unwinds) == 3 + 3  # ceil(1200/500) node batches + ceil(1001/500) edge batches
    assert sum(len(c.kwargs["rows"]) for c in unwinds[:3]) == 1200
    assert progress[2] == "saving nodes: 1200/1200" and progress[-1] == "saving links: 1001/1001"
    assert any("CREATE INDEX" in c.args[0] for c in session.run.call_args_list)


def test_scan_analysis_reports_progress_every_100_files(tmp_path):
    from benny.graph import code_analyzer as ca

    for i in range(250):
        (tmp_path / f"f{i}.txt").write_bytes(b"x")
    an = ca.CodeGraphAnalyzer(str(tmp_path))
    progress = []
    an.analyze_workspace("", deep_scan=False, on_progress=progress.append)
    assert progress == ["analyzing: 100 files", "analyzing: 200 files"]


def test_scan_save_default_is_batched_not_row_by_row():
    # the route calls save_to_neo4j without batch_size: the default must batch
    an = _analyzer_with(1200, 0)
    session = MagicMock()
    ctx = MagicMock()
    ctx.__enter__.return_value = session
    with patch("benny.core.graph_db.write_session", return_value=ctx), \
         patch("benny.core.graph_db.create_code_scan"):
        an.save_to_neo4j("w", "snap")
    unwinds = [c for c in session.run.call_args_list if "UNWIND $rows" in c.args[0]]
    assert 1 <= len(unwinds) <= 3


# ── F6h layout scales: anchored above EXACT_MAX, budgeted exact below, progress throughout ──


def _gravity(n, **kw):
    from benny.graph.gravity_index import GravityIndex

    g = GravityIndex("w", **kw)
    g.nodes = [{"id": i, "community": i % 7} for i in range(n)]
    g.communities = {i: i % 7 for i in range(n)}
    return g


def test_layout_large_graph_is_anchored_one_pass_and_fast():
    import time as _t

    g = _gravity(200_000, exact_max=3000)
    t0 = _t.monotonic()
    g._anchor_layout()
    assert _t.monotonic() - t0 < 30  # the pairwise layout would need ~4e10 comparisons a pass here
    assert len(g.positions) == 200_000
    assert all(-100 <= x <= 100 for p in list(g.positions.values())[:1000] for x in p)
    # deterministic across processes (crc32, not hash())
    g2 = _gravity(10, exact_max=3000)
    g2._anchor_layout()
    g3 = _gravity(10, exact_max=3000)
    g3._anchor_layout()
    assert g2.positions == g3.positions


def test_layout_run_chooses_anchored_above_exact_max():
    import asyncio as _a

    g = _gravity(0, exact_max=5)
    progress = []
    g.on_progress = progress.append
    with patch.object(g, "_count_nodes", return_value=6), \
         patch.object(g, "_load_nodes_only", side_effect=lambda: g.nodes.extend({"id": i, "community": 0} for i in range(6))), \
         patch.object(g, "load_graph") as full_load, \
         patch.object(g, "_compute_forces") as exact, \
         patch.object(g, "_save_layout_sync"):
        res = _a.run(g.run())
    assert res["mode"] == "anchored" and not exact.called and not full_load.called
    assert progress[0] == "layout: 6 nodes (anchored)"
    assert len(g.positions) == 6


def test_layout_exact_stops_at_budget_and_reports_passes():
    import time as _t

    g = _gravity(2500, exact_max=3000, budget_s=0.5)
    for i in range(2500):
        g.positions[i] = [float(i % 50), float(i % 30), float(i % 20)]
    progress = []
    g.on_progress = progress.append
    t0 = _t.monotonic()
    g._compute_forces()
    assert _t.monotonic() - t0 < 10
    assert progress and progress[0] == "layout: pass 1/25"


def test_layout_progress_reaches_the_scan_task():
    import inspect
    from benny.graph import clustering_service

    assert "GravityIndex(workspace, on_progress=on_progress)" in inspect.getsource(clustering_service)


# ── F6i safe correlation: streamed join, bounded write transactions ──────────


def test_safe_pairs_match_names_case_insensitively_only():
    from benny.synthesis.correlation import _safe_pairs

    concepts = [{"id": 1, "name": "TaskManager"}, {"id": 2, "name": "graph"}, {"id": 3, "name": None}]
    symbols = [{"id": 10, "name": "taskmanager"}, {"id": 11, "name": "Graph"}, {"id": 12, "name": "other"}]
    assert _safe_pairs(concepts, symbols) == [{"c": 1, "s": 10}, {"c": 2, "s": 11}]


def test_safe_links_write_in_bounded_transactions():
    from benny.synthesis import correlation as corr

    concepts = [{"id": i, "name": f"n{i}"} for i in range(4500)]
    symbols = [{"id": 100000 + i, "name": f"N{i}"} for i in range(4500)]
    rsess = MagicMock()
    no_scan = MagicMock()
    no_scan.single.return_value = None  # no CodeScan: unscoped
    rsess.run.side_effect = [concepts, no_scan, symbols]
    rctx = MagicMock()
    rctx.__enter__.return_value = rsess
    wsess = MagicMock()
    wsess.run.return_value.single.side_effect = lambda: {"links": 0}
    wctx = MagicMock()
    wctx.__enter__.return_value = wsess
    with patch.object(corr, "read_session", return_value=rctx), patch.object(corr, "write_session", return_value=wctx):
        corr._safe_links_batched("w", ["Function"])
    sizes = [len(c.kwargs["rows"]) for c in wsess.run.call_args_list]
    assert sizes == [2000, 2000, 500]


def test_safe_correlation_has_no_cartesian_query():
    import inspect
    from benny.synthesis import correlation as corr

    src = inspect.getsource(corr.run_safe_correlation) + corr._SAFE_WRITE
    assert "MATCH (s:CodeEntity {{workspace: $workspace}})\n    WHERE" not in src
    assert "UNWIND $rows AS row" in corr._SAFE_WRITE


def test_safe_correlation_uses_the_batched_path_and_returns_its_count():
    import asyncio as _a
    from benny.synthesis import correlation as corr

    with patch.object(corr, "_adapter_info", return_value=(["Function"], "property-based")), \
         patch.object(corr, "_safe_links_batched", return_value=42) as batched:
        assert _a.run(corr.run_safe_correlation("w")) == 42
    batched.assert_called_once_with("w", ["Function"])


# ── F6j correlation: newest snapshot only, cache keyed by the embedded text, progress ──


def _rows(*dicts):
    return [d for d in dicts]


def test_symbol_without_summary_is_found_in_the_cache_again():
    # replay: correlation embeds 'name: ' for a summary-less symbol; the old lookup keyed it 'name'
    from benny.synthesis import engine

    sess = MagicMock()
    sess.run.side_effect = [
        _rows(),  # Concept chunk
        _rows({"name": "TaskManager", "summary": None, "embedding": [0.1, 0.2]}),  # CodeEntity chunk
    ]
    ctx = MagicMock()
    ctx.__enter__.return_value = sess
    with patch("benny.core.graph_db.read_session", return_value=ctx), patch.object(engine, "_ensure_name_indexes"):
        got = engine._embedding_cache_lookup("w", ["TaskManager: "])
    assert got == {"TaskManager: ": [0.1, 0.2]}
    q = sess.run.call_args_list[1].args[0]
    assert "MATCH (n:CodeEntity {workspace: $ws})" in q  # labelled, not a whole-workspace scan


def test_cache_lookup_is_chunked_and_labelled():
    from benny.synthesis import engine

    sess = MagicMock()
    sess.run.return_value = []
    ctx = MagicMock()
    ctx.__enter__.return_value = sess
    texts = [f"c{i}" for i in range(4500)] + [f"s{i}: " for i in range(2500)]
    with patch("benny.core.graph_db.read_session", return_value=ctx), patch.object(engine, "_ensure_name_indexes"):
        engine._embedding_cache_lookup("w", texts)
    sizes = [len(c.kwargs["names"]) for c in sess.run.call_args_list]
    assert max(sizes) <= 2000 and len(sizes) == 4 + 2  # 7000 texts, 2500 symbol names
    assert all(":" in c.args[0].split("{")[0] or "MATCH (n:" in c.args[0] for c in sess.run.call_args_list)


def test_save_matches_a_summaryless_symbol_and_is_labelled():
    from benny.synthesis import engine

    sess = MagicMock()
    ctx = MagicMock()
    ctx.__enter__.return_value = sess
    with patch("benny.core.graph_db.write_session", return_value=ctx):
        engine._save_embedding_sync("w", "TaskManager: ", [0.5])
    queries = [c.args[0] for c in sess.run.call_args_list]
    assert all("MATCH (n {" not in q for q in queries)
    sym = sess.run.call_args_list[1]
    assert "coalesce(n.summary, '') = $summary" in sym.args[0]
    assert sym.kwargs["name"] == "TaskManager" and sym.kwargs["summary"] == ""


def test_each_distinct_text_is_embedded_once():
    import asyncio as _a
    from benny.synthesis import engine

    seen = []

    async def fake_missing(results, missing, *a, **k):
        seen.extend(missing)
        return results

    with patch.object(engine, "_embed_missing", side_effect=fake_missing):
        _a.run(engine.batch_embed_concepts(["a: ", "a: ", "b: "], workspace=None))
    assert seen == ["a: ", "b: "]


def test_correlation_reads_only_the_newest_snapshot():
    import os
    from benny.synthesis import correlation as corr

    sess = MagicMock()
    sess.run.return_value.single.return_value = {"id": "snap-new"}
    clause, params = corr._symbol_scope(sess, "w")
    assert clause == " AND s.snapshot_id = $snap" and params == {"snap": "snap-new"}
    with patch.dict(os.environ, {"BENNY_CORRELATE_ALL_SNAPSHOTS": "1"}):
        assert corr._symbol_scope(sess, "w") == ("", {})


def test_aggressive_correlation_reports_embedding_progress():
    import asyncio as _a
    from benny.synthesis import correlation as corr

    calls = []

    async def fake_embed(texts, provider="local", workspace=None, event_callback=None):
        from types import SimpleNamespace as NS

        for i in range(1, 401):
            await event_callback(NS(data={"current": i, "total": 400}))
        return {}

    progress = []
    with patch.object(corr, "_fetch_inputs", return_value=(["Function"], [{"name": "a", "id": 1}], [{"name": "b", "summary": None, "id": 2, "type": "Function"}])), \
         patch("benny.synthesis.engine.batch_embed_concepts", side_effect=fake_embed), \
         patch.object(corr, "_top_k_hits", return_value=([], False)):
        _a.run(corr.run_aggressive_correlation("w", on_progress=progress.append))
    assert "concepts: embedded 200/400" in progress and "symbols: embedded 400/400" in progress


# ── F6k: enrich merge must repoint links that carry no predicate ─────────────
# C2 resume #7 stopped at enrich: the private YouTube workspace links its concepts
# to same-named concepts elsewhere with RELATES_TO {via:'name-match'} (no predicate).
# The merge stage re-created every RELATES_TO keyed on r.predicate -> Neo4j refuses
# to MERGE on a null property. Each link shape is now repointed by its own key.

import re as _re

from benny.graph import graph_enrichment as _ge


def _call_blocks(q):
    return _re.findall(r"CALL \{(.*?)\n\}", q, flags=_re.S)


def test_predicate_keyed_merges_only_see_links_that_have_a_predicate():
    blocks = [b for b in _call_blocks(_ge.MERGE_VARIANT_QUERY) if "predicate: r.predicate" in b]
    assert len(blocks) == 2  # outgoing + incoming
    for b in blocks:
        assert "r.predicate IS NOT NULL" in b


def test_links_without_a_predicate_are_repointed_both_ways_by_via():
    blocks = [b for b in _call_blocks(_ge.MERGE_VARIANT_QUERY) if "r.predicate IS NULL" in b]
    assert len(blocks) == 2
    assert any("MATCH (v)-[r:RELATES_TO]->(o)" in b and "MERGE (c)-[nr:RELATES_TO {via:" in b for b in blocks)
    assert any("MATCH (o)-[r:RELATES_TO]->(v)" in b and "MERGE (o)-[nr:RELATES_TO {via:" in b for b in blocks)
    for b in blocks:
        assert "ON CREATE SET nr += properties(r)" in b


def test_stage_merge_runs_the_null_safe_query():
    import numpy as np

    concepts = [
        {"id": 1, "name": "graph enrichment", "sources": ["a", "b"], "_vec": np.array([1.0, 0.0])},
        {"id": 2, "name": "graph enrichments", "sources": ["a"], "_vec": np.array([1.0, 0.0])},
    ]
    session = MagicMock()
    cm = MagicMock()
    cm.__enter__.return_value = session
    with patch.object(_ge, "write_session", return_value=cm), \
         patch.object(_ge, "_token_set", side_effect=lambda n: {"graph", "enrichment"}):
        res = asyncio.run(_ge.stage_merge("ws", concepts, dry_run=False))
    assert res["merged_away"] == 1
    first = session.run.call_args_list[0]
    assert first.args[0] == _ge.MERGE_VARIANT_QUERY
    assert first.kwargs == {"cid": 1, "vid": 2}
