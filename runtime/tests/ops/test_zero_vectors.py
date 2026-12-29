"""T-080 A3: the blank-vector count is right, and a check that could not run is never a pass."""

import importlib.util
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts" / "longview"))
spec = importlib.util.spec_from_file_location("zero_vectors", ROOT / "scripts/longview/zero_vectors.py")
zv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(zv)


class _Col:
    def __init__(self, vectors, reported=None):
        self.v, self.reported = vectors, reported

    def count(self):
        return self.reported if self.reported is not None else len(self.v)

    def get(self, limit, offset, include):
        part = self.v[offset : offset + limit]
        return {
            "ids": [str(offset + i) for i in range(len(part))],
            "embeddings": part,
            "metadatas": [{"source": f"f{(offset + i) // 2}"} for i in range(len(part))],
        }


def _run(monkeypatch, capsys, col, nodes=None, exists=True):
    class _P:
        def exists(self):
            return exists

    monkeypatch.setattr(zv.mg, "get_workspace_path", lambda *_: _P())
    monkeypatch.setattr(zv.mg, "get_chromadb_client", lambda *_: None)
    monkeypatch.setattr(zv.mg, "get_knowledge_collection", lambda *_: col)
    monkeypatch.setattr(zv, "count_nodes", lambda ws: nodes or {"checked": 1, "blank": 0})
    monkeypatch.setattr(sys, "argv", ["zero_vectors.py", "--workspace", "w"])
    code = zv.main()
    return code, json.loads(capsys.readouterr().out.strip().splitlines()[-1])


def test_blank_vectors_are_counted_across_batches(monkeypatch, capsys):
    vectors = [[0.1, 0.0]] * 1201
    vectors[3] = vectors[2] = [0.0, 0.0]
    vectors[1200] = [0.0, 0.0]
    code, out = _run(monkeypatch, capsys, _Col(vectors))
    assert code == 1 and out["ok"] is False
    assert out["chunks"] == {"checked": 1201, "expected": 1201, "blank": 3, "files": 2}


def test_clean_store_passes_and_blank_nodes_do_not(monkeypatch, capsys):
    assert _run(monkeypatch, capsys, _Col([[0.1]]))[0] == 0
    assert _run(monkeypatch, capsys, _Col([[0.1]]), nodes={"checked": 5, "blank": 1})[0] == 1


@pytest.mark.parametrize("kw", [{"exists": False}, {"col": _Col([[0.1]], reported=9)}])
def test_a_check_that_could_not_run_is_not_a_pass(monkeypatch, capsys, kw):
    code, out = _run(monkeypatch, capsys, kw.pop("col", _Col([[0.1]])), **kw)
    assert code == 2 and out["ok"] is False and out["errors"]
