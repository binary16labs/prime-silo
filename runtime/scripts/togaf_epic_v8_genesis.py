"""Genesis -> now: the estate's code lineage, traced from git alone (T-055b, owner 12-24).

Owner: "we should go back to the first sessions and identify the genesis and trace lineage to now".

Deterministic, no LLM, no network. For every git repo in the digital twin whose history is on this
device (OneDrive cloud-only histories are never opened; they are reported as gaps):

  * commits by era (the audit trail of eras that predate Benny's governance ledger),
  * first / last commit dates and the number of distinct authors (a count — never an address),
  * the content it shares with every other repo: identical file bytes (git blob ids) of source and
    doc files, so code carried from one project into the next is evidence, not a guess,
  * copies (two repos with the same root commit are one history in two places, not lineage).

The spine is the chain of strongest older parents from the newest hub back to the earliest repo.
The genesis is the earliest dated event of all: the first session in the store or the first commit.

Privacy (R31): output holds repo keys from the twin (already published in the SAD), dates and
counts only. No paths, commit messages, author names/emails, file names or session ids.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import subprocess
from pathlib import Path

CLOUD_MASK = 0x1000 | 0x40000 | 0x400000
TEXT_EXT = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".md", ".json", ".yaml", ".yml", ".toml",
            ".ps1", ".sh", ".cmd", ".bat", ".html", ".css", ".sql", ".cypher", ".txt", ".ini", ".cfg"}
SKIP_PARTS = ("node_modules/", "/dist/", "dist/", "/build/", "build/", ".venv/", "venv/", "vendor/",
              "__pycache__/", "site-packages/", ".next/")
SKIP_NAMES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "LICENSE", "LICENSE.md",
              ".gitignore", "requirements.txt"}
MIN_BLOB_BYTES = 200   # boilerplate floor: tiny files are shared by accident
MIN_EDGE_FILES = 3     # fewer identical files than this is not called lineage
UPSTREAM_AUTHORS = 20  # a history with this many authors is imported upstream code (e.g. a tool's own repo),
                       # listed and linked but never the estate's genesis, spine or era audit trail
DEFAULT_ARCHIVES = (r"F:\17_labs\archive\260419\code",  # 2026-04-19 local archive of OneDrive\code (.git included)
                    r"D:\optimus")  # portable 1TB SSD: benny's fuller history (154 commits to 2026-04-30); absent drive = skipped


def archive_repos(roots=None, env=os.environ) -> list:
    """Repos in local code archives: a second source for histories that are cloud-only on OneDrive.
    Same history in two places collapses by root commit (see trace)."""
    roots = [r for r in (env.get("LONGVIEW_CODE_ARCHIVES", "").split(";") if env.get("LONGVIEW_CODE_ARCHIVES") else roots or DEFAULT_ARCHIVES) if r]
    out = []
    for root in roots:
        rp = Path(root)
        try:
            if (rp / ".git").exists():  # the root is itself a repo (a single-repo backup)
                out.append({"key": f"archive-{rp.name}", "path": str(rp)})
                continue
            kids = sorted(rp.iterdir()) if rp.exists() else []
        except OSError:
            continue
        for d in kids:
            try:
                if (d / ".git").exists():
                    out.append({"key": f"archive-{rp.parent.name}/{d.name}", "path": str(d)})
            except OSError:
                pass
    return out


def _cloud(p: Path) -> bool:
    try:
        return bool(getattr(os.stat(p), "st_file_attributes", 0) & CLOUD_MASK)
    except OSError:
        return False


def repo_state(path: str) -> str:
    """'local' | 'cloud-only' | 'partial' | 'none'. Attributes only — never opens a cloud file."""
    g = Path(path or "") / ".git"
    try:
        if not (g / "HEAD").exists():
            return "none"
    except OSError:
        return "none"
    if _cloud(g / "HEAD"):
        return "cloud-only"
    for sub in ("objects/pack", "refs/heads"):
        d = g / sub
        try:
            for f in d.iterdir() if d.exists() else []:
                if f.is_file() and f.suffix != ".rev" and _cloud(f):  # .rev is optional and never read
                    return "partial"
        except OSError:
            return "partial"
    return "local"


def _git(path: str, *args, timeout=900, stdin: str | None = None, retries: int = 1) -> str:
    """Read-only git. One retry: OneDrive can hold a pack file for a moment while it syncs."""
    import time
    for attempt in range(retries + 1):
        r = subprocess.run(["git", "-c", "safe.directory=*", "-c", "pack.readReverseIndex=false", "-C", path, *args],
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, input=stdin)
        if r.returncode == 0:
            return r.stdout
        if attempt < retries:
            time.sleep(2)
    raise RuntimeError(f"git {args[0]} failed (exit {r.returncode})")  # exit code only: stderr can carry paths


def _keep_path(p: str) -> bool:
    p = p.replace("\\", "/")
    name = p.rsplit("/", 1)[-1]
    if name in SKIP_NAMES or any(s in p for s in SKIP_PARTS) or p.endswith(".min.js"):
        return False
    return os.path.splitext(name)[1].lower() in TEXT_EXT


def era_for(d: _dt.date, spans: list) -> str | None:
    for era_id, s, e in spans:
        if s <= d <= e:
            return era_id
    return None


def scan_repo(path: str, spans: list) -> dict:
    """History facts + the set of content blobs. Raises on git failure (caller records a gap)."""
    log = _git(path, "log", "--all", "--format=%H %ct %ae")
    commits, authors, roots = [], set(), set()
    for line in log.splitlines():
        parts = line.split(" ")
        if len(parts) < 2:
            continue
        commits.append(int(parts[1]))
        if len(parts) > 2:
            authors.add(hashlib.sha256(parts[2].lower().encode()).hexdigest())  # counted, never kept
    for line in _git(path, "rev-list", "--max-parents=0", "--all").splitlines():
        roots.add(line.strip())
    by_era, between, before = {}, 0, 0
    start = min((s for _, s, _ in spans), default=None)
    for ts in commits:
        d = _dt.datetime.fromtimestamp(ts, _dt.timezone.utc).date()
        era = era_for(d, spans)
        if era:
            by_era[era] = by_era.get(era, 0) + 1
        elif start and d < start:
            before += 1  # owner 12-24: "I think earlier maybe even 2024" — pre-ERA-1 work is its own bucket
        else:
            between += 1
    cand = {}
    for line in _git(path, "rev-list", "--all", "--objects").splitlines():
        sha, _, p = line.partition(" ")
        if p and _keep_path(p):
            cand[sha] = 1
    blobs = set()
    if cand:
        out = _git(path, "cat-file", "--batch-check", stdin="\n".join(cand) + "\n")
        for line in out.splitlines():
            f = line.split(" ")
            if len(f) == 3 and f[1] == "blob" and f[2].isdigit() and int(f[2]) >= MIN_BLOB_BYTES:
                blobs.add(f[0])
    day = lambda ts: _dt.datetime.fromtimestamp(ts, _dt.timezone.utc).date().isoformat()  # noqa: E731
    return {"commits": len(commits), "first": day(min(commits)) if commits else None,
            "last": day(max(commits)) if commits else None, "authors": len(authors),
            "commits_by_era": by_era, "commits_between_eras": between, "commits_before_eras": before,
            "root": sorted(roots)[0] if roots else None, "blobs": blobs}


def heads_key(repos: list) -> str:
    h = hashlib.sha256()
    for r in sorted(repos, key=lambda x: x["key"]):
        try:
            head = (Path(r["path"]) / ".git" / "HEAD").read_text(encoding="utf-8").strip() \
                if repo_state(r["path"]) == "local" else "cloud"
            packed = Path(r["path"]) / ".git" / "packed-refs"
            refs = sorted(str(p.stat().st_mtime_ns) for p in (Path(r["path"]) / ".git" / "refs").rglob("*") if p.is_file()) \
                if head != "cloud" else []
            h.update(f"{r['key']}|{head}|{packed.stat().st_mtime_ns if packed.exists() and head != 'cloud' else 0}|{','.join(refs)}\n".encode())
        except OSError:
            h.update(f"{r['key']}|err\n".encode())
    return h.hexdigest()[:16]


def trace(repos: list, spans: list, first_session: dict | None = None, scan=scan_repo, state=repo_state) -> dict:
    """repos: [{key, path}] (twin keys). Pure except for `scan`/`state` (injectable for tests)."""
    nodes, gaps, blobs = {}, [], {}
    for r in repos:
        st = state(r["path"])
        n = {"key": r["key"], "state": st}
        if st != "local":
            gaps.append(f"{r['key']}: history {st} (not read)")
        else:
            try:
                s = scan(r["path"], spans)
                blobs[r["key"]] = s.pop("blobs")
                n.update(s)
            except Exception as e:  # git failure is a gap, never a crash
                n["state"] = "unreadable"
                gaps.append(f"{r['key']}: unreadable ({e if isinstance(e, RuntimeError) else type(e).__name__})")
        nodes[r["key"]] = n
    # copies: same root commit = one history in two places
    by_root = {}
    for k, n in nodes.items():
        if n.get("root"):
            by_root.setdefault(n["root"], []).append(k)
    copy_of = {}
    for ks in by_root.values():
        if len(ks) > 1:
            primary = max(ks, key=lambda k: (nodes[k].get("last") or "", nodes[k].get("commits") or 0))
            for k in ks:
                if k != primary:
                    copy_of[k] = primary
    for k, p in copy_of.items():
        nodes[k]["copy_of"] = p
    base = lambda k: k.rsplit("/", 1)[-1].lower()  # noqa: E731
    for k, n in nodes.items():
        if n["state"] not in ("local", "unreadable"):
            alt = next((j for j in blobs if base(j) == base(k) and j != k), None)
            if alt:
                n["read_via"] = alt
                gaps[:] = [g if not g.startswith(f"{k}: ") else f"{k}: history {n['state']}; read from {alt} (may lack later commits)"
                           for g in gaps]
    upstream = {k for k, n in nodes.items() if (n.get("authors") or 0) >= UPSTREAM_AUTHORS}
    for k in upstream:
        nodes[k]["upstream"] = True
    live = [k for k in blobs if k not in copy_of]
    own = [k for k in live if k not in upstream]
    edges = []
    for i, a in enumerate(live):
        for b in live[i + 1:]:
            shared = len(blobs[a] & blobs[b])
            if shared < MIN_EDGE_FILES:
                continue
            older, newer = sorted((a, b), key=lambda k: (nodes[k].get("first") or "9999", k))
            edges.append({"from": older, "to": newer, "shared_files": shared,
                          "share_of_newer": round(shared / max(1, len(blobs[newer])), 3)})
    parent = {}
    for e in edges:
        cur = parent.get(e["to"])
        if cur is None or e["shared_files"] > cur["shared_files"]:
            parent[e["to"]] = e
    for k, e in parent.items():
        nodes[k]["parent"] = e["from"]
    for k in upstream:  # imported code may be a parent, but the estate's own line never starts at it
        nodes[k].pop("parent", None)
    dated = [k for k in own if nodes[k].get("first")]
    # The line from genesis to now: the estate's own repos in order of first commit. Code seldom moved
    # byte-for-byte between eras, so a link is labelled with its evidence — identical files with the
    # strongest older parent, or none ("next by date") — never asserted beyond it.
    spine = sorted(dated, key=lambda k: (nodes[k]["first"], k))
    first_commit = min(dated, key=lambda k: nodes[k]["first"]) if dated else None
    genesis = {"first_session": first_session,
               "first_commit": {"repo": first_commit, "date": nodes[first_commit]["first"]} if first_commit else None}
    cands = [(v["date"], k) for k, v in (("session", first_session), ("commit", genesis["first_commit"])) if v and v.get("date")]
    genesis["genesis_event"] = min(cands)[1] if cands else None
    era_commits = {}
    before = sum(nodes[k].get("commits_before_eras") or 0 for k in own)
    if before:
        era_commits["BEFORE-ERA-1"] = before
    for k in own:
        for era, n in (nodes[k].get("commits_by_era") or {}).items():
            era_commits[era] = era_commits.get(era, 0) + n
    return {"schema": "longview.genesis/1", "genesis": genesis, "repos": list(nodes.values()), "edges": edges,
            "spine": spine, "commits_by_era": era_commits, "gaps": gaps,
            "rules": {"min_blob_bytes": MIN_BLOB_BYTES, "min_edge_files": MIN_EDGE_FILES,
                      "content": "identical source/doc file bytes (git blob ids); vendored, built and lock files excluded"}}


def first_session(inv: list, quarantined: set) -> dict | None:
    best = None
    for it in inv or []:
        if it.get("id") in quarantined or not it.get("timestamp"):
            continue
        if best is None or it["timestamp"] < best["timestamp"]:
            best = it
    if not best:
        return None
    d = _dt.datetime.fromtimestamp(best["timestamp"] / 1000, _dt.timezone.utc)
    return {"date": d.date().isoformat(), "time_utc": d.strftime("%H:%M"), "agent": best.get("agent"),
            "machine": best.get("host"), "events": best.get("events")}


def load_or_trace(cache: Path, repos: list, spans: list, first: dict | None) -> dict:
    """Recompute only when a repo's refs moved (input rule); otherwise reuse the cached trace."""
    key = heads_key(repos) + "|" + json.dumps(first, sort_keys=True) + "|" + json.dumps(spans, default=str)
    key = hashlib.sha256(key.encode()).hexdigest()[:16]
    try:
        old = json.loads(Path(cache).read_text(encoding="utf-8"))
        if old.get("input_key") == key:
            return old
    except Exception:
        pass
    out = trace(repos, spans, first)
    out["input_key"] = key
    out["generated_at"] = _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds")
    try:
        Path(cache).parent.mkdir(parents=True, exist_ok=True)
        Path(cache).write_text(json.dumps(out, indent=1), encoding="utf-8", newline="\n")
    except OSError:
        pass
    return out


if __name__ == "__main__":  # manual run: python togaf_epic_v8_genesis.py <workspace_dir>
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import togaf_epic_v8_parts as parts
    ws = Path(sys.argv[1])
    est = parts.harvest_estate(ws, parts.find_home_code(), Path(os.environ.get("ESTATE_BACKUP_ROOT", r"F:\backups")),
                               Path(__file__).resolve().parents[2] / "config" / "estate-hosts.json")
    g = est.get("genesis") or {}
    print(json.dumps({k: g.get(k) for k in ("genesis", "spine", "commits_by_era", "gaps")}, indent=1))
    print("edges", len(g.get("edges") or []))
