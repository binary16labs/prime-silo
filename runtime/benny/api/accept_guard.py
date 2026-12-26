"""Keep the API listening when an accept fails on Windows (T-050 F6a).

On Windows the asyncio Proactor loop closes the *listening* socket when one
pending accept fails with OSError (see Lib/asyncio/proactor_events.py,
``_start_serving.loop``: "Accept failed on a socket" -> ``sock.close()``).
A burst of client-side resets (WinError 10054) can make the pending accept
fail with WinError 64 ("The specified network name is no longer available").
The process then keeps running but never accepts again: a deaf server. That is
what stopped C2 on 2026-12-21 (Benny alive, port 8005 gone, 90-minute wait).

The guard wraps the proactor's ``accept`` so a transient per-connection error
re-arms the accept instead of reaching ``_start_serving``. The failed
connection is lost (it was already reset by the client); the listener lives.
"""

from __future__ import annotations

import asyncio
import logging
import sys
from typing import Any, Callable, Dict

logger = logging.getLogger(__name__)

# Per-connection failures: the client went away; the listening socket is fine.
#   64    ERROR_NETNAME_DELETED   "The specified network name is no longer available"
#   1236  ERROR_CONNECTION_ABORTED
#   10053 WSAECONNABORTED, 10054 WSAECONNRESET
TRANSIENT_WINERRORS = frozenset({64, 1236, 10053, 10054})

stats: Dict[str, int] = {"rearmed": 0}


def is_transient_accept_error(exc: BaseException) -> bool:
    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError)):
        return True
    return isinstance(exc, OSError) and getattr(exc, "winerror", None) in TRANSIENT_WINERRORS


def guard_accept(loop: Any, accept: Callable[[Any], "asyncio.Future"]) -> Callable[[Any], "asyncio.Future"]:
    """Return an ``accept(listener)`` that retries transient failures.

    ``accept`` is the proactor's original method; it returns a future that
    resolves to ``(conn, addr)``. The returned future resolves the same way,
    but a transient error re-issues the accept on the same listener. Cancelling
    the returned future cancels the in-flight accept (server shutdown path).
    """

    def guarded(listener: Any) -> "asyncio.Future":
        outer = loop.create_future()
        current: Dict[str, Any] = {"inner": None}

        def attempt() -> None:
            if outer.done():
                return
            try:
                inner = accept(listener)
            except OSError as exc:
                if is_transient_accept_error(exc) and listener.fileno() != -1:
                    stats["rearmed"] += 1
                    loop.call_soon(attempt)
                else:
                    outer.set_exception(exc)
                return
            current["inner"] = inner
            inner.add_done_callback(done)

        def done(inner: "asyncio.Future") -> None:
            if outer.done():
                return
            if inner.cancelled():
                outer.cancel()
                return
            exc = inner.exception()
            if exc is None:
                outer.set_result(inner.result())
            elif is_transient_accept_error(exc) and listener.fileno() != -1:
                stats["rearmed"] += 1
                logger.warning(
                    "accept failed (%s); listener kept open, accept re-armed (T-050 F6a)", exc
                )
                loop.call_soon(attempt)
            else:
                outer.set_exception(exc)

        def on_outer_done(fut: "asyncio.Future") -> None:
            inner = current["inner"]
            if fut.cancelled() and inner is not None and not inner.done():
                inner.cancel()

        outer.add_done_callback(on_outer_done)
        attempt()
        return outer

    guarded.__t050_accept_guard__ = True  # type: ignore[attr-defined]
    return guarded


def install_accept_guard(loop: Any = None) -> bool:
    """Install the guard on a Windows Proactor loop. Returns True if installed.

    Safe to call more than once; a no-op on other platforms and loop types.
    Must run before the server starts accepting, or on the next accept cycle
    (each cycle looks up ``loop._proactor.accept`` afresh).
    """
    loop = loop or asyncio.get_event_loop()
    proactor = getattr(loop, "_proactor", None)
    if sys.platform != "win32" or proactor is None:
        return False
    current = getattr(proactor, "accept", None)
    if current is None or getattr(current, "__t050_accept_guard__", False):
        return bool(current)
    proactor.accept = guard_accept(loop, current)
    return True
