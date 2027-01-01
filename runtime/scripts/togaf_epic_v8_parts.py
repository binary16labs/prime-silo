"""TOGAF EPIC V8 — the estate's own story, added to the v7 regulated SAD (EP-Y Y5 challenger).

C0 (2026-11-21) scored the v7 SAD and the V2 book against the owner's product bar and found
them blind to the estate that produced them: 4 parts not 5 eras, machines barely named, the
dual brain and the home_code setup absent. The input was there (218 cards mention optimus);
the METHOD never asked for it. V8 = v7 + four chapters built from deterministic, owner-curated
sources, so the narrative is grounded in counts, never in guesses:

  heritage    — the five eras (home_code/manifests/estate-ontology.json `heritage_eras`), each
                with its sessions counted by machine and agent from the LONGVIEW inventory
  estate      — the machines (provenance map + config/estate-hosts.json), their roles, and the
                capture loop that moves sessions from every node onto the hub
  dual_brain  — home_code: invariants, the ticket board (author != verifier), owner gates,
                the deterministic CI stages, the 8 factory assemblies, the capability chapters
  cycle       — the V8 cycle itself: preflight, the nothing-lost carry ledger, champion vs
                challenger, and the brakes (the loop improves the generator, never its judge)

Privacy (R31 + training-data rule): sessions are COUNTED, never named — no titles, no
project names, no paths from the inventory; quarantined sessions are excluded from every
count and reported only as one aggregate. OneDrive: a source whose Windows attributes mark it
online-only (mask 0x441000) is never opened; it is reported as unavailable instead.

This module is pure harvest + leaf building (no LLM, no Neo4j), so it is unit-tested on its
own: tests/longview_sad_v8_test.py.
"""

from __future__ import annotations

import datetime as _dt
import json
import re
import os
from pathlib import Path

CLOUD_MASK = 0x1000 | 0x40000 | 0x400000  # OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS = 4460544


# --------------------------------------------------------------------------- safe reads
def is_online_only(p: Path) -> bool:
    try:
        return bool(getattr(os.stat(p), "st_file_attributes", 0) & CLOUD_MASK)
    except OSError:
        return False


def read_local_text(p: Path) -> tuple[str | None, str | None]:
    """(text, why-not). Never opens an online-only OneDrive file."""
    p = Path(p)
    if not p.exists():
        return None, "missing"
    if is_online_only(p):
        return None, "online-only (not hydrated)"
    try:
        return p.read_text(encoding="utf-8"), None
    except Exception as e:  # pragma: no cover - IO oddities
        return None, f"unreadable ({type(e).__name__})"


def read_local_json(p: Path):
    t, why = read_local_text(p)
    if t is None:
        return None, why
    try:
        return json.loads(t), None
    except Exception:
        return None, "not JSON"


def find_home_code(env=os.environ) -> Path | None:
    here = Path(__file__).resolve()
    cands = [env.get("HOME_CODE_DIR"), here.parents[3] / "home_code" if len(here.parents) > 3 else None,
             Path.home() / "OneDrive" / "binary16" / "home_code"]
    for c in cands:
        if c and Path(c, "manifests", "estate-ontology.json").exists():
            return Path(c)
    return None


# --------------------------------------------------------------------------- eras
def parse_span(span: str, today: _dt.date) -> tuple[_dt.date, _dt.date]:
    a, _, b = str(span).partition("..")
    start = _dt.date.fromisoformat(a.strip())
    end = today if b.strip() in ("", "present") else _dt.date.fromisoformat(b.strip())
    return start, end


def era_of(ts_ms: float, spans: list) -> str | None:
    if not ts_ms:
        return None
    d = _dt.datetime.fromtimestamp(ts_ms / 1000, _dt.timezone.utc).date()
    for era_id, s, e in spans:
        if s <= d <= e:
            return era_id
    return None


def count_sessions(inventory: list, quarantined: set, spans: list) -> dict:
    """Counts only: era -> machine -> agent -> n, plus the sessions between eras."""
    by_era, gap, excluded, undated = {}, {}, 0, 0
    for it in inventory or []:
        if it.get("id") in quarantined:
            excluded += 1
            continue
        host = str(it.get("host") or "unknown").lower()
        agent = str(it.get("agent") or "unknown")
        era = era_of(it.get("timestamp") or 0, spans)
        if not it.get("timestamp"):
            undated += 1
        tgt = by_era.setdefault(era, {}) if era else gap
        tgt.setdefault(host, {}).setdefault(agent, 0)
        tgt[host][agent] += 1
    return {"by_era": by_era, "between_eras": gap, "quarantined_excluded": excluded, "undated": undated}


def _total(tree: dict) -> int:
    return sum(n for agents in tree.values() for n in agents.values())


# --------------------------------------------------------------------------- era records
# T-055 (owner 12-24): "the SAD V8 does not have era 1 and era 2 — I would like all the sessions and
# raw data and audit and lineage". V8 drew each era from session counts alone, so an era whose
# sessions never reached the store printed "no sessions" and nothing else. Every era now carries a
# deterministic RECORD of every evidence class — sessions, cards, raw sources, code, audit, lineage —
# and each missing class is named as a gap with its reason, never silently absent. Counts only (R31).
def _date_of(v) -> _dt.date | None:
    if v in (None, "", 0):
        return None
    try:
        if isinstance(v, (int, float)):
            return _dt.datetime.fromtimestamp(v / 1000, _dt.timezone.utc).date()
        return _dt.date.fromisoformat(str(v)[:10])
    except Exception:
        return None


