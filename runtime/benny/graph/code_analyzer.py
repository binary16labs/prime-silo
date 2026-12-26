import logging
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

import pathspec
import tree_sitter_javascript as tsjavascript
import tree_sitter_python as tspython
import tree_sitter_typescript as ts_ts
from tree_sitter import Language, Parser, QueryCursor

from benny.core.workspace import load_manifest
from benny.graph.takeout_spine import TAKEOUT_TYPES, is_spine_root, read_spine

logger = logging.getLogger(__name__)

# T-050 F6f: progress cadence and write batch size for the code scan.
PROGRESS_EVERY_FILES = 100
SAVE_BATCH = 500

# --- Language Setup ---
LANGUAGES = {
    ".py": Language(tspython.language()),
    ".js": Language(tsjavascript.language()),
    ".jsx": Language(tsjavascript.language()),
    ".ts": Language(ts_ts.language_typescript()),
    ".tsx": Language(ts_ts.language_tsx()),
}

DOC_EXTENSIONS = {".md", ".pdf", ".txt"}
# T-059b: a Takeout spine tree linked into the workspace joins the same scan (one snapshot).
TAKEOUT_LINK = "src/takeout"

# --- UML Pattern Queries ---
# These extract Classes, Functions, Inheritance, Imports, and Call Sites
QUERIES = {
    "python": """
        (class_definition
          name: (identifier) @class_name
          superclasses: (argument_list (identifier) @parent_name)?
        )

        (function_definition
          name: (identifier) @function_name
        )

        (import_statement) @import
        (import_from_statement) @import

        (call function: (identifier) @call_target)
        (call function: (attribute attribute: (identifier) @call_target))
    """,
    "typescript": """
        (class_declaration
          name: (type_identifier) @class_name
          (class_heritage (_)? @parent_name)?
        )

        (function_declaration
          name: (identifier) @function_name
        )

        (method_definition
          name: (property_identifier) @method_name
        )

        (interface_declaration
          name: (type_identifier) @interface_name
        )

        (import_statement) @import

        (call_expression function: (identifier) @call_target)
        (call_expression function: (member_expression property: (property_identifier) @call_target))
    """,
    "javascript": """
        (class_declaration
          name: (identifier) @class_name
          (class_heritage (_)? @parent_name)?
        )

        (function_declaration
          name: (identifier) @function_name
        )

        (method_definition
          name: (property_identifier) @method_name
        )

        (import_statement) @import

        (call_expression function: (identifier) @call_target)
        (call_expression function: (member_expression property: (property_identifier) @call_target))
    """,
}


class CodeNode:
    def __init__(
        self,
        id: str,
        name: str,
        type: str,
        file_path: str,
        metadata: Dict[str, Any] = None,
        ast_range_start: Optional[list] = None,
        ast_range_end: Optional[list] = None,
    ):
        self.id = id
        self.name = name
        self.type = type  # File, Class, Function, Interface
        self.file_path = file_path
        self.metadata = metadata or {}
        self.ast_range_start = ast_range_start  # [line, col] from Tree-sitter
        self.ast_range_end = ast_range_end  # [line, col] from Tree-sitter


class CodeEdge:
    def __init__(self, source: str, target: str, type: str, metadata: Dict[str, Any] = None):
        self.source = source
        self.target = target
        self.type = type  # DEFINES, CALLS, INHERITS, DEPENDS_ON
        self.metadata = metadata or {}


