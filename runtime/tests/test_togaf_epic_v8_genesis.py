"""T-055b: genesis -> now lineage from git alone. Real git, temp repos, no network, no LLM.

    python runtime/tests/test_togaf_epic_v8_genesis.py
"""

import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
import togaf_epic_v8_genesis as gen  # noqa: E402

SPANS = [("ERA-1", dt.date(2025, 12, 6), dt.date(2025, 12, 21)), ("ERA-5", dt.date(2026, 11, 1), dt.date(2026, 11, 22))]
BODY = lambda name: (f"# {name}\n" + "x = 1  # carried code\n" * 20)  # noqa: E731  (> MIN_BLOB_BYTES)


def git(cwd, *a, date=None):
    env = {**os.environ, "GIT_AUTHOR_NAME": "Owner", "GIT_AUTHOR_EMAIL": "secret-owner@example.invalid",
           "GIT_COMMITTER_NAME": "Owner", "GIT_COMMITTER_EMAIL": "secret-owner@example.invalid"}
    if date:
        env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = date
    subprocess.run(["git", *a], cwd=cwd, env=env, check=True, capture_output=True)


def repo(root: Path, name: str, files: dict, date: str) -> Path:
    p = root / name
    p.mkdir()
    git(p, "init", "-q")
    for rel, text in files.items():
        f = p / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text, encoding="utf-8", newline="\n")
    git(p, "add", "-A")
    git(p, "commit", "-q", "-m", f"SECRET-MESSAGE {name}", date=date)
    return p


def world(tmp: Path):
    a = repo(tmp, "alpha", {"a1.py": BODY("a1"), "a2.py": BODY("a2"), "a3.md": BODY("a3"), "a4.py": BODY("a4"),
                            "node_modules/lib.js": BODY("vendored")}, "2024-06-01T10:00:00Z")
    b = repo(tmp, "beta", {"a1.py": BODY("a1"), "a2.py": BODY("a2"), "a3.md": BODY("a3"), "b1.py": BODY("b1"),
                           "node_modules/lib.js": BODY("vendored"), "tiny.py": "x=1\n"}, "2025-12-10T10:00:00Z")
    c = tmp / "beta-copy"
    subprocess.run(["git", "clone", "-q", str(b), str(c)], check=True, capture_output=True)
    d = repo(tmp, "delta", {"b1.py": BODY("b1"), "a1.py": BODY("a1"), "a2.py": BODY("a2"), "d1.py": BODY("d1")},
             "2026-11-05T10:00:00Z")
    git(d, "commit", "-q", "--allow-empty", "-m", "second", date="2026-11-06T10:00:00Z")
    return [{"key": "code/alpha", "path": str(a)}, {"key": "code/beta", "path": str(b)},
            {"key": "code/beta-copy", "path": str(c)}, {"key": "binary16/delta", "path": str(d)},
            {"key": "code/cloudy", "path": str(tmp / "cloudy")}]


def test_trace_finds_2024_genesis_inheritance_copies_and_spine():
    with tempfile.TemporaryDirectory() as t:
        repos = world(Path(t))
        first = {"date": "2025-12-06", "time_utc": "20:07", "agent": "Opencode", "machine": "t480", "events": 76}
        g = gen.trace(repos, SPANS, first)
        n = {r["key"]: r for r in g["repos"]}
        assert n["code/alpha"]["first"] == "2024-06-01" and n["code/alpha"]["commits_before_eras"] == 1
        assert g["commits_by_era"] == {"BEFORE-ERA-1": 1, "ERA-1": 1, "ERA-5": 2}  # the copy is not double-counted
        assert g["genesis"]["genesis_event"] == "commit"  # a 2024 commit predates the first session
        assert g["genesis"]["first_commit"] == {"repo": "code/alpha", "date": "2024-06-01"}
        assert {n["code/beta"].get("copy_of"), n["code/beta-copy"].get("copy_of")} - {None} in ({"code/beta"}, {"code/beta-copy"})
        e = {(x["from"], x["to"]): x["shared_files"] for x in g["edges"]}
        assert e[("code/alpha", "code/beta")] == 3  # vendored + tiny files excluded
        assert e[("code/beta", "binary16/delta")] == 3 or e[("code/beta-copy", "binary16/delta")] == 3
        assert g["spine"][0] == "code/alpha" and g["spine"][-1] == "binary16/delta" and len(g["spine"]) == 3
        assert n["code/cloudy"]["state"] == "none" and any("code/cloudy" in x for x in g["gaps"])
        blob = json.dumps(g)
        for secret in ("secret-owner", "SECRET-MESSAGE", t.replace("\\", "\\\\"), "a1.py", "20:07" * 0 + "lib.js"):
            assert secret not in blob, secret


