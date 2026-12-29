"""T-073: C5 stopped twice on faults that were not failures (2026-12-28).

1. The code scan had finished, but the node count after it (a 28 MB answer) took longer than 60 s.
2. One dropped LM Studio call (HTTP 400 "Channel Error") ended the whole SAD.
"""

import asyncio
import sys
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / "scripts")]

import benny_cli  # noqa: E402
import togaf_epic_v3 as v3  # noqa: E402

URL = "http://x/v1/chat/completions"


def _scan(graph):
    seen = {}

    def handler(request):
        if request.url.path == "/api/graph/code":
            seen["read_timeout"] = request.extensions["timeout"]["read"]
            return graph(request)
        return httpx.Response(200, json={"status": "completed", "message": "code graph ready"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            return await benny_cli._wait_code_scan(c, "http://x", {}, "w", "scan1", poll_s=0)

    return go, seen


def test_slow_node_count_does_not_fail_a_finished_scan():
    def slow(request):
        raise httpx.ReadTimeout("", request=request)

    go, seen = _scan(slow)
    out = asyncio.run(go())
    assert out["status"] == "complete" and "code_nodes" not in out
    assert seen["read_timeout"] >= 300


def test_unreadable_graph_still_fails():
    go, _ = _scan(lambda request: httpx.Response(500, json={"detail": "boom"}))
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(go())


def test_a_slow_status_check_is_no_progress_not_a_crash():
    def slow(request):
        raise httpx.ReadTimeout("", request=request)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(slow)) as c:
            return await benny_cli._task_getter(c, "http://x", {}, "scan1")()

    assert asyncio.run(go()) == (0, {"status": "unreachable"})


def _post(monkeypatch, answers):
    calls, waits = [], []

    def post(url, json, timeout):
        a = answers[min(len(calls), len(answers) - 1)]
        calls.append(json)
        if isinstance(a, Exception):
            raise a
        return httpx.Response(a[0], text=a[1], request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr("time.sleep", waits.append)
    return calls, waits


DROP = (400, '{"error":"Error: Channel Error"}')
OK = (200, '{"choices":[{"message":{"content":"written"}}]}')


@pytest.mark.parametrize("first", [DROP, (503, "busy"), httpx.ReadError("reset")])
def test_a_dropped_call_is_retried_with_the_same_request(monkeypatch, first):
    calls, waits = _post(monkeypatch, [first, OK])
    monkeypatch.setenv("BENNY_LMSTUDIO_ENDPOINTS", "http://x/v1")
    assert v3.llm("p") == "written"
    assert len(calls) == 2 and calls[0] == calls[1] and waits == [15]


def test_a_bad_request_is_never_retried(monkeypatch):
    calls, waits = _post(monkeypatch, [(400, '{"error":"context length exceeded"}')])
    with pytest.raises(httpx.HTTPStatusError):
        v3._post_with_retry(URL, {})
    assert len(calls) == 1 and waits == []


@pytest.mark.parametrize("fault,exc", [(DROP, httpx.HTTPStatusError), (httpx.ReadError("x"), httpx.ReadError)])
def test_a_dead_engine_still_fails_after_the_last_retry(monkeypatch, fault, exc):
    calls, waits = _post(monkeypatch, [fault])
    with pytest.raises(exc):
        v3._post_with_retry(URL, {})
    assert len(calls) == 4 and waits == list(v3.LLM_RETRY_WAITS_S)
