#!/usr/bin/env python
"""TOGAF EPIC V8 — the challenger SAD: v7 (regulated, unchanged) + the estate's own story.

See togaf_epic_v8_parts.py for what V8 adds and why (eras, machines, dual brain, the cycle).
The main loop below is v7's, adapted mechanically (each edit was required to apply exactly
once), so the shared chapters behave exactly as the champion's do.

Usage (from prime-silo/runtime; BENNY_HOME set):
  python scripts/togaf_epic_v8.py --workspace longview_v5 --seed-from-v7 --resume
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

RUNTIME = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RUNTIME))
os.chdir(RUNTIME)

import scripts.togaf_epic as base
import scripts.togaf_epic_v3 as v3
import scripts.togaf_epic_v5 as v5
import scripts.togaf_epic_v6 as v6
import scripts.togaf_epic_v7 as v7
import scripts.togaf_epic_v8_parts as v8p  # not "parts": v7's main loop has a local named parts
import scripts.togaf_epic_v8_repair as v8r  # T-053: V8.1 section gate repair

RUN_ID = f"togaf-epic-v8-{_dt.datetime.now().strftime('%Y%m%d%H%M%S')}"
REPO = RUNTIME.parent


def main() -> int:
    ap = argparse.ArgumentParser(description="TOGAF EPIC V8 — era- and machine-aware SAD (challenger)")
    ap.add_argument("--workspace", default="sessions_v1")
    ap.add_argument("--out", default=None)
    ap.add_argument("--word-floor", dest="word_floor", type=int, default=260)
    ap.add_argument("--max-leaves", dest="max_leaves", type=int, default=0)
    ap.add_argument("--components", type=int, default=0)
    ap.add_argument("--usecases", type=int, default=10)
    ap.add_argument("--skeleton-only", dest="skeleton_only", action="store_true")
    ap.add_argument("--seed-from-v7", dest="seed", action="store_true",
                    help="Seed state from the completed v7 build (shared chapters reuse their narrative; only V8 chapters are written)")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--repair-below-gate", dest="repair", action="store_true",
                    help="V8.1 (T-053): with --resume, rewrite ONLY stored sections whose gate failed, "
                         "with validated/repaired section queries and strict citation labels")
    ap.add_argument("--no-pdf", dest="pdf", action="store_false", default=True)
    args = ap.parse_args()

    bh = Path(os.environ.get("BENNY_HOME", ""))
    if not bh.exists():
        print("ERROR: BENNY_HOME not set", file=sys.stderr)
        return 2
    out = Path(args.out) if args.out else bh / "workspaces" / args.workspace / "data_out" / "TOGAF_EPIC_V8_SAD_binary16.md"
    state_path = out.parent / "togaf_epic_v8_state.json"
    v6_state = out.parent / "togaf_epic_v7_state.json"  # the champion state seeds the challenger
    if args.seed and not state_path.exists() and v6_state.exists():
        state_path.write_text(v6_state.read_text(encoding="utf-8"), encoding="utf-8")
        n = len(json.loads(state_path.read_text(encoding="utf-8")).get("sections", {}))
        print(f"[v8] seeded state from v7 ({n} sections reused)", flush=True)

    class _A: pass
    base.ARGS = _A(); base.ARGS.workspace = args.workspace; base.ARGS.word_floor = args.word_floor
    base.RUN_ID = RUN_ID; v3.RUN_ID = RUN_ID
    base._emit(f"TOGAF EPIC V8 build starting (workspace={args.workspace}, challenger: v7 + eras, machines, dual brain, cycle)")

    hw = base.probe_hardware()
    hist = out.parent / "togaf_epic_evidence" / "history"
    for d in sorted(hist.iterdir(), reverse=True) if hist.exists() else []:
        f = d / "hardware.json"
        if f.exists():
            prev = json.loads(f.read_text(encoding="utf-8"))
            if prev.get("bench"):
                hw["bench"] = prev["bench"]
                break
    ev = {"hw": hw, "models": base.harvest_models(), "deps": base.harvest_deps(),
          "schema": base.harvest_graph_schema(), "code": base.harvest_code_stats(),
          "seq": base.harvest_run_sequence()}
    rob = v6.build_robustness_full()
    rob_compat = {"catalog": rob["catalog"], "ids": rob["ids"], "edges": [],
                  "drift": rob["drift"], "omap": rob["omap"]}
    D = base.diagrams(hw, ev["models"], ev["deps"], ev["schema"], ev["code"], ev["seq"])

    reg = v7.load_register(args.workspace)
    fly = v7.load_flywheel(args.workspace)
    controls = v7.build_controls(reg, fly, rob, ev)

    base._emit("Executing task: v8_inventory (v7 inventory + eras, machines, dual brain, cycle)")
    containers = v6.c4_containers()
    comps = v5.inventory_components(args.components or 9999)
    wfs = v6.inventory_workflows_v6()
    ucs = [] if args.skeleton_only else v6.inventory_usecases(args.usecases)
    lin = v6.harvest_lineage()
    deps_full = v6.harvest_deps_full()
    storage = v6.harvest_storage()
    gov = v7.inventory_governance(reg, fly)
    comp = v7.inventory_compliance(controls)
    est = v8p.harvest_estate(bh / "workspaces" / args.workspace, v8p.find_home_code(),
                               Path(os.environ.get("ESTATE_BACKUP_ROOT", r"F:\backups")), REPO / "config" / "estate-hosts.json")
    if os.environ.get("LONGVIEW_AUDIENCE") == "public":  # T-057: no addresses/paths/emails (machine names: T-068 switch)
        est = v8p.redact_public(est)
        base._emit("audience: PUBLIC (estate record redacted)")
    v8inv, v8dia, v8score = v8p.v8_inventory(est), v8p.v8_diagrams(est), v8p.v8_scores(est)
    try:  # T-056: the V3.2 book reads the same era record + genesis line this SAD prints
        base._emit(f"estate record -> {v8p.write_estate_record(est, bh / 'workspaces' / args.workspace)}")
    except OSError as e:
        base._emit(f"estate record NOT written: {e}")
    base._emit(f"v8 estate: {v8score['eras_with_sessions']}/{v8score['eras_defined']} eras with sessions, "
               f"machines {v8score['machines_named']}, {sum(len(v) for v in v8inv.values())} V8 sections, "
               f"source gaps: {len(est['gaps'])}")
    base._emit(f"v8 inventory (v7 part): {len(gov)} governance sections, {len(comp)} framework mappings, "
               f"{sum(len(v) for v in controls.values())} controls")

    v5.component_dependencies = v6.component_dependencies_v6
    for w in wfs:
        dag = w.get("dag") or {}
        w["diagrams"] = "\n".join(x for x in (v6.bpmn_for(w["item"], dag), v6.sequence_for(w["item"], dag),
                                              v6.workflow_robustness(w["item"], dag)) if x)
    for c in comps:
        cp = c["deps_for"]
        c["diagrams"] = "\n".join(x for x in (v6.c4_code_diagram(cp),
                                              v6.robustness_for_component(rob, cp)) if x)
    for g in gov:
        if g.get("_object_arch"):
            g["diagrams"] = g["_object_arch"]

    state = json.loads(state_path.read_text(encoding="utf-8")) if (args.resume and state_path.exists()) else {"sections": {}}
    query_runner = v8r.make_query_runner(v5.schema_card(ev)) if args.repair else None
    if args.repair:
        due = sum(1 for r in state["sections"].values() if v8r.needs_repair(r))
        base._emit(f"V8.1 repair: {due} stored section(s) below gate will be rewritten; the rest are kept")
    v5.EVIDENCE_DIR = out.parent / "togaf_epic_evidence" / "sections"  # T-094: what each text was written from
    gates, bibliography, chapters_md = [], set(), []
    written = 0

    chapters = [dict(c, _planned=False, prescribed=[], frameworks=[]) for c in v8p.V8_FRONT] + \
               [dict(c, _planned=True) for c in v3.TOGAF_SKELETON] + \
               [dict(c, _planned=False, prescribed=[], frameworks=[]) for c in v6.V6_CHAPTERS] + \
               [dict(c, _planned=False, prescribed=[], frameworks=[]) for c in v7.V7_CHAPTERS] + \
               [dict(c, _planned=False, prescribed=[], frameworks=[]) for c in v8p.V8_BACK]
    inv = {"usecases": ucs, "workflows": wfs, "components": comps,
           "layers": v5.inventory_layers(rob_compat), "c4": [],
           "lineage": v6.inventory_lineage(lin),
           "dependencies": v6.inventory_dependencies(deps_full, hw),
           "deployment": v6.inventory_deployment(hw, deps_full),
           "storage": v6.inventory_storage(storage),
           "governance": gov, "compliance": comp, **v8inv}

    c4_leaves = [
        {"title": "L1 — System Context", "goal": "Describe the estate's system context: actors, external systems, boundaries.",
         "kind": "c4", "item": {"level": "L1", "containers": [c["area"] for c in containers]},
         "frameworks": [], "diagram_md": D.get("c4_context", "")},
        {"title": "L2 — Containers", "goal": "Describe each container and the responsibility it owns.",
         "kind": "c4", "item": {"level": "L2", "containers": containers},
         "frameworks": [], "diagram_md": v6.c4_container_diagram(containers, comps)},
    ]
    for c in containers[:8]:
        area = c["area"]
        c4_leaves.append({
            "title": f"L3 — Components of `{area}`",
            "goal": f"Decompose the {area} container into its components and their responsibilities.",
            "kind": "c4", "item": {"level": "L3", "container": area, "entities": c["n"],
                                   "components": [x["title"] for x in comps if x["title"].split("/")[0] == area][:40]},
            "frameworks": [], "diagram_md": v6.c4_component_diagram(area, comps)})
    c4_leaves.append({"title": "L4 — Code level and drill-down chain",
                      "goal": "Explain the L1->L4 drill-down chain and how code-level views are reached.",
                      "kind": "c4", "item": {"level": "L4"}, "frameworks": [],
                      "diagram_md": D.get("class", "")})
    inv["c4"] = c4_leaves

    for ch in chapters:
        plan_key = f"plan::{ch['id']}"
        if ch["_planned"]:
            if args.skeleton_only:
                continue
            if plan_key in state["sections"]:
                plan = state["sections"][plan_key]
            else:
                plan = v5.plan_chapter_index_v5(ch, ev, rob_compat)
                state["sections"][plan_key] = plan
                state_path.write_text(json.dumps(state, indent=1), encoding="utf-8")
        else:
            plan = inv[ch["id"]]

        parts = [f"## {ch['title']}\n"]
        if ch.get("intro"):
            parts.append(f"*{ch['intro']}*\n")
        parts.append(f"*Chapter index ({'planned' if ch['_planned'] else 'inventoried'}, {len(plan)} sub-sections)*\n")
        for dk in {"business": ["usecase", "bpmn"],
                   "data": ["er", "data_conceptual", "data_logical", "data_physical"],
                   "application": ["c4_container", "sequence"],
                   "technology": ["deployment", "c4_context"]}.get(ch["id"], []):
            if dk in D:
                parts.append(D[dk])
        if ch["id"] == "application":
            parts.append(v6.robustness_overview(rob))
            # T-094: 2,149 rows in the middle of the document; the catalog is an appendix now.
            parts.append(f"*Every classified object ({rob['total']}) is listed in: {v8p.CATALOG_APPENDIX}.*\n")
        if ch["id"] == "data":
            parts.append(v3.sinks_section(rob_compat))
        if ch["id"] == "gap":
            parts.append(v3.drift_section(rob_compat))
        if ch["id"] == "lineage":
            parts.append(v6.lineage_diagram(lin))
            parts.append(v6.lineage_catalog(lin))
            parts.append(v6.data_elements_catalog(ev))
        if ch["id"] == "dependencies":
            parts.append(v6.deps_catalog(deps_full, hw))
            parts.append(v6.hardware_catalog(hw))
        if ch["id"] == "deployment":
            parts.append(v6.deployment_section(hw, deps_full, lin))
        if ch["id"] == "storage":
            parts.append(v6.storage_catalog(storage))
        if ch["id"] == "compliance":
            for fw, items in controls.items():
                parts.append(v7.controls_table(fw, items))
        parts.extend(v8dia.get(ch["id"], []))
        if ch["id"] == "heritage" and est.get("records"):
            parts.append(v8p.era_record_table(est))  # T-055: every evidence class per era
            if v8p.genesis_table(est):
                parts.append(v8p.genesis_table(est))  # T-055b: genesis -> now
            if v8p.media_table(est):
                parts.append(v8p.media_table(est))  # T-058: watched / listened in and between eras + key moments

        for leaf in plan:
            key = f"{ch['id']}::{leaf['title']}"
            extra = leaf.get("diagrams") or leaf.get("diagram_md") or ""
            if args.skeleton_only:
                txt, gate, diagram = "*(skeleton build — narrative pending)*", \
                    {"section": key[:60], "words": 0, "cites": 0, "refs_block": False,
                     "ok": True, "skeleton": True}, ""
            elif key in state["sections"] and "txt" in state["sections"][key] \
                    and not (args.repair and (v8r.needs_repair(state["sections"][key])
                                             or v8r.input_changed(state["sections"][key], leaf))):
                rec = state["sections"][key]
                txt, gate, diagram = rec["txt"], rec["gate"], rec.get("diagram", "")
            elif args.max_leaves and written >= args.max_leaves:
                txt, diagram = "*(deferred — bounded build; resume with --resume)*", ""
                gate = {"section": key[:60], "words": 0, "cites": 0, "refs_block": False,
                        "ok": False, "deferred": True}
            else:
                base._emit(f"Executing task: write_v8 [{ch['id']}/{leaf['title'][:45]}]")
                if args.repair:
                    prev = (state["sections"].get(key) or {}).get("gate")
                    txt, gate, diagram = v5.write_leaf_v5(ch, leaf, ev, rob_compat, args.word_floor,
                                                          query_runner=query_runner, strict_labels=True)
                    if prev is not None:
                        gate["repaired_from"] = {k: prev.get(k) for k in ("words", "cites", "bad_cites", "query", "ok")}
                else:
                    txt, gate, diagram = v5.write_leaf_v5(ch, leaf, ev, rob_compat, args.word_floor)
                state["sections"][key] = {"txt": txt, "gate": gate, "diagram": diagram}
                if v8r.item_sha(leaf):
                    state["sections"][key]["item_sha"] = v8r.item_sha(leaf)
                state_path.write_text(json.dumps(state, indent=1), encoding="utf-8")
                written += 1
            gates.append(gate)
            bibliography.update(re.findall(r"\[EV-[A-Z-]+\]", txt))
            block = f"### {leaf['title']}\n\n{txt}\n"
            if diagram:
                block += "\n" + diagram
            if extra:
                block += "\n" + extra
            parts.append(block)
        chapters_md.append("\n".join(parts))

    base._emit("Executing task: assemble_v8")
    now = _dt.datetime.now().isoformat()
    real = [g for g in gates if not g.get("deferred") and not g.get("skeleton")]
    allc = [c for v in controls.values() for c in v]
    met = sum(1 for c in allc if c["status"] == "MET")
    t = reg.get("totals", {})
    counts = {"robustness": rob["total"], "components": len(comps),
              "workflows": len(wfs), "containers": len(containers)}
    doc = "\n".join([
        "# TOGAF Enterprise SAD — binary16 estate (EPIC V8: eras, machines, dual brain)\n",
        f"*Challenger edition (EP-Y Y5): v7 + {sum(len(v) for v in v8inv.values())} estate sections · "
        f"{v8score['eras_with_sessions']} of {v8score['eras_defined']} eras with sessions · "
        f"machines: {', '.join(v8score['machines_named']) or 'none'} · "
        f"{v8score['quarantined_excluded']} quarantined sessions excluded (counted, never shown).*\n",
        f"*Generated {now} · run `{RUN_ID}` · {len(chapters)} chapters · "
        f"{met} of {len(allc)} controls MET across TOGAF ADM, BCBS 239 and PRA SS1/23 · "
        f"{t.get('executions', 0)} executions in the Execution Contract Register.*\n",
        v6.reading_spine(counts),
        "\n".join(chapters_md),
        f"\n## {v8p.CATALOG_APPENDIX}\n",
        v6.robustness_catalog_full(rob),
        "\n## Quality gates (per written section)\n",
        "| section | words | citations | refs | rows | diagram | query | status |",
        "|---|---|---|---|---|---|---|---|",
        "\n".join(f"| {g['section']} | {g['words']} | {g['cites']} | {'y' if g['refs_block'] else 'n'} | "
                  f"{g.get('rows', 0)} | {'y' if g.get('diagram') else 'n'} | {g.get('query', 'none')} | "
                  f"{'skeleton' if g.get('skeleton') else 'deferred' if g.get('deferred') else ('OK' + (' (retried)' if g.get('retried') else '') if g['ok'] else 'BELOW GATE')} |"
                  for g in gates),
        "\n## Bibliography — evidence labels used\n",
        "\n".join(f"- {b} — see evidence pack `togaf_epic_evidence/`" for b in sorted(bibliography)),
        "\n## Appendix — reproducibility\n",
        f"- CLI: `python scripts/togaf_epic_v8.py --workspace {args.workspace} --seed-from-v7 --resume` (state: `{state_path.name}`, resumable)\n"
        f"- Method: `togaf_epic_v8` — challenger; replaces v7 only by a signed promotion (EP-Y Y5)\n"
        f"- Estate sources: home_code ontology, digital twin, ecosystem modules, estate-hosts, provenance, inventory (counts only), cycles\n"
        f"- Execution register: `longview/lineage/execution_register.json`\n",
    ])
    out.write_text(doc, encoding="utf-8")
    census = {"words": len(doc.split()), "mermaid_diagrams": doc.count("```mermaid"),
              "chapters": len(chapters), "sections_written": written,
              "sections_total": len(gates), "robustness_objects": rob["total"],
              "controls_total": len(allc), "controls_met": met,
              "executions": t.get("executions", 0),
              "gates_failed": sum(1 for g in real if not g["ok"]),
              "bibliography": len(bibliography), "output": str(out), "v8": v8score}
    if args.pdf:
        base._emit("Executing task: pdf (fit pass + SVG gate)")
        pdf_path = str(out).replace(".md", ".pdf")
        r = subprocess.run(["node", str(RUNTIME / "scripts" / "togaf_epic_pdf.mjs"), str(out), pdf_path],
                           capture_output=True, text=True, timeout=1800)
        try:
            census["pdf"] = json.loads(r.stdout.strip().splitlines()[-1])
        except Exception:
            census["pdf"] = {"ok": False, "error": (r.stderr or r.stdout)[-200:]}
        if not census["pdf"].get("ok"):
            base._emit(f"PDF GATE FAILED: {json.dumps(census['pdf'])[:150]}", status="failed")
            print(json.dumps(census, indent=1))
            return 1
    base._emit(f"DONE v8: {census['words']} words | {census['chapters']} chapters | "
               f"{census['mermaid_diagrams']} diagrams | {met}/{len(allc)} controls MET | "
               f"{census['gates_failed']} gate failures", status="completed")
    time.sleep(2)
    print(json.dumps(census, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
