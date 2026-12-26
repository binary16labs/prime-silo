"""T-059b: read a Google Takeout spine tree (schema ``takeout.spine/1``) as typed code-graph nodes.

The tree is written by ``scripts/longview/spine.mjs build`` (design:
home_code/plans/DESIGN-T059-takeout-spine-ast.md, v2). This reader is OPT-IN: CodeGraphAnalyzer
only calls it for a folder whose ``MANIFEST.json`` carries the spine schema, so a normal code scan
cannot change. Pure stdlib, no Tree-sitter, no Neo4j: it returns plain node / edge tuples that the
analyzer stores with the same ``CodeEntity`` / ``CODE_REL`` schema as code.

Mapping (design section 4):
  export root (L0)  -> TakeoutExport      CONTAINS -> product
  product (L1)      -> TakeoutProduct     CONTAINS -> Era / Gap
  bucket            -> Era | Gap          CONTAINS -> collection
  collection (L2)   -> TakeoutCollection  CONTAINS -> item, MENTIONS -> Concept
  item (L3)         -> TakeoutItem        MENTIONS -> Concept, INSPIRED -> session Source (sid8)
"""

from __future__ import annotations

import json
import os
import re
from typing import Dict, List, Optional, Tuple

SPINE_SCHEMA = "takeout.spine/1"
TAKEOUT_TYPES = frozenset(
    {"TakeoutExport", "TakeoutProduct", "Era", "Gap", "TakeoutCollection", "TakeoutItem"}
)
_KV = re.compile(r"^([a-z][a-z0-9_]*): (.*)$")


def is_spine_root(folder: str) -> bool:
    """True when ``folder/MANIFEST.json`` is a takeout.spine/1 L0 manifest."""
    p = os.path.join(folder, "MANIFEST.json")
    if not os.path.isfile(p):
        return False
    try:
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f).get("schema") == SPINE_SCHEMA
    except (OSError, ValueError, AttributeError):
        return False


def parse_card(text: str) -> Optional[Tuple[Dict, str]]:
    """Parse a spine card (flat ``key: <json>`` frontmatter). None when it is not one."""
    t = text.replace("\r\n", "\n").replace("\r", "\n")
    if not t.startswith("---\n"):
        return None
    end = t.find("\n---", 4)
    if end < 0:
        return None
    fm: Dict = {}
    for line in t[4:end].split("\n"):
        m = _KV.match(line)
        if not m:
            return None
        try:
            fm[m.group(1)] = json.loads(m.group(2))
        except ValueError:
            return None
    return fm, t[end + 4 :].strip()


def _concept_id(name: str) -> str:
    return "takeout:concept:" + re.sub(r"\s+", " ", name.strip().lower())


def read_spine(root: str, rel_prefix: str) -> Dict[str, list]:
    """Read one spine tree.

    root        absolute folder holding the L0 MANIFEST.json
    rel_prefix  that folder relative to the scanned workspace (node file paths use it)
    Returns {"nodes": [(id, name, type, file_path)], "edges": [(src, tgt, type)],
             "source_links": [(node_id, sid8)]}; ids follow ``takeout:<export_id>:<layer>:<id>``.
    """
    with open(os.path.join(root, "MANIFEST.json"), "r", encoding="utf-8") as f:
        l0 = json.load(f)
    export_id = str(l0.get("export_id") or "unknown")
    audience = str(l0.get("audience") or "private")
    nodes: Dict[str, Tuple[str, str, str, str]] = {}
    edges: List[Tuple[str, str, str]] = []
    links: List[Tuple[str, str]] = []
    rel = lambda p: (rel_prefix.rstrip("/") + "/" + p).lstrip("/") if p else rel_prefix

    def node(nid: str, name: str, ntype: str, path: str) -> str:
        if nid not in nodes:
            nodes[nid] = (nid, name, ntype, path)
        return nid

    def edge(src: str, tgt: str, etype: str) -> None:
        edges.append((src, tgt, etype))

    root_id = node(f"takeout:{export_id}:L0:{audience}", f"takeout {export_id} ({audience})", "TakeoutExport", rel("MANIFEST.json"))
    seen_era = set()

    def era(product_id: str, bucket: str) -> str:
        b = str(bucket or "UNDATED")
        eid = node(f"takeout:{export_id}:bucket:{b}", b, "Era" if re.match(r"^ERA-\d+$", b) else "Gap", rel(""))
        if (product_id, eid) not in seen_era:
            seen_era.add((product_id, eid))
            edge(product_id, eid, "CONTAINS")
        return eid

    def mentions(src: str, concepts) -> None:
        for c in sorted({str(x) for x in (concepts or []) if str(x).strip()}):
            edge(src, node(_concept_id(c), c, "Concept", ""), "MENTIONS")

    for product in sorted(os.listdir(root)):
        pdir = os.path.join(root, product)
        if not os.path.isdir(pdir) or not os.path.isfile(os.path.join(pdir, "MANIFEST.json")):
            continue
        pid = node(f"takeout:{export_id}:L1:{product}", f"takeout {product}", "TakeoutProduct", rel(f"{product}/MANIFEST.json"))
        edge(root_id, pid, "CONTAINS")
        cards = []
        for dirpath, dirnames, filenames in os.walk(pdir):
            dirnames.sort()
            for fn in sorted(filenames):
                if fn == "CARD.md" or fn.endswith(".card.md"):
                    full = os.path.join(dirpath, fn)
                    with open(full, "r", encoding="utf-8") as f:
                        parsed = parse_card(f.read())
                    if parsed:
                        cards.append((os.path.relpath(full, root).replace("\\", "/"), parsed[0]))
        col_of_dir: Dict[str, str] = {}
        for path, fm in cards:  # collections first
            if fm.get("layer") != "L2":
                continue
            cid = node(fm["node_id"], str(fm.get("title") or fm.get("topic") or f"collection {fm['id'][:8]}"), "TakeoutCollection", rel(path))
            edge(era(pid, fm.get("bucket")), cid, "CONTAINS")
            mentions(cid, fm.get("concepts"))
            col_of_dir[os.path.dirname(path)] = cid
        for path, fm in cards:
            if fm.get("layer") != "L3":
                continue
            iid = node(fm["node_id"], f"takeout {fm.get('product', product)} {fm['id'][:8]}", "TakeoutItem", rel(path))
            d = os.path.dirname(path)
            parent = col_of_dir.get(d) or col_of_dir.get(os.path.dirname(d))  # notebooklm: <nb>/sources/
            edge(parent or era(pid, fm.get("bucket")), iid, "CONTAINS")
            mentions(iid, fm.get("concepts"))
            for sid in fm.get("inspired") or []:
                links.append((iid, str(sid)[:8]))
    return {
        "nodes": sorted(nodes.values()),
        "edges": sorted(set(edges)),
        "source_links": sorted(set(links)),
    }