def test_upstream_clone_is_listed_but_never_genesis_spine_or_audit():
    """opencode_temp case: 423 authors, none the owner's — imported code, not the estate's start."""
    facts = {"C:/up": {"commits": 6863, "first": "2025-03-21", "last": "2025-12-14", "authors": 423,
                       "commits_by_era": {"ERA-1": 50}, "commits_between_eras": 0, "commits_before_eras": 6000, "root": "r-up",
                       "blobs": {"s1", "s2", "s3", "s4"}},
             "C:/own": {"commits": 13, "first": "2025-12-14", "last": "2026-04-07", "authors": 2,
                        "commits_by_era": {"ERA-1": 13}, "commits_between_eras": 0, "commits_before_eras": 0, "root": "r-own",
                        "blobs": {"s1", "s2", "s3", "o1"}}}
    g = gen.trace([{"key": "code/up", "path": "C:/up"}, {"key": "code/own", "path": "C:/own"}], SPANS, None,
                  scan=lambda p, s: {**facts[p], "blobs": set(facts[p]["blobs"])}, state=lambda p: "local")
    n = {r["key"]: r for r in g["repos"]}
    assert n["code/up"]["upstream"] is True and g["genesis"]["first_commit"]["repo"] == "code/own"
    assert g["commits_by_era"] == {"ERA-1": 13} and g["spine"] == ["code/own"]
    assert n["code/own"]["parent"] == "code/up"  # the import is still recorded as evidence


def test_archive_repos_found_and_env_can_disable():
    with tempfile.TemporaryDirectory() as t:
        root = Path(t) / "260419" / "code"
        (root / "proj" / ".git").mkdir(parents=True)
        (root / "plain").mkdir()
        assert gen.archive_repos([str(root)], env={}) == [{"key": "archive-260419/proj", "path": str(root / "proj")}]
        assert gen.archive_repos([str(root)], env={"LONGVIEW_CODE_ARCHIVES": ";"}) == []
        single = Path(t) / "optimus"
        (single / ".git").mkdir(parents=True)
        assert gen.archive_repos([str(single), str(Path(t) / "unplugged")], env={}) == [{"key": "archive-optimus", "path": str(single)}]


def test_cloud_only_repo_is_read_through_its_archive_copy_and_says_so():
    fact = {"commits": 42, "first": "2025-12-14", "last": "2025-12-18", "authors": 2, "commits_by_era": {"ERA-1": 42},
            "commits_between_eras": 0, "commits_before_eras": 0, "root": "r1", "blobs": set()}
    g = gen.trace([{"key": "code/LivingAssemblage", "path": "C:/od"}, {"key": "archive-260419/LivingAssemblage", "path": "F:/ar"}],
                  SPANS, None, scan=lambda p, s: {**fact, "blobs": set()}, state=lambda p: "local" if p == "F:/ar" else "cloud-only")
    n = {r["key"]: r for r in g["repos"]}
    assert n["code/LivingAssemblage"]["read_via"] == "archive-260419/LivingAssemblage"
    assert g["gaps"] == ["code/LivingAssemblage: history cloud-only; read from archive-260419/LivingAssemblage (may lack later commits)"]
    assert g["commits_by_era"] == {"ERA-1": 42} and g["spine"] == ["archive-260419/LivingAssemblage"]


def test_cloud_only_history_is_a_gap_never_scanned():
    calls = []
    g = gen.trace([{"key": "code/x", "path": "C:/x"}], SPANS, None,
                  scan=lambda p, s: calls.append(p) or {}, state=lambda p: "cloud-only")
    assert calls == [] and g["gaps"] == ["code/x: history cloud-only (not read)"] and g["spine"] == []


def test_git_failure_is_a_gap_not_a_crash():
    def boom(p, s):
        raise RuntimeError("git log failed (128)")
    g = gen.trace([{"key": "code/x", "path": "C:/x"}], SPANS, None, scan=boom, state=lambda p: "local")
    assert g["repos"][0]["state"] == "unreadable" and g["gaps"] == ["code/x: unreadable (git log failed (128))"]


def test_first_session_skips_quarantined_and_undated():
    inv = [{"id": "q", "timestamp": 1}, {"id": "u", "timestamp": 0},
           {"id": "s", "agent": "Opencode", "host": "t480", "events": 76,
            "timestamp": dt.datetime(2025, 12, 6, 20, 7, tzinfo=dt.timezone.utc).timestamp() * 1000, "title": "SECRET"}]
    f = gen.first_session(inv, {"q"})
    assert f == {"date": "2025-12-06", "time_utc": "20:07", "agent": "Opencode", "machine": "t480", "events": 76}


def test_cache_reused_until_refs_move():
    with tempfile.TemporaryDirectory() as t:
        repos = world(Path(t))[:1]
        cache = Path(t) / "genesis.json"
        g1 = gen.load_or_trace(cache, repos, SPANS, None)
        g2 = gen.load_or_trace(cache, repos, SPANS, None)
        assert g1["input_key"] == g2["input_key"] and g1["generated_at"] == g2["generated_at"]
        git(Path(repos[0]["path"]), "commit", "-q", "--allow-empty", "-m", "more", date="2026-11-10T10:00:00Z")
        g3 = gen.load_or_trace(cache, repos, SPANS, None)
        assert g3["input_key"] != g1["input_key"] and g3["repos"][0]["commits"] == 2


if __name__ == "__main__":
    n = 0
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            n += 1
            print("  ok ", name)
    print(f"PASS {n} tests")
