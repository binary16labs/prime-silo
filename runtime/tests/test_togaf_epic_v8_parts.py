"""EP-Y Y5: SAD V8 estate harvest + leaves. Pure: temp dirs, no LLM, no Neo4j.

    python -m pytest runtime/tests/test_togaf_epic_v8_parts.py -q   (or run the file directly)
"""

import ast
import re
import ctypes
import datetime as dt
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
import togaf_epic_v8_parts as parts  # noqa: E402
os.environ["LONGVIEW_CODE_ARCHIVES"] = ";"  # unit tests never read the real F: code archive

TODAY = dt.date(2026, 11, 22)
ms = lambda d: dt.datetime.fromisoformat(d).replace(tzinfo=dt.timezone.utc).timestamp() * 1000  # noqa: E731


def world(tmp: Path, *, home_code=True):
    ws = tmp / "ws"
    (ws / "longview" / "cycles" / "preflight").mkdir(parents=True)
    (ws / "data_out").mkdir(parents=True)
    inv = [
        {"id": "a1", "agent": "Claude", "host": "t480", "title": "SECRET-CV-TITLE", "project": "private-proj", "timestamp": ms("2025-12-10")},
        {"id": "a2", "agent": "Antigravity", "host": "optimus", "title": "x", "project": "private-proj", "timestamp": ms("2025-12-11")},
        {"id": "a3", "agent": "Claude", "host": "optimus", "title": "x", "project": "p", "timestamp": ms("2026-11-20")},
        {"id": "a4", "agent": "Claude", "host": "t480", "title": "x", "project": "p", "timestamp": ms("2026-01-05")},  # between eras
        {"id": "q1", "agent": "Claude", "host": "t480", "title": "QUARANTINED-TITLE", "project": "p", "timestamp": ms("2025-12-12")},
        {"id": "u1", "agent": "Claude", "host": "unknown", "title": "x", "project": "p", "timestamp": ms("2026-11-21")},
    ]
    (ws / "longview" / "inventory.json").write_text(json.dumps(inv))
    (ws / "longview" / "quarantine.json").write_text(json.dumps({"sids": ["q1"]}))
    (ws / "longview" / "cycles" / "C0.json").write_text("{}")
    (ws / "longview" / "cycles" / "C0.closed.json").write_text("{}")
    carry = [{"id": "C0-01", "cycle": "C0", "state": "open", "item": "a"}, {"id": "C0-01", "cycle": "C1", "state": "carried"},
             {"id": "C0-02", "cycle": "C0", "state": "open", "item": "b"}, {"id": "C0-02", "cycle": "C0", "state": "done", "ref": "x"}]
    (ws / "longview" / "cycles" / "CARRY.jsonl").write_text("\n".join(json.dumps(c) for c in carry) + "\n")
    (ws / "longview" / "cycles" / "preflight" / "C1__t.json").write_text(json.dumps({"target": "C1", "ok": True, "checks": [{"id": "lock", "verdict": "pass", "detail": "x"}]}))
    hc = tmp / "home_code"
    if home_code:
        (hc / "manifests").mkdir(parents=True)
        (hc / "tickets").mkdir()
        (hc / "logs").mkdir()
        onto = {"heritage_eras": [{"era_id": "ERA-1", "title": "Genesis", "date_span": "2025-12-06..2025-12-21", "signature_organs": ["LivingAssemblage"]},
                                  {"era_id": "ERA-5", "title": "Sovereign Factory", "date_span": "2026-11-01..present", "signature_organs": ["home_code"]}],
                "invariants": [{"id": "INV-01", "title": "never hydrate", "rule": "r"}],
                "process_taxonomy": [{"process_id": "P-01", "name": "Session Capture & Receipt Close-Out", "category": "MEMORY_INGESTION"}],
                "factory_assemblies": [{"assembly_id": "prime-silo", "code": "FA-01", "role": "hub"}],
                "deterministic_ci_stages": [{"stage_id": "S0", "name": "preflight", "llm_calls": 0, "gates": ["G-CI-01"]}],
                "core_services": [], "v8_cycle_architecture": {"trigger_rule": "weekly"}}
        (hc / "manifests" / "estate-ontology.json").write_text(json.dumps(onto))
        (hc / "manifests" / "ecosystem-modules.json").write_text(json.dumps({"chapters": [{"chapter_id": "CH-01", "title": "Storage", "canonical_assembly": "prime-silo"}]}))
        (hc / "digital-twin-map.json").write_text(json.dumps({"code_estate_projects": [{"canonical_assembly": "prime-silo", "path": "C:\\private\\path"}],
                                                              "factory_assemblies": {"prime-silo": {"name": "Prime-Silo", "role": "hub"}}}))
        t = lambda i, a, v, s="verified": f"---\nid: {i}\ntitle: t\nstatus: {s}\nauthor: {a}\nverifier: {v}\nowner_gate: none\n---\n"  # noqa: E731
        (hc / "tickets" / "T-001-x.md").write_text(t("T-001", "claude", "antigravity"))
        (hc / "tickets" / "T-002-y.md").write_text(t("T-002", "antigravity", "claude", "open"))
        (hc / "tickets" / "T-002-y-T480.md").write_text(t("T-002", "antigravity", "claude"))  # OneDrive conflict copy
        (hc / "tickets" / "T-003-z-optimus.md").write_text(t("T-003", "claude", "claude"))   # conflict copy
        (hc / "logs" / "needs-owner.md").write_text("# gates\n- `t480` · G3 · push main\n- `t480` · OneDrive · pin\n", encoding="utf-8")
    prov = tmp / "backups"
    prov.mkdir()
    (prov / "provenance.json").write_text(json.dumps({"generated": "2026-11-22T18:17:00Z", "counts": {"t480": 114, "optimus": 265}, "keys": {"a": 1}}))
    hosts = tmp / "estate-hosts.json"
    hosts.write_text(json.dumps({"hosts": {"t480": {"role": "hub", "note": "16 GB"}, "asus": {"role": "satellite"}}}))
    return ws, (hc if home_code else None), prov, hosts


