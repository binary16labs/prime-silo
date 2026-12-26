"""T-050 (C2, 2026-12-20): the code phase re-ingested every unchanged card and was killed.

C2's `code` phase ran the whole `benny enrich` plan, so rag_ingest posted no file list and the
server cleared and re-embedded all 447 cards (about 2.5 h) that the graph phase had indexed an
hour earlier. F1 has two halves, both replayed here:
  * the caller can name tasks NOT to run (--skip-tasks); they satisfy dependents but are
    recorded as skipped_by_caller, never as done;
  * the ingest route skips a file whose exact content (sha256) is already indexed.
"""

import hashlib
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import benny_cli
from benny.api import rag_routes
from benny.api.server import app

KNOWN = ["pdf_extract", "code_scan", "rag_ingest", "deep_synthesis",
         "semantic_correlate", "validate_enrichment", "generate_report"]
CODE_PHASE_SKIP = "pdf_extract,rag_ingest,deep_synthesis"  # scripts/longview/lib/code_phase.mjs


# ── --skip-tasks parsing ─────────────────────────────────────────────────────

def test_parse_skip_tasks_empty_is_nothing():
    assert benny_cli._parse_skip_tasks(None, KNOWN) == set()
    assert benny_cli._parse_skip_tasks("", KNOWN) == set()


def test_parse_skip_tasks_code_phase_list():
    assert benny_cli._parse_skip_tasks(CODE_PHASE_SKIP, KNOWN) == {"pdf_extract", "rag_ingest", "deep_synthesis"}


def test_parse_skip_tasks_unknown_is_an_error_not_a_noop():
    # a typo must not silently run the 2.5 h ingest again
    with pytest.raises(ValueError, match="rag_ingset"):
        benny_cli._parse_skip_tasks("rag_ingset", KNOWN)


# ── wave split ───────────────────────────────────────────────────────────────

def _split(wave, skip=(), prior=None, always=("generate_report",)):
    return benny_cli._split_wave(
        wave, prior or {}, set(skip), {"done", "completed", "completed_after_timeout", "reused"}, set(always)
    )


def test_replay_c2_code_phase_never_executes_ingest():
    skip = benny_cli._parse_skip_tasks(CODE_PHASE_SKIP, KNOWN)
    executed = []
    for wave in (["pdf_extract", "code_scan"], ["rag_ingest"], ["deep_synthesis"],
                 ["semantic_correlate"], ["validate_enrichment", "generate_report"]):
        to_exec, reused, skipped = _split(wave, skip)
        executed += to_exec
        for tid in skipped:
            assert reused[tid]["status"] == "skipped_by_caller"
    assert executed == ["code_scan", "semantic_correlate", "validate_enrichment", "generate_report"]


def test_skip_wins_over_a_prior_result_and_is_not_called_done():
    prior = {"rag_ingest": {"status": "done", "result": {"rag_chunks": 9}}}
    to_exec, reused, skipped = _split(["rag_ingest"], {"rag_ingest"}, prior)
    assert to_exec == [] and skipped == {"rag_ingest"}
    assert reused["rag_ingest"]["status"] == "skipped_by_caller"


def test_resume_reuse_unchanged_without_skip():
    prior = {"rag_ingest": {"status": "done", "result": {"rag_chunks": 9}}}
    to_exec, reused, skipped = _split(["rag_ingest", "generate_report"], (), prior)
    assert to_exec == ["generate_report"] and skipped == set()
    assert reused["rag_ingest"] == {"rag_chunks": 9}


def test_cli_accepts_the_flag():
    # the real parser, so a removed or renamed flag fails here, not 9 h into a run
    args = benny_cli.build_parser().parse_args(["enrich", "--workspace", "w", "--skip-tasks", CODE_PHASE_SKIP, "--run"])
    assert args.skip_tasks == CODE_PHASE_SKIP


# ── idempotent ingest ────────────────────────────────────────────────────────

def _sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


MODEL = "lmstudio/nomic-test"


def _collection(index):
    """index: {source: sha or None}; None = chunks exist but were written before the fix."""
    col = MagicMock()

    def get(where=None, limit=None, include=None):
        src = (where or {}).get("source")
        if src not in index:
            return {"metadatas": []}
        meta = {"source": src, "chunk_index": 0}
        if index[src]:
            meta["content_sha256"] = index[src]
            meta["embed_model"] = MODEL  # F1b: chunks carry the model that embedded them
        return {"metadatas": [meta]}

    col.get.side_effect = get
    col.count.return_value = len(index)
    return col