def _era_for_date(d: _dt.date | None, spans: list) -> str | None:
    if d is None:
        return None
    for era_id, s, e in spans:
        if s <= d <= e:
            return era_id
    return None


def git_state(path: str) -> str:
    """'local' | 'cloud-only' | 'none'. Reads Windows attributes only — never opens the repo."""
    if not path:
        return "none"
    head = Path(path) / ".git" / "HEAD"
    try:
        if not head.exists():
            return "none"
    except OSError:
        return "none"
    return "cloud-only" if is_online_only(head) else "local"


def era_records(ws: Path, inv: list, quarantined: set, spans: list, eras: list, twin: dict) -> dict:
    lv = Path(ws) / "longview"
    rec = {e["era_id"]: {"sessions": 0, "cards": 0, "raw_sources_listed": len(e.get("memory_substrates") or []),
                         "code_organs": len(e.get("signature_organs") or []), "code_git_local": 0,
                         "code_git_cloud_only": 0, "code_no_git": 0, "code_not_catalogued": 0,
                         "audit_executions": 0, "audit_ledger_events": 0, "lineage_runs": 0, "code_commits": 0}
           for e in eras if e.get("era_id")}
    for it in inv or []:
        if it.get("id") in quarantined:
            continue
        era = era_of(it.get("timestamp") or 0, spans)
        if era not in rec:
            continue
        rec[era]["sessions"] += 1
        try:
            if (lv / "cards" / f"{it['id']}.json").exists():
                rec[era]["cards"] += 1
        except OSError:
            pass
    projects = {str(p.get("name", "")).lower(): p for p in (twin.get("code_estate_projects") or [])}
    for e in eras:
        r = rec.get(e.get("era_id"))
        if r is None:
            continue
        for organ in e.get("signature_organs") or []:
            p = projects.get(str(organ).lower())
            if not p:
                r["code_not_catalogued"] += 1
                continue
            st = git_state(p.get("path", "")) if p.get("hasGit") else "none"
            r[{"local": "code_git_local", "cloud-only": "code_git_cloud_only", "none": "code_no_git"}[st]] += 1
    reg, _ = read_local_json(lv / "lineage" / "execution_register.json")
    for x in (reg or {}).get("executions") or []:
        era = _era_for_date(_date_of(x.get("started")), spans)
        if era in rec:
            rec[era]["audit_executions"] += 1
    led, _ = read_local_text(lv / "ledger.jsonl")
    for line in (led or "").split("\n"):
        try:
            era = _era_for_date(_date_of(json.loads(line).get("ts")), spans)
        except Exception:
            continue
        if era in rec:
            rec[era]["audit_ledger_events"] += 1
    ol, _ = read_local_json(lv / "lineage" / "openlineage.json")
    for x in ol if isinstance(ol, list) else []:
        era = _era_for_date(_date_of(x.get("eventTime")), spans)
        if era in rec:
            rec[era]["lineage_runs"] += 1
    for r in rec.values():
        r["gaps"] = era_gaps(r)
    return rec


def other_chats(manifest: dict | None, spans: list) -> dict:
    """T-055d: AI chats memo-ray cannot read yet (home_code/manifests/raw-chat-sources.json, counts only).
    A month counts in the era holding its 15th; months before the first era are 'before'; the rest 'between'."""
    out = {"by_era": {}, "by_era_tools": {}, "before": 0, "between": 0, "total": 0,
           "earliest_chat": (manifest or {}).get("earliest_chat")}
    first = min((s for _, s, _ in spans), default=None)
    for src in (manifest or {}).get("sources") or []:
        tool = f"{src.get('tool', '?')} ({src.get('machine', '?')})"
        for month, n in (src.get("by_month") or {}).items():
            try:
                n = int(n)
                d = _dt.date(int(month[:4]), int(month[5:7]), 15)
            except (TypeError, ValueError):
                continue
            out["total"] += n
            era = _era_for_date(d, spans)
            if era:
                out["by_era"][era] = out["by_era"].get(era, 0) + n
                out["by_era_tools"].setdefault(era, {})[tool] = out["by_era_tools"].setdefault(era, {}).get(tool, 0) + n
            elif first and d < first:
                out["before"] += n
            else:
                out["between"] += n
    return out


def era_gaps(r: dict) -> list:
    g = []
    if r.get("other_chats"):
        g.append(f"{r['other_chats']} AI chats in tools memo-ray cannot read yet (counted, not read: "
                 + ", ".join(f"{k} {v}" for k, v in sorted((r.get("other_chats_by_tool") or {}).items())) + ")")
    if not r["sessions"]:
        g.append("no sessions in the memo-ray store for this span")
    elif r["cards"] < r["sessions"]:
        g.append(f"{r['sessions'] - r['cards']} sessions without a card (thin or not yet mapped)")
    if r["code_git_cloud_only"]:
        g.append(f"{r['code_git_cloud_only']} repo histories are OneDrive cloud-only (not read)")
    if r["code_not_catalogued"]:
        g.append(f"{r['code_not_catalogued']} organs not in the code catalogue")
    if not r["audit_executions"] and not r["audit_ledger_events"]:
        g.append("no runtime audit trail in this span (the governance ledger starts later)"
                 + ("" if r.get("code_commits") else "; no readable commits either"))
    if not r["lineage_runs"]:
        g.append("no OpenLineage runs in this span")
    return g