def harvest(tmp, **kw):
    ws, hc, prov, hosts = world(tmp, **kw)
    return parts.harvest_estate(ws, hc, prov, hosts, today=TODAY)


def test_eras_counted_by_machine_and_agent_quarantine_excluded():
    with tempfile.TemporaryDirectory() as d:
        est = harvest(Path(d))
        by = est["counts"]["by_era"]
        assert by["ERA-1"] == {"t480": {"Claude": 1}, "optimus": {"Antigravity": 1}}
        assert by["ERA-5"] == {"optimus": {"Claude": 1}, "unknown": {"Claude": 1}}
        assert est["counts"]["between_eras"] == {"t480": {"Claude": 1}}
        assert est["counts"]["quarantined_excluded"] == 1
        s = parts.v8_scores(est)
        assert s["eras_with_sessions"] == 2 and s["eras_defined"] == 2
        assert s["machines_named"] == ["optimus", "t480"]  # never "unknown"; a host with no sessions (asus) is not "named"


def test_privacy_no_titles_projects_paths_or_quarantined_content_in_any_leaf_or_diagram():
    with tempfile.TemporaryDirectory() as d:
        est = harvest(Path(d))
        blob = json.dumps(parts.v8_inventory(est)) + json.dumps(parts.v8_diagrams(est)) + json.dumps(parts.v8_scores(est))
        for secret in ("SECRET-CV-TITLE", "QUARANTINED-TITLE", "private-proj", "C:\\\\private", "q1"):
            assert secret not in blob, secret


def test_tickets_skip_conflict_copies_and_online_only_files():
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        ws, hc, prov, hosts = world(tmp)
        est = parts.harvest_estate(ws, hc, prov, hosts, today=TODAY)
        t = est["tickets"]
        assert t["total"] == 2 and t["author_ne_verifier"] == 2
        assert t["by_status"] == {"verified": 1, "open": 1}
        assert est["owner_gates"] == {"open": 2, "by_kind": {"G3": 1, "OneDrive": 1}}
        if os.name == "nt":  # mark a ticket OFFLINE: it must be skipped and counted, never opened
            p = hc / "tickets" / "T-001-x.md"
            assert ctypes.windll.kernel32.SetFileAttributesW(str(p), 0x1000)
            try:
                assert parts.is_online_only(p)
                assert parts.read_local_text(p) == (None, "online-only (not hydrated)")
                est2 = parts.harvest_estate(ws, hc, prov, hosts, today=TODAY)
                assert est2["tickets"]["total"] == 1 and est2["tickets"]["online_only"] == 1
            finally:
                ctypes.windll.kernel32.SetFileAttributesW(str(p), 0x80)