def test_unchanged_in_index_truth_table():
    col = _collection({"a.md": _sha("A"), "old.md": None})
    assert rag_routes.unchanged_in_index(col, "a.md", _sha("A"), MODEL) is True
    assert rag_routes.unchanged_in_index(col, "a.md", _sha("A2"), MODEL) is False   # content changed
    assert rag_routes.unchanged_in_index(col, "old.md", _sha("X"), MODEL) is False  # pre-fix chunk: re-embed once
    assert rag_routes.unchanged_in_index(col, "new.md", _sha("N"), MODEL) is False  # never indexed
    assert rag_routes.unchanged_in_index(col, "a.md", "", MODEL) is False           # unreadable file
    boom = MagicMock()
    boom.get.side_effect = RuntimeError("chroma down")
    assert rag_routes.unchanged_in_index(boom, "a.md", _sha("A"), MODEL) is False   # error = re-ingest, never a silent skip


@pytest.fixture
def ws(tmp_path):
    with patch("benny.api.rag_routes.get_workspace_path") as m1, \
         patch("benny.core.workspace.get_workspace_path") as m2:
        # honour the subdir like the real get_workspace_path: F1 hashes the real file bytes
        resolve = lambda ws_id="default", subdir="": tmp_path / subdir if subdir else tmp_path
        m1.side_effect = resolve
        m2.side_effect = resolve
        (tmp_path / "data_in").mkdir()
        yield tmp_path


@pytest.fixture
def tm():
    with patch("benny.api.rag_routes.task_manager") as mock:
        mock.create_task.side_effect = lambda ws, type, task_id=None: MagicMock(id=task_id or "t")
        yield mock


def _ingest(ws, files, index, **body):
    for name, text in files.items():
        (ws / "data_in" / name).write_bytes(text.encode("utf-8"))  # bytes: write_text adds CRLF on Windows
    col = _collection(index)
    client = MagicMock()
    client.get_or_create_collection.return_value = col
    with patch("benny.api.rag_routes.get_chromadb_client", return_value=client), \
         patch("benny.api.rag_routes.get_knowledge_collection", return_value=col), \
         patch("benny.api.rag_routes.heal_collection_dimension", side_effect=lambda c, coll, n, v: coll), \
         patch("benny.api.rag_routes.extract_structured_text", side_effect=lambda p: p.read_text(encoding="utf-8")) as ex, \
         patch("benny.core.embeddings.get_embedding_sync", return_value=[0.1] * 768), \
         patch("benny.core.embeddings.current_embedding_model_id", return_value=MODEL):
        r = TestClient(app).post("/api/rag/ingest", json={"workspace": "w", "files": sorted(files), **body})
    assert r.status_code == 200, r.text
    source_deletes = [c for c in col.delete.call_args_list if "where" in c.kwargs]
    return r.json(), ex, source_deletes, col


def test_replay_c2_unchanged_cards_are_not_reembedded(ws, tm):
    cards = {f"longview_card_{i:02d}.md": f"# card {i}\n\nbody {i}" for i in range(5)}
    index = {n: _sha(t) for n, t in cards.items()}
    body, ex, deletes, col = _ingest(ws, cards, index)
    assert body["unchanged_files"] == 5
    assert body["indexed_files"] == 5 and body["status"] == "completed"
    assert ex.call_count == 0 and deletes == [] and col.add.call_count == 0


def test_one_changed_card_is_reembedded_with_its_sha(ws, tm):
    cards = {"a.md": "# A\n\nnew text", "b.md": "# B\n\nsame"}
    index = {"a.md": _sha("# A\n\nold text"), "b.md": _sha("# B\n\nsame")}
    body, ex, deletes, col = _ingest(ws, cards, index)
    assert body["unchanged_files"] == 1
    assert ex.call_count == 1 and len(deletes) == 1
    metas = [m for c in col.add.call_args_list for m in c.kwargs["metadatas"]]
    assert metas and all(m["content_sha256"] == _sha("# A\n\nnew text") for m in metas)


def test_force_reembeds_everything(ws, tm):
    cards = {"a.md": "# A", "b.md": "# B"}
    body, ex, deletes, _ = _ingest(ws, cards, {n: _sha(t) for n, t in cards.items()}, force=True)
    assert body["unchanged_files"] == 0 and ex.call_count == 2 and len(deletes) == 2
