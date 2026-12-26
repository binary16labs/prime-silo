"""T-050 F3 (RC3): /rag/ingest must not block the server's event loop.

12-20: the ingest route ran extraction, hashing and Chroma writes on the event loop, so
/api/health, /api/tasks and /rag/ingest/cancel could not answer for hours; the pipeline called a
busy Benny DOWN. F3 moves that work to worker threads and adds `background: true` (202 + task id
at once; the client follows /api/tasks), so no long HTTP request is held open.
"""

import asyncio
import time
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from fastapi import BackgroundTasks

from benny.api import rag_routes
from benny.api.server import app

SLOW_S = 1.2  # each file's extraction takes this long (blocking, like Docling)


@pytest.fixture
def slow_ingest(tmp_path):
    data_in = tmp_path / "data_in"
    data_in.mkdir()
    for name in ("a.md", "b.md"):
        (data_in / name).write_text(f"card {name}", encoding="utf-8")

    def slow_extract(_path):
        time.sleep(SLOW_S)  # blocking on purpose: the replay of the 12-20 shape
        return "hello world"

    mock_client = MagicMock()
    collection = MagicMock()
    collection.count.return_value = 2
    collection.get.return_value = {"metadatas": [], "ids": []}
    mock_client.get_or_create_collection.return_value = collection
    with patch("benny.api.rag_routes.get_workspace_path", return_value=tmp_path), patch(
        "benny.core.workspace.get_workspace_path", return_value=tmp_path
    ), patch("benny.api.rag_routes.get_chromadb_client", return_value=mock_client), patch(
        "benny.api.rag_routes.extract_structured_text", side_effect=slow_extract
    ), patch(
        "benny.core.embeddings.get_embedding_sync", return_value=[0.1] * 768
    ):
        yield collection


def test_replay_12_20_event_loop_never_stalls_during_ingest(slow_ingest):
    """NEG: during a 2-file ingest (2 x 1.2 s blocking extraction) the event loop keeps ticking.

    A heartbeat ticks every 50 ms for the whole ingest; the longest gap between ticks is how long
    any other request (health, tasks, cancel) would have waited. Blocking extraction = >= 1.2 s.
    """

    async def run():
        gaps = []
        stop = asyncio.Event()

        async def heartbeat():
            last = time.monotonic()
            while not stop.is_set():
                await asyncio.sleep(0.05)
                now = time.monotonic()
                gaps.append(now - last)
                last = now

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://benny") as c:
            beat = asyncio.create_task(heartbeat())
            done = await c.post(
                "/api/rag/ingest", json={"workspace": "default", "files": ["a.md", "b.md"]}
            )
            stop.set()
            await beat
            return max(gaps or [0.0]), done

    worst, done = asyncio.run(run())
    assert done.status_code == 200, done.text
    assert done.json()["indexed_files"] == 2
    assert worst < 0.6, f"event loop stalled {worst:.2f}s: the ingest is blocking the server"


def test_background_returns_202_before_any_ingest_work():
    """The 202 path registers the task, replies at once, and runs the ingest only afterwards."""
    req = rag_routes.IngestRequest(workspace="default", run_id="run-f3", background=True)
    bt = BackgroundTasks()
    with patch("benny.api.rag_routes.task_manager") as tm, patch(
        "benny.api.rag_routes._ingest_run", new=AsyncMock(return_value={"status": "completed"})
    ) as body:
        resp = asyncio.run(rag_routes.ingest_files(req, bt))
        assert resp.status_code == 202
        assert b'"task_id":"run-f3"' in resp.body
        tm.create_task.assert_called_once_with("default", "rag_ingest", task_id="run-f3")
        body.assert_not_awaited()  # nothing ran inside the request
        assert len(bt.tasks) == 1
        asyncio.run(bt())
        body.assert_awaited_once_with(req, "run-f3")


def test_without_background_the_old_contract_holds():
    """Callers that don't ask for background still get the full result in the response."""
    req = rag_routes.IngestRequest(workspace="default", run_id="run-sync")
    bt = BackgroundTasks()
    with patch("benny.api.rag_routes.task_manager"), patch(
        "benny.api.rag_routes._ingest_run", new=AsyncMock(return_value={"status": "completed"})
    ):
        out = asyncio.run(rag_routes.ingest_files(req, bt))
    assert out == {"status": "completed"} and not bt.tasks


def test_background_failure_stays_on_the_task_and_never_kills_the_server():
    req = rag_routes.IngestRequest(workspace="default", run_id="run-bad", background=True)
    with patch(
        "benny.api.rag_routes._ingest_run", new=AsyncMock(side_effect=RuntimeError("boom"))
    ):
        asyncio.run(rag_routes._ingest_run_background(req, "run-bad"))  # must not raise