def test_missing_home_code_is_a_reported_gap_not_a_crash():
    with tempfile.TemporaryDirectory() as d:
        est = harvest(Path(d), home_code=False)
        assert any("estate-ontology.json" in g for g in est["gaps"])
        inv = parts.v8_inventory(est)
        assert inv["heritage"] == [] or all("era" in l["item"] or "sessions_total" in l["item"]
                                          or "genesis" in l["item"] or "spine" in l["item"] for l in inv["heritage"])
        assert {l["title"] for l in inv["estate"]} >= {"Machine — t480", "Machine — optimus"}


def test_leaves_cover_every_chapter_and_carry_counts():
    with tempfile.TemporaryDirectory() as d:
        est = harvest(Path(d))
        inv = parts.v8_inventory(est)
        assert set(inv) == {c["id"] for c in parts.V8_FRONT + parts.V8_BACK}
        titles = [l["title"] for l in inv["heritage"]]
        assert [t for t in titles if t.startswith("ERA-")] == ["ERA-1 — Genesis", "ERA-5 — Sovereign Factory"] and "Between the eras" in titles
        assert titles[0].startswith("Genesis")  # T-055b: the story opens at the first session
        carry = next(l for l in inv["cycle"] if l["title"].startswith("Nothing lost"))["item"]["carry"]
        assert carry["by_state"] == {"carried": 1, "done": 1} and carry["by_cycle_open"] == {"C1": 1}
        assert all(l["item"] for ch in inv.values() for l in ch)  # every leaf has deterministic evidence


def test_diagrams_are_fenced_mermaid_without_raw_quotes_in_labels():
    with tempfile.TemporaryDirectory() as d:
        est = harvest(Path(d))
        for ds in parts.v8_diagrams(est).values():
            for m in ds:
                assert m.startswith("```mermaid\n") and m.endswith("\n```")
                labels = re.findall(r'\["([^\]]*)"\]', m)
                assert labels, m
                for label in labels:
                    assert '"' not in label, label
    # negative: a quote in a source title must not break the label
    with tempfile.TemporaryDirectory() as d:
        est = harvest(Path(d))
        est["eras"][0]["title"] = 'The "Genesis" era'
        lab = re.findall(r'\["([^\]]*)"\]', parts.heritage_diagram(est))[0]
        assert '"' not in lab and "Genesis" in lab


def test_v8_main_never_calls_v7_names_unqualified():
    src = (HERE.parent / "scripts" / "togaf_epic_v8.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    v7_only = {"load_register", "load_flywheel", "build_controls", "inventory_governance", "inventory_compliance",
               "controls_table", "V7_CHAPTERS"}
    bare = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id in v7_only}
    assert not bare, bare
    assert "TOGAF_EPIC_V8_SAD_binary16.md" in src and "togaf_epic_v8_state.json" in src
    assert "TOGAF_EPIC_V7_SAD_binary16.md" not in src  # can never overwrite the champion's file
    # no imported module alias may be re-bound inside main() (found live: v7's local `parts`
    # shadowed the module alias → UnboundLocalError at the first estate call)
    aliases = {a.asname or a.name.split(".")[-1] for n in tree.body if isinstance(n, ast.Import) for a in n.names}
    main = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "main")
    bound = {t.id for n in ast.walk(main) if isinstance(n, (ast.Assign, ast.AugAssign, ast.AnnAssign))
             for t in (n.targets if isinstance(n, ast.Assign) else [n.target]) if isinstance(t, ast.Name)}
    bound |= {n.target.id for n in ast.walk(main) if isinstance(n, ast.For) and isinstance(n.target, ast.Name)}
    assert not (aliases & bound), aliases & bound


