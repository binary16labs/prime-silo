"""T-033 (C1-08): a client timeout is not a server failure.

C1, 2026-11-22: the code phase POSTed /api/rag/ingest (synchronous), the client read timeout
(30 min) fired while the 410-card ingest ran for ~3 h, the fallback looked once, saw "running",
and failed the phase. The server finished 410/410. _await_server_task follows the task to its end
and still fails a task that is dead, missing, stalled or over its cap.
"""

import asyncio

import pytest

import benny_cli


class _Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def _drive(states, **kw):
    """Feed task states one per poll; virtual time advances by poll_s each sleep."""
    clock = _Clock()
    seq = list(states)
    polls = {"n": 0}

    async def get_task():
        polls["n"] += 1
        return seq.pop(0) if len(seq) > 1 else seq[0]

    async def sleep(s):
        clock.t += s

    out = asyncio.run(benny_cli._await_server_task(get_task, "t1", sleep=sleep, clock=clock, poll_s=60, **kw))
    return out, polls["n"], clock.t


def _running(step):
    return (200, {"status": "running", "progress": step, "current_step": step, "total_steps": 410, "updated_at": f"u{step}"})


def test_c1_replay_three_hour_ingest_completes():
    states = [_running(i) for i in range(0, 410, 3)] + [(200, {"status": "completed", "total_steps": 410})]
    td, polls, waited = _drive(states, stall_s=1200, cap_s=6 * 3600)
    assert td["status"] == "completed"
    assert waited >= 2 * 3600, "it waited out the long ingest instead of failing at the first look"


def test_partial_completion_is_returned_not_hidden():
    td, _, _ = _drive([_running(1), (200, {"status": "completed_with_errors", "message": "3 files failed"})])
    assert td["status"] == "completed_with_errors"


@pytest.mark.parametrize("status", ["failed", "cancelled"])
def test_dead_server_task_fails(status):
    with pytest.raises(RuntimeError, match=status):
        _drive([_running(1), (200, {"status": status, "message": "boom"})])


def test_missing_task_fails_at_once():
    with pytest.raises(RuntimeError, match="not found"):
        _drive([(404, None)])


def test_stalled_task_fails_after_stall_window():
    with pytest.raises(RuntimeError, match="no progress for"):
        _drive([_running(5)], stall_s=600, cap_s=10 * 3600)


def test_unreachable_server_counts_as_no_progress():
    with pytest.raises(RuntimeError, match="no progress"):
        _drive([_running(5), (0, {"status": "unreachable"})], stall_s=600, cap_s=10 * 3600)


def test_moving_task_still_ends_at_the_cap():
    with pytest.raises(RuntimeError, match="cap"):
        _drive([_running(i) for i in range(10_000)], stall_s=600, cap_s=3600)


# ── verifier send-back 2026-11-29 (optimus) ──

def test_flapping_unreachable_never_resets_the_stall_clock():
    """A wedged task behind a flapping server: running(5) x9, unreachable, repeat. Must stall."""
    flap = ([_running(5)] * 9 + [(0, {"status": "unreachable"})]) * 10
    with pytest.raises(RuntimeError, match="no progress for 600 s"):
        _drive(flap, stall_s=600, cap_s=3600)


def test_unreachable_stalls_exactly_on_the_window():
    with pytest.raises(RuntimeError, match="no progress for 600 s"):
        _drive([_running(5), (0, {"status": "unreachable"})], stall_s=600, cap_s=10 * 3600)


@pytest.mark.parametrize("code", [500, 502, 503])
def test_transient_5xx_is_no_movement_not_missing(code):
    td, _, _ = _drive([_running(1), (code, None), (code, None), _running(2), (200, {"status": "completed"})], stall_s=600, cap_s=3600)
    assert td["status"] == "completed"


def test_5xx_forever_still_stalls():
    with pytest.raises(RuntimeError, match=r"server unreachable \(HTTP 503\)"):
        _drive([_running(1), (503, None)], stall_s=600, cap_s=3600)


def test_200_without_a_body_is_missing():
    with pytest.raises(RuntimeError, match="not found"):
        _drive([(200, None)])