def era_record_table(est: dict) -> str:
    recs = est.get("records") or {}
    rows = ["**Era record — every evidence class, counted** (gaps are named, never hidden)\n",
            "| Era | Sessions | Cards | Raw sources listed | Code organs: git local / cloud-only / no git / uncatalogued "
            "| Audit: commits / executions / ledger events | Lineage runs | Gaps |",
            "|---|---|---|---|---|---|---|---|"]
    for e in est["eras"]:
        r = recs.get(e["era_id"])
        if not r:
            continue
        other = f" (+{r['other_chats']} other chats)" if r.get("other_chats") else ""
        rows.append(f"| {e['era_id']} ({e.get('date_span', '')}) | {r['sessions']}{other} | {r['cards']} | {r['raw_sources_listed']} "
                    f"| {r['code_git_local']} / {r['code_git_cloud_only']} / {r['code_no_git']} / {r['code_not_catalogued']} "
                    f"| {r.get('code_commits', 0)} / {r['audit_executions']} / {r['audit_ledger_events']} | {r['lineage_runs']} "
                    f"| {'; '.join(r['gaps']) or 'none'} |")
    return "\n".join(rows) + "\n"


# --------------------------------------------------------------------------- T-058 media + T-057 audience
def media_record(lv: Path) -> dict | None:
    """<ws>/longview/media/record.json (scripts/longview/media.mjs build; the public workspace holds the public view)."""
    rec, _ = read_local_json(Path(lv) / "media" / "record.json")
    return rec if isinstance(rec, dict) and rec.get("schema") == "longview.media/1" else None


def _bucket_label(k: str) -> str:
    if k.startswith("PRE-"):
        return f"Before {k[4:]}"
    if k.startswith("GAP-"):
        return "Between " + k[4:].replace("-ERA-", " and ERA-", 1)
    return k


def media_table(est: dict) -> str:
    """Era record, media half: what was watched / listened to in and between eras + the key moments."""
    m = est.get("media")
    if not m:
        return ""
    pub = m.get("audience") == "public"
    per = {}
    for x in m.get("moments") or []:
        per[x.get("bucket")] = per.get(x.get("bucket"), 0) + 1
    rows = ["**Media record — what was watched" + ("" if pub else " and listened to") + ", in and between eras** "
            "(YouTube history; a key moment = a video followed within days by a session on the same topic)\n",
            "| Span | " + ("Estate-topic views" if pub else "Video views / estate-topic views / music plays") + " | Key moments |",
            "|---|---|---|"]
    for k, x in (m.get("buckets") or {}).items():
        v = f"{x.get('estate_views', 0)}" if pub else f"{x.get('views', 0)} / {x.get('estate_views', 0)} / {x.get('music_listens', 0)}"
        rows.append(f"| {_bucket_label(k)} | {v} | {per.get(k, 0)} |")
    return "\n".join(rows) + "\n"


# T-068 (owner 2026-12-27: "Machine names are fine"): mirrors PUBLIC_MACHINE_NAMES_ALLOWED in
# scripts/longview/lib/audience.mjs — tests/longview_audience_machine_test.mjs fails if they differ.
PUBLIC_MACHINE_NAMES_ALLOWED = True
_MACHINE_RULES = [(re.compile(r"\bt480\b", re.I), "the workstation"), (re.compile(r"\boptimus\b", re.I), "the desktop"),
                  (re.compile(r"\b(asus|vivobook)\b", re.I), "the laptop")]