class CodeGraphAnalyzer:
    def __init__(self, workspace_root: str):
        self.workspace_root = Path(workspace_root)
        self.nodes: Dict[str, CodeNode] = {}
        self.edges: List[CodeEdge] = []
        self.parsers: Dict[str, Parser] = {}
        self.source_links: List[tuple] = []  # T-059b: (CodeEntity id, Source sid8) INSPIRED links
        self.takeout_roots: List[str] = []

        for ext, lang in LANGUAGES.items():
            parser = Parser(lang)
            self.parsers[ext] = parser

        self.ignore_patterns = self._load_ignore_patterns()

    def _load_ignore_patterns(self) -> pathspec.PathSpec:
        """Load patterns from manifest and .gitignore into a PathSpec object"""
        patterns = [".git", "node_modules", "__pycache__", "dist", "build", ".venv", "venv"]

        # 1. Try to load from manifest
        try:
            # convention: workspace/ID/...
            parts = self.workspace_root.parts
            if "workspace" in parts:
                ws_idx = parts.index("workspace")
                if len(parts) > ws_idx + 1:
                    ws_id = parts[ws_idx + 1]
                    manifest = load_manifest(ws_id)
                    if hasattr(manifest, "exclude_patterns"):
                        patterns.extend(manifest.exclude_patterns)
        except Exception:
            pass

        # 2. Try to load from .gitignore
        gitignore_path = self.workspace_root / ".gitignore"
        if gitignore_path.exists():
            try:
                with open(gitignore_path, "r") as f:
                    patterns.extend(f.readlines())
            except Exception:
                pass

        return pathspec.PathSpec.from_lines("gitwildmatch", patterns)

    def _should_ignore(self, file_path: str) -> bool:
        """Check if a path matches the pathspec ignore patterns"""
        rel_path = os.path.relpath(file_path, self.workspace_root).replace("\\", "/")
        return self.ignore_patterns.match_file(rel_path)

    def _get_node_id(self, file_path: str, name: str = None) -> str:
        rel_path = os.path.relpath(file_path, self.workspace_root)
        if name:
            return f"{rel_path}::{name}".replace("\\", "/")
        return rel_path.replace("\\", "/")

    def analyze_workspace(
        self, sub_dir: str = "", deep_scan: bool = True, on_progress=None
    ) -> Dict[str, Any]:
        """Recursively analyze the workspace starting from sub_dir.

        on_progress(msg) is called every PROGRESS_EVERY_FILES files (T-050 F6f) so a
        long scan shows it is alive; a caller's stall detector needs real movement.
        """
        start_path = self.workspace_root / sub_dir
        if not start_path.exists():
            raise ValueError(f"Path does not exist: {start_path}")
        seen_files = 0

        for root, dirs, files in os.walk(start_path):
            # Dynamic Ignore Check for Directories
            dirs[:] = [d for d in dirs if not self._should_ignore(os.path.join(root, d))]
            # T-059b: a takeout.spine/1 tree is read by its frontmatter, not walked as files.
            if is_spine_root(root):
                self._read_takeout(root)
                dirs[:] = []
                continue

            # Create Folder Node for 'root'
            rel_root = os.path.relpath(root, self.workspace_root).replace("\\", "/")
            if rel_root != ".":
                if rel_root not in self.nodes:
                    self.nodes[rel_root] = CodeNode(
                        rel_root, os.path.basename(root), "Folder", rel_root
                    )

                # Link Parent Folder -> Current Folder
                parent_dir = os.path.dirname(rel_root)
                if parent_dir and parent_dir != ".":
                    if parent_dir not in self.nodes:
                        self.nodes[parent_dir] = CodeNode(
                            parent_dir, os.path.basename(parent_dir), "Folder", parent_dir
                        )
                    self.edges.append(CodeEdge(parent_dir, rel_root, "DEFINES"))

            for file in files:
                full_path = os.path.join(root, file)
                if self._should_ignore(full_path):
                    continue

                ext = os.path.splitext(file)[1].lower()
                seen_files += 1
                if on_progress and seen_files % PROGRESS_EVERY_FILES == 0:
                    on_progress(f"analyzing: {seen_files} files")
                if ext in self.parsers:
                    file_node_id = self._analyze_file(full_path, ext, deep_scan=deep_scan)
                    # Link Folder -> File
                    if rel_root != "." and file_node_id:
                        self.edges.append(CodeEdge(rel_root, file_node_id, "DEFINES"))
                elif ext in DOC_EXTENSIONS:
                    file_node_id = self._get_node_id(full_path)
                    rel_path = os.path.relpath(full_path, self.workspace_root).replace("\\", "/")
                    if file_node_id not in self.nodes:
                        self.nodes[file_node_id] = CodeNode(
                            file_node_id, os.path.basename(full_path), "Documentation", rel_path
                        )
                    if rel_root != "." and file_node_id:
                        self.edges.append(CodeEdge(rel_root, file_node_id, "CONTAINS"))

        # T-059b: the linked spine (opt-in: present only when LONGVIEW_TAKEOUT_SPINE was set).
        link = self.workspace_root / TAKEOUT_LINK
        if link.is_dir() and is_spine_root(str(link)) and str(link) not in self.takeout_roots:
            self._read_takeout(str(link))

        return {
            "nodes": [vars(n) for n in self.nodes.values()],
            "edges": [vars(e) for e in self.edges],
        }

    def _read_takeout(self, root: str) -> None:
        """T-059b: add one spine tree's typed nodes, CONTAINS/MENTIONS edges and INSPIRED links."""
        self.takeout_roots.append(root)
        rel_prefix = os.path.relpath(root, self.workspace_root).replace("\\", "/")
        spine = read_spine(root, rel_prefix)
        for nid, name, ntype, fpath in spine["nodes"]:
            if nid not in self.nodes:
                self.nodes[nid] = CodeNode(nid, name, ntype, fpath)
        for src, tgt, etype in spine["edges"]:
            self.edges.append(CodeEdge(src, tgt, etype))
        self.source_links.extend(spine["source_links"])

    def _analyze_file(self, file_path: str, ext: str, deep_scan: bool = True) -> str:
        parser = self.parsers[ext]
        rel_path = os.path.relpath(file_path, self.workspace_root).replace("\\", "/")

        # Create File Node
        file_node_id = self._get_node_id(file_path)
        if file_node_id not in self.nodes:
            self.nodes[file_node_id] = CodeNode(
                file_node_id, os.path.basename(file_path), "File", rel_path
            )

        if not deep_scan:
            return file_node_id

        with open(file_path, "rb") as f:
            content = f.read()
            tree = parser.parse(content)

        lang_key = (
            "python" if ext == ".py" else "typescript" if ext in [".ts", ".tsx"] else "javascript"
        )
        query_str = QUERIES.get(lang_key)

        if not query_str:
            return file_node_id

        # Tree-sitter 0.25.2 requires Query constructor
        from tree_sitter import Query

        query = Query(LANGUAGES[ext], query_str)
        cursor = QueryCursor(query)
        # captures() returns a dictionary of lists in 0.25.2
        captures = cursor.captures(tree.root_node)

        # Process symbols in document order.
        # Flatten captures dict (tag -> [Node]) into (start_byte, tag, node) and sort
        # so that current_class is always set before method_name/parent_name are processed.
        all_captures = []
        for cap_tag, cap_nodes in captures.items():
            for cap_node in cap_nodes:
                all_captures.append((cap_node.start_byte, cap_tag, cap_node))
        all_captures.sort(key=lambda x: x[0])

        current_class = None

        for _, tag, node in all_captures:
            name = content[node.start_byte : node.end_byte].decode("utf-8", errors="replace")

            if tag in ["class_name", "interface_name"]:
                node_type = "Class" if tag == "class_name" else "Interface"
                symbol_id = self._get_node_id(file_path, name)
                if symbol_id not in self.nodes:
                    self.nodes[symbol_id] = CodeNode(
                        symbol_id,
                        name,
                        node_type,
                        rel_path,
                        ast_range_start=list(node.start_point),
                        ast_range_end=list(node.end_point),
                    )
                    # Edge: File -> Class/Interface
                    self.edges.append(CodeEdge(file_node_id, symbol_id, "DEFINES"))
                current_class = symbol_id

            elif tag in ["function_name", "method_name"]:
                node_type = "Function"
                symbol_id = self._get_node_id(file_path, name)
                if symbol_id not in self.nodes:
                    self.nodes[symbol_id] = CodeNode(
                        symbol_id,
                        name,
                        node_type,
                        rel_path,
                        ast_range_start=list(node.start_point),
                        ast_range_end=list(node.end_point),
                    )
                    # Edge: Class -> Method, or File -> top-level Function
                    parent_id = (
                        current_class if (current_class and tag == "method_name") else file_node_id
                    )
                    self.edges.append(CodeEdge(parent_id, symbol_id, "DEFINES"))

            elif tag == "parent_name":
                # Inheritance: current class extends this parent
                if current_class:
                    target_id = f"virtual::{name}"
                    if target_id not in self.nodes:
                        self.nodes[target_id] = CodeNode(
                            target_id, name, "ExternalClass", "unknown"
                        )
                    self.edges.append(CodeEdge(current_class, target_id, "INHERITS"))

            elif tag == "import":
                # Create a unique Import node per import statement so the Neo4j
                # MATCH (t:CodeEntity) in save_to_neo4j can resolve both sides of the edge.
                import_id = f"import::{file_node_id}::{node.start_byte}"
                first_line = name.strip().split("\n")[0][:80]
                if import_id not in self.nodes:
                    self.nodes[import_id] = CodeNode(
                        import_id,
                        first_line,
                        "Import",
                        rel_path,
                        ast_range_start=list(node.start_point),
                        ast_range_end=list(node.end_point),
                    )
                self.edges.append(CodeEdge(file_node_id, import_id, "DEPENDS_ON", {"raw": name}))

            elif tag == "call_target":
                # Emit CALLS only when the callee is a known symbol in this scan.
                # Single-pass: covers calls to functions defined earlier in the file.
                callee_id = self._get_node_id(file_path, name)
                caller_id = current_class or file_node_id
                if callee_id in self.nodes and caller_id != callee_id:
                    self.edges.append(CodeEdge(caller_id, callee_id, "CALLS"))

        return file_node_id

    def save_to_neo4j(
        self,
        workspace: str,
        snapshot_id: str,
        name: Optional[str] = None,
        on_progress=None,
        batch_size: int = SAVE_BATCH,
    ):
        """Sync the analyzed graph to Neo4j as a unique snapshot.

        T-050 F6f (C2, 2026-12-21): this used one round trip per node and per edge (tens of
        thousands for prime-silo) and matched edge ends with no index on CodeEntity.id. Rows
        now go in UNWIND batches of batch_size, behind an index, with progress per batch.
        """
        from ..core.graph_db import create_code_scan, write_session

        # 1. Register the scan snapshot
        create_code_scan(snapshot_id, workspace, str(self.workspace_root), name)

        node_rows = [
            {
                "id": node.id,
                "name": node.name,
                "type": node.type,
                "path": node.file_path,
                "ast_start": node.ast_range_start,
                "ast_end": node.ast_range_end,
            }
            for node in self.nodes.values()
        ]
        edge_rows = [{"src": e.source, "tgt": e.target, "rel_type": e.type} for e in self.edges]

        with write_session() as session:
            try:
                session.run(
                    "CREATE INDEX code_entity_scan_id IF NOT EXISTS "
                    "FOR (n:CodeEntity) ON (n.id, n.workspace, n.snapshot_id)"
                )
            except Exception as e:  # an index is a speed-up, never a reason to fail the scan
                logger.warning("CodeEntity index not created: %s", e)

            # 2. Add CodeEntity Nodes and link to Concepts
            for i in range(0, len(node_rows), batch_size):
                session.run(
                    """
                    UNWIND $rows AS row
                    MERGE (n:CodeEntity {id: row.id, workspace: $ws, snapshot_id: $snap})
                    ON CREATE SET n.name = row.name, n.type = row.type, n.file_path = row.path,
                                  n.created_at = datetime(),
                                  n.ast_range_start = row.ast_start,
                                  n.ast_range_end   = row.ast_end
                    ON MATCH SET  n.name = row.name, n.type = row.type, n.file_path = row.path,
                                  n.updated_at = datetime(),
                                  n.ast_range_start = row.ast_start,
                                  n.ast_range_end   = row.ast_end
                    WITH n, row
                    // Auto-align Documentation nodes to Document label for Knowledge Graph unify
                    FOREACH (ignoreMe IN CASE WHEN row.type = 'Documentation' THEN [1] ELSE [] END | SET n:Document)

                    // T-059b: Takeout structure nodes are not concepts (their names are ids/labels)
                    WITH n, row WHERE NOT row.type IN $takeout_types
                    MERGE (c:Concept {name: row.name, workspace: $ws})
                    ON CREATE SET c.node_type = 'Concept', c.created_at = datetime()
                    ON MATCH SET  c.updated_at = datetime()
                    MERGE (n)-[:REPRESENTS]->(c)
                """,
                    rows=node_rows[i : i + batch_size],
                    ws=workspace,
                    snap=snapshot_id,
                    takeout_types=sorted(TAKEOUT_TYPES),
                )
                if on_progress:
                    on_progress(f"saving nodes: {min(i + batch_size, len(node_rows))}/{len(node_rows)}")

            # 3. Add internal code relationships (DEFINES, CALLS, etc)
            for i in range(0, len(edge_rows), batch_size):
                session.run(
                    """
                    UNWIND $rows AS row
                    MATCH (s:CodeEntity {id: row.src, workspace: $ws, snapshot_id: $snap})
                    MATCH (t:CodeEntity {id: row.tgt, workspace: $ws, snapshot_id: $snap})
                    MERGE (s)-[r:CODE_REL {type: row.rel_type}]->(t)
                    ON CREATE SET r.snapshot_id = $snap, r.created_at = datetime()
                    ON MATCH SET  r.snapshot_id = $snap, r.updated_at = datetime()
                """,
                    rows=edge_rows[i : i + batch_size],
                    ws=workspace,
                    snap=snapshot_id,
                )
                if on_progress:
                    on_progress(f"saving links: {min(i + batch_size, len(edge_rows))}/{len(edge_rows)}")

            # 4. T-059b: INSPIRED links from Takeout items to session Source nodes that ALREADY
            #    exist in this workspace (design v2: never a stub to a session the workspace lacks).
            link_rows = [{"id": a, "sid8": b} for a, b in getattr(self, "source_links", [])]
            for i in range(0, len(link_rows), batch_size):
                session.run(
                    """
                    UNWIND $rows AS row
                    MATCH (n:CodeEntity {id: row.id, workspace: $ws, snapshot_id: $snap})
                    MATCH (s:Source {workspace: $ws})
                    WHERE s.name = row.sid8 OR s.name STARTS WITH ('longview_card_' + row.sid8)
                    MERGE (n)-[r:CODE_REL {type: 'INSPIRED'}]->(s)
                    ON CREATE SET r.snapshot_id = $snap, r.created_at = datetime()
                    ON MATCH SET  r.snapshot_id = $snap, r.updated_at = datetime()
                """,
                    rows=link_rows[i : i + batch_size],
                    ws=workspace,
                    snap=snapshot_id,
                )