def test_every_era_carries_a_record_of_every_evidence_class_with_named_gaps():
    """T-055: an era with no sessions still shows its code, raw sources, audit and lineage — and names each gap."""
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        ws, hc, prov, hosts = world(tmp)
        lv = ws / "longview"
        (lv / "cards").mkdir()
        (lv / "cards" / "a1.json").write_text("{}")
        (lv / "cards" / "q1.json").write_text("{}")  # quarantined: never counted
        (lv / "lineage").mkdir()
        (lv / "lineage" / "execution_register.json").write_text(json.dumps({"executions": [{"started": "2026-11-20T10:00:00Z"}, {"started": None}]}))
        (lv / "lineage" / "openlineage.json").write_text(json.dumps([{"eventTime": "2026-11-21T01:00:00Z"}]))
        (lv / "ledger.jsonl").write_text(json.dumps({"ts": "2025-12-10T00:00:00Z"}) + "\nnot json\n" + json.dumps({"ts": "2026-11-21T00:00:00Z"}) + "\n")
        repo = tmp / "LivingAssemblage"
        (repo / ".git").mkdir(parents=True)
        (repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n")
        (hc / "digital-twin-map.json").write_text(json.dumps({"code_estate_projects": [
            {"name": "LivingAssemblage", "hasGit": True, "path": str(repo), "canonical_assembly": "prime-silo"}]}))
        est = parts.harvest_estate(ws, hc, prov, hosts, today=TODAY)
        r1, r5 = est["records"]["ERA-1"], est["records"]["ERA-5"]
        assert (r1["sessions"], r1["cards"], r1["code_git_local"], r1["audit_ledger_events"], r1["lineage_runs"]) == (2, 1, 1, 1, 0)
        assert "1 sessions without a card (thin or not yet mapped)" in r1["gaps"] and "no OpenLineage runs in this span" in r1["gaps"]
        assert (r5["sessions"], r5["audit_executions"], r5["audit_ledger_events"], r5["lineage_runs"], r5["code_not_catalogued"]) == (2, 1, 1, 1, 1)
        leaf = next(l for l in parts.v8_inventory(est)["heritage"] if l["title"].startswith("ERA-1"))
        assert leaf["item"]["record"] == r1 and "gap" in leaf["goal"]
        table = parts.era_record_table(est)
        assert "| ERA-1 (2025-12-06..2025-12-21) | 2 | 1 |" in table
        assert str(repo) not in table and "q1" not in table and "LivingAssemblage" not in table
        empty = parts.era_gaps({**r1, "sessions": 0, "cards": 0, "audit_executions": 0, "audit_ledger_events": 0})
        assert empty[0] == "no sessions in the memo-ray store for this span"
        assert any("runtime audit" in g for g in empty)
        if os.name == "nt":  # a cloud-only repo history is counted and named as a gap, never opened
            h = repo / ".git" / "HEAD"
            assert ctypes.windll.kernel32.SetFileAttributesW(str(h), 0x1000)
            try:
                assert parts.git_state(str(repo)) == "cloud-only"
                est2 = parts.harvest_estate(ws, hc, prov, hosts, today=TODAY)
                assert est2["records"]["ERA-1"]["code_git_cloud_only"] == 1
                assert "1 repo histories are OneDrive cloud-only (not read)" in est2["records"]["ERA-1"]["gaps"]
            finally:
                ctypes.windll.kernel32.SetFileAttributesW(str(h), 0x80)


def test_other_chats_fold_into_eras():
    import datetime as dt
    spans = [("ERA-1", dt.date(2025, 12, 6), dt.date(2025, 12, 21)), ("ERA-2", dt.date(2026, 1, 31), dt.date(2026, 3, 30))]
    m = {"earliest_chat": {"date": "2025-12-06"}, "sources": [
        {"tool": "A", "machine": "x", "by_month": {"2025-12": 16, "2026-03": 5, "2025-05": 1, "2026-01": 2, "bad": 9}},
        {"tool": "B", "machine": "y", "by_month": {"2025-12": 3}}]}
    c = parts.other_chats(m, spans)
    assert c["by_era"] == {"ERA-1": 19, "ERA-2": 5} and c["before"] == 1 and c["between"] == 2 and c["total"] == 27
    assert c["by_era_tools"]["ERA-1"] == {"A (x)": 16, "B (y)": 3}
    r = {"sessions": 4, "cards": 4, "code_git_cloud_only": 0, "code_not_catalogued": 0, "audit_executions": 1,
         "audit_ledger_events": 0, "lineage_runs": 1, "other_chats": 19, "other_chats_by_tool": c["by_era_tools"]["ERA-1"]}
    assert any("19 AI chats" in g for g in parts.era_gaps(r))
    assert parts.other_chats(None, spans)["total"] == 0


def test_estate_record_for_the_v32_book():
    """T-056: the record the V3.2 book reads — spine resolved to dated nodes, parent share from the
    winning edge, no repo paths and no session ids."""
    est = {"eras": [{"era_id": "ERA-1", "title": "Genesis", "date_span": "2025-12-06..2025-12-21", "signature_organs": ["x"]}],
           "records": {"ERA-1": {"sessions": 3, "gaps": []}},
           "genesis": {"genesis": {"first_commit": {"repo": "old", "date": "2024-06-16"}},
                       "repos": [{"key": "old", "first": "2024-06-16", "last": "2025-01-01", "commits": 12, "path": "C:/secret/old"},
                                 {"key": "new", "first": "2026-02-01", "last": "2026-04-30", "commits": 154, "parent": "old"}],
                       "edges": [{"from": "old", "to": "new", "shared_files": 9}, {"from": "zzz", "to": "new", "shared_files": 2}],
                       "spine": ["old", "new", "ghost"], "commits_by_era": {"BEFORE-ERA-1": 12}, "gaps": [],
                       "other_chats": {"total": 113}}}
    r = parts.estate_record(est, now="2026-12-24T00:00:00Z")
    assert r["schema"] == "longview.estate-record/1"
    assert [s["key"] for s in r["genesis"]["spine"]] == ["old", "new"]
    assert r["genesis"]["spine"][1]["parent_shared_files"] == 9
    assert r["genesis"]["edges"] == 2 and r["genesis"]["other_chats"]["total"] == 113
    assert r["eras"] == [{"era_id": "ERA-1", "title": "Genesis", "date_span": "2025-12-06..2025-12-21"}]
    assert "secret" not in json.dumps(r)
    with tempfile.TemporaryDirectory() as d:
        out = parts.write_estate_record(est, Path(d))
        assert out.name == "estate-record.json" and json.loads(out.read_text(encoding="utf-8"))["records"]["ERA-1"]["sessions"] == 3


def test_media_table_and_public_redaction():
    """T-058/T-057: the media half of the era record; the public SAD names roles, never machines."""
    priv = {"media": {"audience": "private", "buckets": {"PRE-ERA-1": {"views": 9, "estate_views": 2, "music_listens": 5},
                                                         "GAP-ERA-1-ERA-2": {"views": 3, "estate_views": 1, "music_listens": 4}},
                      "moments": [{"bucket": "GAP-ERA-1-ERA-2"}, {"bucket": "GAP-ERA-1-ERA-2"}]}}
    t = parts.media_table(priv)
    assert "| Before ERA-1 | 9 / 2 / 5 | 0 |" in t and "| Between ERA-1 and ERA-2 | 3 / 1 / 4 | 2 |" in t
    pub = {"media": {"audience": "public", "buckets": {"ERA-1": {"estate_views": 2}}, "moments": []}}
    tp = parts.media_table(pub)
    assert "music" not in tp.lower() and "| ERA-1 | 2 | 0 |" in tp
    assert parts.media_table({}) == ""
    r = parts.redact_public({"t480": "built on T480 and optimus at 100.85.1.2, C:\\Users\\nsdha\\x via tailscale",
                             "n": [("optimus", 3)], "k": 5})
    flat = json.dumps(r)
    for bad in ("100.85", "nsdha", "tailscale"):
        assert bad not in flat, bad
    # T-068 (owner 2026-12-27): machine names are allowed in public
    assert parts.PUBLIC_MACHINE_NAMES_ALLOWED and "T480" in flat and "optimus" in flat
    assert r["k"] == 5


def test_t088_redact_public_removes_every_spelling_of_a_local_path():
    paths = ["C:\\Users\\x\\a.md", "C:/Users/x/a.md", "f:/backup/one", "C:/Users/[user]/b/c.mjs", "C%3A%5CUsers%5Cx",
             "/c/Users/x", "/mnt/c/x/y", "/f/backup/x", "/Users/x/Downloads", "\\\\host\\share\\x"]
    for p in paths:
        assert parts.redact_public(f"see `{p}` here") == "see `[path]` here", p
    for s in ["https://example.org/a/b", "src/lib/a.mjs and/or C: is full", "app/L0/_all/mod"]:
        assert parts.redact_public(s) == s


if __name__ == "__main__":
    n = 0
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            n += 1
            print("  ok ", name)
    print(f"PASS {n} tests")