# T-088: the same path list as PATH_RULES in lib/audience.mjs (the test compares them one by one).
_PATH_REST = r"""(?:\[[a-z ]+\]|[^\s"'`|)\]<>*])+"""
_PATH_STARTS = [
    r"""(?<![A-Za-z0-9])[A-Za-z]:[\\/]""",
    r"""(?<![A-Za-z0-9])[A-Za-z]%3A(?:%5C|%2F|[\\/])""",
    r"""/(?:mnt/)?[cdf]/""",
    r"""/Users/""",
    r"""\\\\[A-Za-z0-9.-]+\\""",
]
_PATH_RULES = [(re.compile(s + _PATH_REST, re.I), "[path]") for s in _PATH_STARTS]
_REDACT = _PATH_RULES + ([] if PUBLIC_MACHINE_NAMES_ALLOWED else _MACHINE_RULES) + [
           (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"), "[address]"),
           (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[email]"),
           (re.compile(r"\bnsdha\b", re.I), "[user]"),
           (re.compile(r"\btail(?:scale|net)\b", re.I), "the private network")]


def redact_public(x):
    """T-057: no addresses, paths, emails in the public SAD (mirrors lib/audience.mjs); machine names per T-068."""
    if isinstance(x, str):
        for r, to in _REDACT:
            x = r.sub(to, x)
        return x
    if isinstance(x, list):
        return [redact_public(v) for v in x]
    if isinstance(x, tuple):
        return tuple(redact_public(v) for v in x)
    if isinstance(x, dict):
        return {redact_public(k) if isinstance(k, str) else k: redact_public(v) for k, v in x.items()}
    return x


def estate_record(est: dict, now: str | None = None) -> dict:
    """T-056: what the V3.2 book reads — the era records + the git genesis and repo line, counts,
    dates and repo names only (no paths, no session ids). Written beside the lineage files."""
    g = est.get("genesis") or {}
    nodes = {r.get("key"): r for r in g.get("repos") or [] if r.get("key")}
    shared = {}
    for e in g.get("edges") or []:
        if nodes.get(e.get("to"), {}).get("parent") == e.get("from"):
            shared[e["to"]] = e.get("shared_files", 0)
    spine = [{"key": k, "first": nodes[k].get("first"), "last": nodes[k].get("last"),
              "commits": nodes[k].get("commits", 0), "parent": nodes[k].get("parent"),
              "parent_shared_files": shared.get(k, 0)} for k in g.get("spine") or [] if k in nodes]
    return {"schema": "longview.estate-record/1",
            "written": now or _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "eras": [{"era_id": e.get("era_id"), "title": e.get("title"), "date_span": e.get("date_span")}
                     for e in est.get("eras") or []],
            "records": est.get("records") or {},
            "genesis": {"genesis": g.get("genesis"), "spine": spine, "commits_by_era": g.get("commits_by_era") or {},
                        "edges": len(g.get("edges") or []), "gaps": g.get("gaps") or [],
                        "other_chats": g.get("other_chats") or {}}}


def write_estate_record(est: dict, workspace_dir: Path) -> Path:
    out = Path(workspace_dir) / "longview" / "lineage" / "estate-record.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(estate_record(est), indent=1, default=str), encoding="utf-8", newline="\n")
    return out


def harvest_genesis(lv: Path, twin: dict, inv: list, quarantined: set, spans: list, trace_fn=None) -> dict:
    """T-055b: git lineage from the first session to now (togaf_epic_v8_genesis), cached on repo refs."""
    try:
        import togaf_epic_v8_genesis as gen
    except ImportError:  # imported as scripts.togaf_epic_v8_parts
        from scripts import togaf_epic_v8_genesis as gen
    seen, repos = set(), []
    for p in twin.get("code_estate_projects") or []:
        k = p.get("key") or p.get("name")
        if p.get("hasGit") and k and k.lower() not in seen:
            seen.add(k.lower())
            repos.append({"key": k, "path": p.get("path", "")})
    for a in gen.archive_repos():
        if a["key"].lower() not in seen:
            seen.add(a["key"].lower())
            repos.append(a)
    first = gen.first_session(inv, quarantined)
    if trace_fn is not None:
        return trace_fn(repos, spans, first)
    return gen.load_or_trace(Path(lv) / "lineage" / "genesis.json", repos, spans, first)


# --------------------------------------------------------------------------- harvest
def harvest_estate(workspace_dir: Path, home_code: Path | None, backup_root: Path,
                   hosts_file: Path, today: _dt.date | None = None) -> dict:
    today = today or _dt.date.today()
    ws = Path(workspace_dir)
    lv = ws / "longview"
    gaps = []

    onto, why = read_local_json(home_code / "manifests" / "estate-ontology.json") if home_code else (None, "home_code not found")
    if onto is None:
        gaps.append(f"estate-ontology.json: {why}")
        onto = {}
    twin, why = read_local_json(home_code / "digital-twin-map.json") if home_code else (None, "home_code not found")
    if twin is None:
        gaps.append(f"digital-twin-map.json: {why}")
        twin = {}
    eco, why = read_local_json(home_code / "manifests" / "ecosystem-modules.json") if home_code else (None, "home_code not found")
    if eco is None:
        gaps.append(f"ecosystem-modules.json: {why}")
        eco = {}
    hosts, why = read_local_json(hosts_file)
    if hosts is None:
        gaps.append(f"estate-hosts.json: {why}")
        hosts = {}
    prov, why = read_local_json(Path(backup_root) / "provenance.json")
    if prov is None:
        gaps.append(f"provenance.json: {why}")
        prov = {}

    inv, why = read_local_json(lv / "inventory.json")
    if inv is None:
        gaps.append(f"inventory.json: {why}")
        inv = []
    q, _ = read_local_json(lv / "quarantine.json")
    quarantined = set((q or {}).get("sids") or [])

    eras = onto.get("heritage_eras") or []
    spans = []
    for e in eras:
        try:
            s, en = parse_span(e.get("date_span", ""), today)
            spans.append((e["era_id"], s, en))
        except Exception:
            gaps.append(f"era {e.get('era_id')}: unparseable date_span")
    counts = count_sessions(inv, quarantined, spans)
    records = era_records(ws, inv, quarantined, spans, eras, twin)
    genesis = harvest_genesis(lv, twin, inv, quarantined, spans)
    chats_m, why = read_local_json(home_code / "manifests" / "raw-chat-sources.json") if home_code else (None, "home_code not found")
    if chats_m is None:
        gaps.append(f"raw-chat-sources.json: {why}")
    chats = other_chats(chats_m, spans)
    genesis["other_chats"] = {k: chats[k] for k in ("earliest_chat", "before", "between", "total")}
    for era_id, r in records.items():
        r["code_commits"] = (genesis.get("commits_by_era") or {}).get(era_id, 0)
        r["other_chats"] = chats["by_era"].get(era_id, 0)
        r["other_chats_by_tool"] = chats["by_era_tools"].get(era_id, {})
        r["gaps"] = era_gaps(r)

    # tickets: frontmatter only, local files only
    tickets = {"by_status": {}, "authors": {}, "verifiers": {}, "author_ne_verifier": 0, "total": 0, "online_only": 0, "owner_gated": 0}
    tdir = home_code / "tickets" if home_code else None
    if tdir and tdir.exists():
        for p in sorted(tdir.glob("T-*.md")):
            t, why = read_local_text(p)
            if t is None:
                tickets["online_only"] += 1 if why.startswith("online-only") else 0
                continue
            fm = {}
            if t.startswith("---"):
                for line in t.split("\n")[1:40]:
                    if line.strip() == "---":
                        break
                    k, _, v = line.partition(":")
                    fm[k.strip()] = v.strip()
            if not fm.get("id") or fm.get("id") != p.stem[: len(fm.get("id", ""))]:
                continue  # conflict copies and stray files are not tickets
            if p.stem != p.stem.split("-T480")[0] or p.stem.lower().endswith("-optimus"):
                continue
            tickets["total"] += 1
            st = fm.get("status", "?")
            tickets["by_status"][st] = tickets["by_status"].get(st, 0) + 1
            a, v = fm.get("author", "?"), fm.get("verifier", "?")
            tickets["authors"][a] = tickets["authors"].get(a, 0) + 1
            tickets["verifiers"][v] = tickets["verifiers"].get(v, 0) + 1
            if a != v:
                tickets["author_ne_verifier"] += 1
            if fm.get("owner_gate", "none") not in ("none", ""):
                tickets["owner_gated"] += 1
    gates_txt, _ = read_local_text(home_code / "logs" / "needs-owner.md") if home_code else (None, None)
    owner_gates = [l for l in (gates_txt or "").split("\n") if l.startswith("- `")]
    gate_kinds = {}
    for l in owner_gates:
        parts = [x.strip() for x in l.split("·")]
        k = parts[1] if len(parts) > 1 else "?"
        gate_kinds[k] = gate_kinds.get(k, 0) + 1

    # cycles
    cdir = lv / "cycles"
    cycles = sorted(p.stem for p in cdir.glob("C*.json") if p.stem[1:].isdigit()) if cdir.exists() else []
    closed = sorted(p.name.split(".")[0] for p in cdir.glob("C*.closed.json")) if cdir.exists() else []
    carry = {"items": 0, "by_state": {}, "by_cycle_open": {}}
    ctext, _ = read_local_text(cdir / "CARRY.jsonl")
    last = {}
    for line in (ctext or "").split("\n"):
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("id"):
            last[e["id"]] = {**last.get(e["id"], {}), **e}
    for it in last.values():
        carry["by_state"][it["state"]] = carry["by_state"].get(it["state"], 0) + 1
        if it["state"] in ("open", "carried"):
            carry["by_cycle_open"][it["cycle"]] = carry["by_cycle_open"].get(it["cycle"], 0) + 1
    carry["items"] = len(last)
    pre = sorted((cdir / "preflight").glob("*.json")) if (cdir / "preflight").exists() else []
    preflight, _ = read_local_json(pre[-1]) if pre else (None, None)
    latest, _ = read_local_json(ws / "data_out" / "LATEST.json")

    machines = {}
    for h, n in (prov.get("counts") or {}).items():
        machines.setdefault(h, {})["provenance_sessions"] = n
    for h, cfg in (hosts.get("hosts") or {}).items():
        machines.setdefault(h, {})["role"] = cfg.get("role")
        machines[h]["note"] = (cfg.get("note") or "")[:220]
    inv_by_machine = {}
    for tree in [*counts["by_era"].values(), counts["between_eras"]]:
        for h, agents in tree.items():
            for a, n in agents.items():
                inv_by_machine.setdefault(h, {}).setdefault(a, 0)
                inv_by_machine[h][a] += n
    for h, agents in inv_by_machine.items():
        machines.setdefault(h, {})["inventory_sessions"] = agents

    return {
        "eras": eras, "spans": [(a, s.isoformat(), e.isoformat()) for a, s, e in spans], "counts": counts,
        "records": records, "genesis": genesis, "media": media_record(lv),
        "machines": machines, "provenance_generated": prov.get("generated"),
        "ontology": {k: onto.get(k) for k in ("invariants", "process_taxonomy", "v8_cycle_architecture",
                                              "core_services", "factory_assemblies", "deterministic_ci_stages")},
        "twin": {"organs": len(twin.get("code_estate_projects") or []),
                 "assemblies": {k: {"name": v.get("name"), "role": v.get("role"), "status": v.get("status"), "layer": v.get("layer")}
                                for k, v in (twin.get("factory_assemblies") or {}).items()},
                 "organs_by_assembly": _organs_by_assembly(twin)},
        "chapters": [{"id": c.get("chapter_id"), "title": c.get("title"), "assembly": c.get("canonical_assembly")}
                     for c in (eco.get("chapters") or [])],
        "tickets": tickets, "owner_gates": {"open": len(owner_gates), "by_kind": gate_kinds},
        "cycles": {"manifests": cycles, "closed": closed, "carry": carry,
                   "preflight": {"target": (preflight or {}).get("target"), "ok": (preflight or {}).get("ok"),
                                 "checks": [{"id": c.get("id"), "verdict": c.get("verdict")} for c in (preflight or {}).get("checks", [])]},
                   "latest": latest},
        "gaps": gaps,
    }


def _organs_by_assembly(twin: dict) -> dict:
    out = {}
    for p in twin.get("code_estate_projects") or []:
        a = p.get("canonical_assembly") or "unassigned"
        out[a] = out.get(a, 0) + 1
    return out


# --------------------------------------------------------------------------- diagrams
def _q(s) -> str:
    # mermaid-safe label: no raw quotes, no newlines, no '&' (entity parsing differs across renderers)
    return str(s).replace('"', "'").replace("\n", " ").replace("&", "and")[:60]


def heritage_diagram(est: dict) -> str:
    lines = ["```mermaid", "flowchart LR"]
    prev = None
    for e in est["eras"]:
        tree = est["counts"]["by_era"].get(e["era_id"], {})
        per = " · ".join(f"{h} {sum(a.values())}" for h, a in sorted(tree.items())) or "no sessions"
        nid = e["era_id"].replace("-", "")
        lines.append(f'  {nid}["{_q(e["era_id"] + " " + e.get("title", ""))}<br/>{_q(e.get("date_span", ""))}<br/>{_q(per)}"]')
        if prev:
            lines.append(f"  {prev} --> {nid}")
        prev = nid
    lines.append("```")
    return "\n".join(lines)


def estate_diagram(est: dict) -> str:
    m = est["machines"]
    lines = ["```mermaid", "flowchart LR"]
    for h, info in sorted(m.items()):
        if h == "unknown":
            continue
        n = info.get("provenance_sessions", sum((info.get("inventory_sessions") or {}).values()))
        lines.append(f'  {h}["{_q(h)}<br/>{_q(info.get("role") or "node")}<br/>{n} sessions"]')
    lines += ['  CO["close-out receipts<br/>every session end"]', '  HUB["hub backup F:<br/>satellite merge + provenance"]',
              '  MR["memo-ray store"]', '  LV["LONGVIEW cycle<br/>cards, graph, SAD, book"]',
              "  CO --> HUB", "  HUB --> MR", "  MR --> LV"]
    for h in sorted(m):
        if h != "unknown":
            lines.append(f"  {h} --> CO")
    lines.append("```")
    return "\n".join(lines)


def assemblies_diagram(est: dict) -> str:
    a = est["twin"]["assemblies"]
    if not a:
        return ""
    lines = ["```mermaid", "flowchart TB", '  HC["home_code<br/>dual-brain cockpit"]']
    for k, v in a.items():
        nid = "".join(ch for ch in k if ch.isalnum())[:20] or "A"
        n = est["twin"]["organs_by_assembly"].get(k, 0)
        lines.append(f'  {nid}["{_q(v.get("name") or k)}<br/>{n} organs"]')
        lines.append(f"  HC --- {nid}")
    lines.append("```")
    return "\n".join(lines)


def cycle_diagram() -> str:
    return "\n".join(["```mermaid", "flowchart LR",
                      '  P["1 Preflight"] --> C["2 Capture"] --> D["3 Delta"] --> B["4 Build"] --> S["5 Score"]',
                      '  S --> L["6 Learn"] --> Q["7 Queue + manifest"]', '  Q -->|"owner: go / promote"| P',
                      '  L -.->|"challenger"| X["champion vs challenger"]', '  X -.->|"signed promotion only"| B', "```"])


# --------------------------------------------------------------------------- chapters + leaves
# Before "Quality gates": the judge reads the gate table from that heading to the end of the file.
CATALOG_APPENDIX = "Appendix — Robustness catalogs"
V8_FRONT = [
    {"id": "heritage", "title": "Heritage — the Five Eras of the Estate",
     "intro": "From the December 2025 genesis to the sovereign factory of November 2026. Each era is "
              "defined in the owner-curated estate ontology; its sessions are counted by machine and agent "
              "from the LONGVIEW inventory (counts only — no session is named).", "evidence": []},
    {"id": "estate", "title": "The Estate — Machines, Roles and the Capture Loop",
     "intro": "Which machine did what, and how every session reaches the hub: close-out receipts, the "
              "satellite merge and the provenance map that lets each card say where it came from.", "evidence": []},
    {"id": "dual_brain", "title": "Two Brains, One Home — home_code Governance",
     "intro": "Claude (t480) and Antigravity (optimus) build and verify each other's work through one shared "
              "repository: invariants, a ticket board where the author never verifies, owner-only gates, a "
              "deterministic CI and the factory assemblies that organise 69 code organs.", "evidence": []},
]
V8_BACK = [
    {"id": "cycle", "title": "The V8 Cycle — Self-Improvement with Brakes",
     "intro": "Every cycle preflights, builds, scores, learns and queues the next — and nothing found is ever "
              "lost. The loop improves the generator, never its judge: the rubric, the gates and promotions "
              "stay human-signed.", "evidence": []},
]


def _leaf(title, goal, item, kind="v8"):
    return {"title": title, "goal": goal, "kind": kind, "frameworks": [], "item": item}


def _spine_nodes(g: dict) -> list:
    nodes = {n["key"]: n for n in g.get("repos") or []}
    edge = {(e["from"], e["to"]): e for e in g.get("edges") or []}
    out = []
    for k in g.get("spine") or []:
        n = nodes.get(k, {})
        par = n.get("parent")
        out.append({"repo": k, "first_commit": n.get("first"), "last_commit": n.get("last"), "commits": n.get("commits"),
                    "commits_by_era": n.get("commits_by_era"), "inherits_from": par,
                    "shared_files_with_parent": (edge.get((par, k)) or {}).get("shared_files") if par else None})
    return out


def genesis_leaves(est: dict) -> list:
    g = est.get("genesis") or {}
    if not g.get("repos") and not (g.get("genesis") or {}).get("first_session"):
        return []
    repos = sorted((n for n in g.get("repos") or [] if n.get("first")), key=lambda n: n["first"])
    first = [{"repo": n["key"], "first_commit": n["first"], "commits": n.get("commits")} for n in repos[:5]]
    return [
        _leaf("Genesis — the first session and the first commit",
              "Identify the estate's genesis from the earliest dated evidence: the first recorded agent session (date, "
              "agent, machine), any earlier AI chat counted outside memo-ray, and the first commits, and say what the "
              "estate was trying to do at its very start. "
              "Use only the record; where the record is silent, say so.",
              {"genesis": g.get("genesis"), "earliest_chat_outside_memoray": g.get("other_chats"),
               "earliest_repos": first, "gaps": (g.get("gaps") or [])[:12]}),
        _leaf("Lineage — from genesis to now",
              "Trace the line from the genesis to today's hub repo by repo: when each began, how many commits it carries "
              "in each era, and which earlier project it inherits code from (identical files), naming the evidence rule. "
              "Then name the histories that could not be read and what that leaves unproven.",
              {"spine": _spine_nodes(g), "copies": sum(1 for n in g.get("repos") or [] if n.get("copy_of")),
               "repos_read": sum(1 for n in g.get("repos") or [] if n.get("commits") is not None),
               "repos_total": len(g.get("repos") or []), "edges": len(g.get("edges") or []),
               "rules": g.get("rules"), "gaps": g.get("gaps")}),
    ]


def genesis_diagram(est: dict) -> str:
    g = est.get("genesis") or {}
    spine = _spine_nodes(g)
    if not spine:
        return ""
    ids = {n["repo"]: f"G{i}" for i, n in enumerate(spine, 1)}
    lines = ["```mermaid", "flowchart TB"]
    fs = (g.get("genesis") or {}).get("first_session")
    for n in spine:
        lines.append(f'  {ids[n["repo"]]}["{_q(n["repo"].rsplit("/", 1)[-1])}<br/>{_q(n.get("first_commit") or "")} .. '
                     f'{_q(n.get("last_commit") or "")}<br/>{n.get("commits") or 0} commits"]')
    if fs:
        lines.append(f'  S0(["first agent session<br/>{_q(fs.get("date", ""))} {_q(fs.get("agent") or "")}"])')
        after = next((n for n in spine if (n.get("first_commit") or "") >= fs.get("date", "")), None)
        if after:
            lines.append(f'  S0 -.->|"sessions begin"| {ids[after["repo"]]}')
    prev = None
    for n in spine:
        par = n.get("inherits_from")
        if par in ids:
            lines.append(f'  {ids[par]} -->|"{n.get("shared_files_with_parent") or "?"} files"| {ids[n["repo"]]}')
        elif prev:
            lines.append(f'  {ids[prev]} -.->|"next by date"| {ids[n["repo"]]}')
        prev = n["repo"]
    lines.append("```")
    return "\n".join(lines)


def genesis_table(est: dict) -> str:
    g = est.get("genesis") or {}
    rows = [r for r in g.get("repos") or []]
    if not rows:
        return ""
    edge = {(e["from"], e["to"]): e["shared_files"] for e in g.get("edges") or []}
    out = ["**Code lineage — every repo, from git alone** (identical source/doc files; copies share a root commit)\n",
           "| Repo | History | First commit | Last commit | Commits | Authors | Inherits from (files) |",
           "|---|---|---|---|---|---|---|"]
    for n in sorted(rows, key=lambda n: (n.get("first") or "9999", n["key"])):
        par = n.get("parent")
        inh = f"{par} ({edge.get((par, n['key']), '?')})" if par else ("copy of " + n["copy_of"] if n.get("copy_of") else
                                                                    ("read via " + n["read_via"] if n.get("read_via") else "—"))
        if n.get("upstream"):
            inh = "imported upstream code (not the estate's own line)"
        out.append(f"| {n['key']} | {n['state']} | {n.get('first') or '—'} | {n.get('last') or '—'} | "
                   f"{n.get('commits') if n.get('commits') is not None else '—'} | {n.get('authors') if n.get('authors') is not None else '—'} | {inh} |")
    return "\n".join(out) + "\n"


def v8_inventory(est: dict) -> dict:
    by_era = est["counts"]["by_era"]
    heritage = genesis_leaves(est)
    for e in est["eras"]:
        tree = by_era.get(e["era_id"], {})
        heritage.append(_leaf(
            f"{e['era_id']} — {e.get('title', '')}",
            f"Tell the story of {e['era_id']} ({e.get('date_span')}): what was built (its signature organs), "
            "where its memory lives, and which machines and agents carried the work, using the session counts. "
            "Then walk its record class by class — sessions, cards, raw sources, code history, audit trail, "
            "lineage — and for every class the record marks as a gap, say plainly what is missing and why.",
            {"era": e["era_id"], "title": e.get("title"), "date_span": e.get("date_span"),
             "signature_organs": e.get("signature_organs"), "memory_substrates": e.get("memory_substrates"),
             "sessions_by_machine_agent": tree, "sessions_total": _total(tree),
             "record": (est.get("records") or {}).get(e["era_id"])}))
    gap = est["counts"]["between_eras"]
    if gap:
        heritage.append(_leaf("Between the eras",
                              "Account honestly for the sessions dated outside every era span (gaps between eras, "
                              "or store-dated sessions), so no session silently disappears from the story.",
                              {"sessions_by_machine_agent": gap, "sessions_total": _total(gap),
                               "undated_sessions": est["counts"]["undated"],
                               "era_spans": est["spans"]}))

    estate = []
    for h, info in sorted(est["machines"].items()):
        if h == "unknown":
            estate.append(_leaf("Sessions with no known machine",
                                "Explain the sessions whose machine is unknown (deleted before backup, or captured "
                                "without a host stamp) and what it would take to attribute them.",
                                {"inventory_sessions": info.get("inventory_sessions")}))
            continue
        estate.append(_leaf(f"Machine — {h}",
                            f"Describe the {h} node: its role in the estate, what it runs, and the sessions it contributed "
                            "(by agent), grounded in the provenance map and the host profile.",
                            {"machine": h, **info}))
    caps = [p for p in (est["ontology"].get("process_taxonomy") or []) if p.get("category") in ("MEMORY_INGESTION",) or "Capture" in str(p.get("name"))]
    estate.append(_leaf("The capture loop — from session end to the hub",
                        "Explain, step by step, how a session on any machine becomes a card on the hub: close-out "
                        "receipts, the backup push, the satellite merge, provenance and memo-ray; and what fails closed.",
                        {"processes": [{k: p.get(k) for k in ("process_id", "name", "deterministic", "llm_tier", "triggers")} for p in caps][:4],
                         "provenance_generated": est["provenance_generated"],
                         "machines": {h: i.get("provenance_sessions") for h, i in est["machines"].items()}}))

    onto = est["ontology"]
    dual = [
        _leaf("Invariants — what may never happen",
              "Explain each estate invariant, why it exists (the incident behind it where the evidence says so) and how it is enforced.",
              {"invariants": [{k: i.get(k) for k in ("id", "title", "rule")} for i in (onto.get("invariants") or [])]}),
        _leaf("The ticket board — the author never verifies",
              "Explain how work moves between the two brains through tickets: statuses, the author/verifier split, "
              "owner gates, and what the counts say about how the board is used.",
              {**est["tickets"], "open_owner_gates": est["owner_gates"]}),
        _leaf("The deterministic CI — gates with zero LLM calls",
              "Describe each CI stage and its gates, why a gate with nothing to inspect must not report green, and how CI feeds safe tags.",
              {"stages": [{k: s.get(k) for k in ("stage_id", "name", "llm_calls", "gates")} for s in (onto.get("deterministic_ci_stages") or [])]}),
        _leaf("Core services",
              "Describe the core runtime services, which assembly owns each, and how they are reached.",
              {"services": [{k: s.get(k) for k in ("service_id", "name", "parent_assembly", "protocol")} for s in (onto.get("core_services") or [])]}),
    ]
    fa = onto.get("factory_assemblies") or []
    for a in fa:
        key = a.get("assembly_id")
        dual.append(_leaf(f"{a.get('code', '')} — {key}",
                          f"Describe the {key} factory assembly: its role, the organs and services it stitches together, "
                          "and the capability chapters it serves.",
                          {**{k: a.get(k) for k in ("code", "assembly_id", "role", "core_organ", "primary_chapter", "secondary_chapters", "core_services")},
                           "organs": est["twin"]["organs_by_assembly"].get(key, 0),
                           "twin": est["twin"]["assemblies"].get(key)}))
    if est["chapters"]:
        dual.append(_leaf("Capability chapters CH-01..CH-08",
                          "Explain the capability hierarchy (capability, OKR, feature, epic, story) and map each chapter to its assembly.",
                          {"chapters": est["chapters"]}))

    cyc = est["cycles"]
    cycle = [
        _leaf("The cycle architecture", "Explain the signed V8 cycle: trigger, start mode, first challenger, and the seven stages.",
              {"architecture": onto.get("v8_cycle_architecture")}),
        _leaf("Preflight — no cycle starts on a dirty estate",
              "Explain each preflight check, the failure that made it necessary, and why a gate with zero inputs fails.",
              cyc["preflight"]),
        _leaf("Nothing lost — the carry-forward ledger",
              "Explain the append-only carry ledger, the close check (set difference zero) and what the current tallies say.",
              {"cycles": cyc["manifests"], "closed": cyc["closed"], "carry": cyc["carry"]}),
        _leaf("Champion and challenger",
              "Explain how a challenger method (this V8 SAD is one) runs beside the champion on the same inputs, is "
              "scored against a frozen human-signed rubric, and is promoted only by the owner's signature.",
              {"latest": cyc["latest"]}),
    ]
    return {"heritage": heritage, "estate": estate, "dual_brain": dual, "cycle": cycle}


def v8_diagrams(est: dict) -> dict:
    return {"heritage": [d for d in (genesis_diagram(est), heritage_diagram(est)) if d], "estate": [estate_diagram(est)],
            "dual_brain": [d for d in (assemblies_diagram(est),) if d], "cycle": [cycle_diagram()]}


def v8_scores(est: dict) -> dict:
    """Deterministic coverage facts the Y2 rubric will score (eras present, machines named)."""
    by_era = est["counts"]["by_era"]
    eras_present = sum(1 for e in est["eras"] if _total(by_era.get(e["era_id"], {})) > 0)
    named = sorted(h for h, i in est["machines"].items() if h != "unknown" and (i.get("provenance_sessions") or i.get("inventory_sessions")))
    return {"eras_defined": len(est["eras"]), "eras_with_sessions": eras_present, "machines_named": named,
            "dual_brain_chapter": True, "home_setup_chapter": True, "source_gaps": est["gaps"],
            "quarantined_excluded": est["counts"]["quarantined_excluded"]}