def get_workspace_graph(
    workspace_id: str, snapshot_id: Optional[str] = None, path_filter: Optional[str] = None
):
    """Fetch the code graph from Neo4j in a format suited for Three.js"""
    from ..core.graph_db import read_session

    with read_session() as session:
        # If no snapshot_id provided, find the most recent one for this workspace
        if not snapshot_id:
            latest_res = session.run(
                """
                MATCH (s:CodeScan {workspace: $ws})
                RETURN s.scan_id AS scan_id
                ORDER BY s.created_at DESC
                LIMIT 1
            """,
                ws=workspace_id,
            )
            record = latest_res.single()
            if record:
                snapshot_id = record["scan_id"]
            else:
                return {"nodes": [], "edges": []}

        # Scoped query: n must match path, but m can be anything if linked from n
        query = """
            MATCH (n:CodeEntity {workspace: $ws, snapshot_id: $snap})
            WHERE ($path IS NULL OR n.file_path STARTS WITH $path)
            OPTIONAL MATCH (n)-[r:CODE_REL {snapshot_id: $snap}]->(m:CodeEntity {workspace: $ws, snapshot_id: $snap})
            RETURN n, r, m
        """

        result = session.run(query, ws=workspace_id, snap=snapshot_id, path=path_filter)

        nodes = {}
        edges = []

        for record in result:
            n = record["n"]
            if n.element_id not in nodes:
                nodes[n.element_id] = {
                    "id": n["id"],
                    "name": n["name"],
                    "type": n["type"],
                    "path": n["file_path"],
                    "elementId": n.element_id,
                }

            r = record["r"]
            m = record["m"]
            if r and m:
                edges.append(
                    {"source": n["id"], "target": m["id"], "type": r["type"], "metadata": dict(r)}
                )

        return {"nodes": list(nodes.values()), "edges": edges}


def list_workspace_dirs(workspace_root: str) -> List[str]:
    """Helper to list directories for picker"""
    root = Path(workspace_root)
    dirs = ["/"]
    for p in root.rglob("*"):
        if (
            p.is_dir()
            and not any(part.startswith(".") for part in p.parts)
            and "node_modules" not in p.parts
        ):
            dirs.append(str(p.relative_to(root)).replace("\\", "/"))
    return sorted(dirs)
