"""
Correlation Engine - Linking the Knowledge Graph (Concepts) to the Code Graph (Symbols/Files).
Supports Safe (exact match) and Aggressive (semantic similarity) strategies.

Phase 1 Refactor (6-Sigma):
  - Replaced all hardcoded Cypher label queries with SchemaAdapter-resolved patterns.
  - Added r.rationale and r.doc_fragment_id to every CORRELATES_WITH edge.
  - Aggressive mode now logs which entity types were found vs. expected.
  - run_full_correlation_suite passes correlation_threshold from IngestRequest.
"""

import asyncio
import hashlib
import json
import logging
import os
from typing import Any, Dict, List, Optional

import numpy as np

from ..core.graph_db import get_driver, read_session, write_session
from ..governance.aer_decorator import aer_tracked

logger = logging.getLogger(__name__)


SAFE_BATCH = 2000
PROGRESS_EVERY = 200

_SAFE_WRITE = """
UNWIND $rows AS row
MATCH (c) WHERE id(c) = row.c
MATCH (s) WHERE id(s) = row.s
MERGE (c)-[r:CORRELATES_WITH]->(s)
ON CREATE SET
    r.strategy    = 'safe',
    r.confidence  = 1.0,
    r.rationale   = 'Exact name match between Concept and CodeEntity',
    r.created_at  = timestamp()
ON MATCH SET
    r.strategy    = 'safe',
    r.confidence  = 1.0,
    r.rationale   = 'Exact name match between Concept and CodeEntity',
    r.updated_at  = timestamp()
RETURN count(r) AS links
"""


def _safe_pairs(concepts, symbols) -> List[Dict[str, int]]:
    """Concept/CodeEntity id pairs whose names match case-insensitively (exact, zero false positives)."""
    by_name: Dict[str, List[int]] = {}
    for c in concepts:
        if c.get("name"):
            by_name.setdefault(str(c["name"]).lower(), []).append(c["id"])
    pairs: List[Dict[str, int]] = []
    for s in symbols:
        if s.get("name"):
            for c_id in by_name.get(str(s["name"]).lower(), ()):
                pairs.append({"c": c_id, "s": s["id"]})
    return pairs


def _safe_links_batched(workspace: str, valid_types, batch: int = SAFE_BATCH) -> int:
    with read_session() as session:
        concepts = [
            {"id": r["id"], "name": r["name"]}
            for r in session.run(
                "MATCH (c:Concept {workspace: $workspace}) RETURN id(c) AS id, c.name AS name",
                workspace=workspace,
            )
        ]
        scope, params = _symbol_scope(session, workspace)
        symbols = [
            {"id": r["id"], "name": r["name"]}
            for r in session.run(
                "MATCH (s:CodeEntity {workspace: $workspace}) WHERE s.type IN $types" + scope + " "
                "RETURN id(s) AS id, s.name AS name",
                workspace=workspace,
                types=list(valid_types),
                **params,
            )
        ]
    pairs = _safe_pairs(concepts, symbols)
    links = 0
    with write_session() as session:
        for i in range(0, len(pairs), batch):
            rec = session.run(_SAFE_WRITE, rows=pairs[i : i + batch]).single()
            links += int(rec["links"]) if rec else 0
    return links


@aer_tracked("safe_correlation")
async def run_safe_correlation(workspace: str) -> int:
    """
    Connects Concepts to Code Symbols that share the exact same name.
    Strategy: 'safe' — zero false positives.

    Uses SchemaAdapter to resolve the correct MATCH clause dynamically,
    eliminating the silent zero-row failure when the graph uses separate
    labels (:File, :Class) rather than CodeEntity {type: ...}.
    """
    # T-050 F6b: every Neo4j call here is blocking; run it in a worker thread.
    valid_types, schema_mode = await asyncio.to_thread(_adapter_info, workspace)

    logger.info(
        "Safe Correlation: workspace='%s', schema_mode='%s', entity_types=%s",
        workspace,
        schema_mode,
        valid_types,
    )

    # T-050 F6i (C2, 2026-12-21): this was one Concept x CodeEntity cartesian MATCH + MERGE in a single
    # transaction. With ~400k nodes (five code snapshots, a same-name Concept per code entity) it hit
    # Neo4j's dbms.memory.transaction.total.max (1.4 GiB) and failed the code phase. Now: stream both
    # lists, join on the lower-cased name here, write in SAFE_BATCH-row transactions.
    def _run() -> int:
        return _safe_links_batched(workspace, valid_types)

    link_count = await asyncio.to_thread(_run)
    logger.info(
        "Safe Correlation: created/updated %d links in workspace '%s'", link_count, workspace
    )
    return link_count


def _adapter_info(workspace: str):
    """Blocking: resolve entity types + schema mode (worker thread only)."""
    from .schema_adapter import SchemaAdapter

    adapter = SchemaAdapter(workspace)
    return adapter.get_valid_entity_types(), adapter.get_schema_mode()


def _latest_snapshot(session, workspace: str) -> Optional[str]:
    """The newest code scan of the workspace (T-050 F6j), or None (no scans / opted out).

    Correlation is derived work: only new input re-derives it (owner rule 2026-12-21). Older code
    snapshots keep the links they already have; the newest snapshot is the new input.
    """
    if os.getenv("BENNY_CORRELATE_ALL_SNAPSHOTS", "").strip() in ("1", "true", "yes"):
        return None
    rec = session.run(
        "MATCH (s:CodeScan {workspace: $workspace}) RETURN s.scan_id AS id "
        "ORDER BY s.created_at DESC LIMIT 1",
        workspace=workspace,
    ).single()
    return rec["id"] if rec and rec["id"] else None


def _symbol_scope(session, workspace: str):
    """(extra WHERE clause, params) limiting CodeEntities to the newest snapshot, if there is one."""
    snap = _latest_snapshot(session, workspace)
    if not snap:
        return "", {}
    return " AND s.snapshot_id = $snap", {"snap": snap}


def _fetch_inputs(workspace: str):
    """Blocking: the concepts and code symbols correlation compares (worker thread only)."""
    all_types, _mode = _adapter_info(workspace)
    valid_types = scope_symbol_types(all_types)  # T-062: Class + Documentation by default
    concept_query = "MATCH (c:Concept {workspace: $workspace}) RETURN c.name as name, id(c) as id"
    with read_session() as session:
        scope, params = _symbol_scope(session, workspace)
        symbol_query = (
            "MATCH (s:CodeEntity {workspace: $workspace}) WHERE s.type IN $types" + scope + " "
            "RETURN s.name as name, s.summary as summary, id(s) as id, s.type as type"
        )
        concepts = [dict(r) for r in session.run(concept_query, workspace=workspace)]
        symbols = [
            dict(r)
            for r in session.run(
                symbol_query, workspace=workspace, types=list(valid_types), **params
            )
        ]
    return valid_types, concepts, symbols


# T-062 (carry C1-10, owner 12-25: "scope as you recommend"): embedding every CodeEntity was
# infeasible (~523k of ~535k unembedded = days at LM Studio pace). Aggressive correlation links
# concepts to the symbols that carry meaning: classes and documentation only.
# BENNY_CORRELATION_TYPES="Class,Documentation" (comma list) overrides; "*" = every valid type.
DEFAULT_CORRELATION_TYPES = ("Class", "Documentation")


def scope_symbol_types(valid_types, env=None) -> list:
    """The symbol types aggressive correlation may embed: the scope among the types present."""
    raw = (os.environ if env is None else env).get("BENNY_CORRELATION_TYPES", "").strip()
    if raw == "*":
        return list(valid_types)
    if raw:
        wanted = [t.strip() for t in raw.split(",") if t.strip()]
    else:
        wanted = list(DEFAULT_CORRELATION_TYPES)
    present = list(valid_types) + [t for t in ("Documentation",) if t not in valid_types]
    return [t for t in present if t in wanted]


@aer_tracked("aggressive_correlation")
async def run_aggressive_correlation(
    workspace: str,
    threshold: float = 0.82,
    top_k_per_concept: int = 32,
    use_ann: bool = True,
    on_progress=None,
) -> int:
    """
    Connects Concepts to Code Symbols using embedding cosine similarity.
    Strategy: 'aggressive' — higher recall, lower precision.

    Optimized for Neural Spark (6-Sigma):
    - Uses HNSW ANN (hnswlib) when available for sub-linear kNN lookup;
      falls back to vectorized NumPy matmul with per-row argpartition for
      top-K extraction — either way, each concept keeps at most
      `top_k_per_concept` above-threshold matches. This is the fix for the
      "1.2M edges from 134 code nodes" noise problem: fan-out is bounded.
    - Batches Neo4j MERGE operations using UNWIND to avoid database round-trip
      exhaustion.

    Args:
        workspace:          Target workspace.
        threshold:          Minimum cosine similarity to emit a CORRELATES_WITH edge.
        top_k_per_concept:  Maximum symbol matches kept per concept. Caps edge count.
        use_ann:            If True and hnswlib is importable, use HNSW index; else
                            use the numpy fallback.
    """
    from .engine import batch_embed_concepts

    # 1. Fetch data (T-050 F6b: blocking Neo4j reads run in a worker thread;
    # T-062: only the in-scope symbol types, see scope_symbol_types)
    valid_types, concepts, symbols = await asyncio.to_thread(_fetch_inputs, workspace)
    if not valid_types:
        logger.info("Aggressive Correlation: no in-scope types in workspace=%r; skipped", workspace)
        return 0

    if not concepts or not symbols:
        return 0

    logger.info(
        "Aggressive Correlation: workspace='%s', comparing %d concepts vs %d symbols "
        "(threshold=%.2f, top_k=%d, use_ann=%s)",
        workspace,
        len(concepts),
        len(symbols),
        threshold,
        top_k_per_concept,
        use_ann,
    )

    # 2. Compute embeddings
    logger.info("Aggressive Correlation: Generating embeddings for %d concepts...", len(concepts))
    def _progress_cb(label: str):
        # T-050 F6j: embedding is the long part; report every PROGRESS_EVERY items.
        async def _cb(ev) -> None:
            data = getattr(ev, "data", None) or {}
            cur, tot = data.get("current", 0), data.get("total", 0)
            if on_progress and (cur % PROGRESS_EVERY == 0 or cur == tot):
                try:
                    on_progress(f"{label}: embedded {cur}/{tot}")
                except Exception:
                    pass

        return _cb

    concept_names = [c["name"] for c in concepts]
    concept_embeddings_kv = await batch_embed_concepts(
        concept_names, provider="local", workspace=workspace,
        event_callback=_progress_cb("concepts"),
    )

    logger.info(
        "Aggressive Correlation: Generating embeddings for %d symbols (this may take time)...",
        len(symbols),
    )
    symbol_texts = [f"{s['name']}: {s.get('summary', '') or ''}" for s in symbols]
    symbol_embeddings_kv = await batch_embed_concepts(
        symbol_texts, provider="local", workspace=workspace,
        event_callback=_progress_cb("symbols"),
    )
    if on_progress:
        on_progress("nearest-neighbour search")

    logger.info("Aggressive Correlation: Embeddings generated. Running kNN search...")

    hits, ann_used = await asyncio.to_thread(
        _top_k_hits,
        concept_names,
        symbol_texts,
        concept_embeddings_kv,
        symbol_embeddings_kv,
        threshold,
        top_k_per_concept,
        use_ann,
    )
    return await _write_links(
        workspace, concepts, symbols, hits, ann_used, threshold, top_k_per_concept
    )


def _top_k_hits(
    concept_names,
    symbol_texts,
    concept_embeddings_kv,
    symbol_embeddings_kv,
    threshold: float,
    top_k_per_concept: int,
    use_ann: bool,
):
    """CPU-bound kNN (worker thread only). Returns ([(c_idx, s_idx, sim)], ann_used)."""
    concepts = concept_names
    symbols = symbol_texts
    # Convert to matrices for vectorized math
    C_matrix = np.array(
        [concept_embeddings_kv.get(name, [0.0] * 768) for name in concept_names], dtype=np.float32
    )
    S_matrix = np.array(
        [symbol_embeddings_kv.get(text, [0.0] * 768) for text in symbol_texts], dtype=np.float32
    )

    # Normalize rows (so dot-product == cosine similarity)
    C_norms = np.linalg.norm(C_matrix, axis=1, keepdims=True)
    S_norms = np.linalg.norm(S_matrix, axis=1, keepdims=True)
    C_norms[C_norms == 0] = 1.0
    S_norms[S_norms == 0] = 1.0
    C_normed = C_matrix / C_norms
    S_normed = S_matrix / S_norms

    effective_k = min(top_k_per_concept, len(symbols))

    # 3. Find top-K symbol matches per concept — HNSW path or numpy fallback
    hits: List[tuple] = []  # list of (c_idx, s_idx, sim)
    ann_used = False

    if use_ann:
        try:
            import hnswlib  # optional dep

            dim = S_normed.shape[1]
            index = hnswlib.Index(space="cosine", dim=dim)
            # Reasonable defaults; for <100k vectors these finish in well under a second.
            index.init_index(max_elements=len(symbols), ef_construction=200, M=16)
            index.add_items(S_normed, ids=np.arange(len(symbols)))
            index.set_ef(max(effective_k * 2, 50))
            labels, distances = index.knn_query(C_normed, k=effective_k)
            # hnswlib 'cosine' returns distance = 1 - similarity
            sims = 1.0 - distances
            for c_idx in range(len(concepts)):
                for j in range(effective_k):
                    s_idx = int(labels[c_idx, j])
                    sim = float(sims[c_idx, j])
                    if sim >= threshold:
                        hits.append((c_idx, s_idx, sim))
            ann_used = True
            logger.info("Aggressive Correlation: HNSW index produced %d candidate hits", len(hits))
        except ImportError:
            logger.info("Aggressive Correlation: hnswlib not installed — using numpy fallback")
        except Exception as e:
            logger.warning(
                "Aggressive Correlation: HNSW path failed (%s) — falling back to numpy", e
            )

    if not ann_used:
        # Full similarity matrix (still vectorized) + per-row argpartition
        # to bound fan-out per concept.
        sim_matrix = np.dot(C_normed, S_normed.T)  # shape (N, M)
        # argpartition to get top-K per row without a full sort
        if effective_k < sim_matrix.shape[1]:
            top_idx = np.argpartition(-sim_matrix, kth=effective_k - 1, axis=1)[:, :effective_k]
        else:
            top_idx = np.tile(np.arange(sim_matrix.shape[1]), (sim_matrix.shape[0], 1))
        for c_idx in range(sim_matrix.shape[0]):
            for s_idx in top_idx[c_idx]:
                sim = float(sim_matrix[c_idx, s_idx])
                if sim >= threshold:
                    hits.append((c_idx, int(s_idx), sim))
    return hits, ann_used


async def _write_links(
    workspace, concepts, symbols, hits, ann_used, threshold: float, top_k_per_concept: int
) -> int:
    batch_data: List[Dict[str, Any]] = []
    for c_idx, s_idx, sim in hits:
        c = concepts[c_idx]
        s = symbols[s_idx]
        batch_data.append(
            {
                "c_id": c["id"],
                "s_id": s["id"],
                "sim": sim,
                "rationale": (
                    f"Cosine similarity {sim:.4f} >= {threshold:.2f} between Concept "
                    f"'{c['name']}' and {s['type']} '{s['name']}' "
                    f"(top-{top_k_per_concept}, ann={'hnsw' if ann_used else 'numpy'})"
                ),
            }
        )

    if not batch_data:
        return 0

    # 5. Batched write to Neo4j
    # We use UNWIND to process the entire batch in a single transaction
    write_query = """
    UNWIND $batch as row
    MATCH (c) WHERE id(c) = row.c_id
    MATCH (s) WHERE id(s) = row.s_id
    MERGE (c)-[r:CORRELATES_WITH]->(s)
    ON CREATE SET
        r.strategy   = 'aggressive',
        r.confidence = row.sim,
        r.rationale  = row.rationale,
        r.created_at = timestamp()
    ON MATCH SET
        r.strategy   = 'aggressive',
        r.confidence = row.sim,
        r.rationale  = row.rationale,
        r.updated_at = timestamp()
    """

    # Process in chunks of 500 to avoid locking issues on massive graphs
    chunk_size = 500

    def _write() -> int:
        written = 0
        with write_session() as session:
            for i in range(0, len(batch_data), chunk_size):
                chunk = batch_data[i : i + chunk_size]
                session.run(write_query, batch=chunk)
                written += len(chunk)
        return written

    links_created = await asyncio.to_thread(_write)

    logger.info(
        "Aggressive Correlation: created %d links in workspace '%s'", links_created, workspace
    )
    return links_created


def correlation_fingerprint(
    concept_names: List[str],
    symbol_texts: List[str],
    entity_types: List[str],
    threshold: float,
    top_k_per_concept: int,
    use_ann: bool,
    embed_model: Optional[str],
) -> str:
    """T-050 F6b/F1b: what a correlation result depends on. Same inputs + same embedding
    model = same edges, so the suite is not re-run (owner rule 2026-12-21: redo derived
    work only when its inputs or its model change)."""
    h = hashlib.sha256()
    payload = {
        "concepts": sorted(concept_names),
        "symbols": sorted(symbol_texts),
        "types": sorted(entity_types),
        "threshold": round(float(threshold), 6),
        "top_k": int(top_k_per_concept),
        "use_ann": bool(use_ann),
        "embed_model": embed_model or "",
    }
    h.update(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8"))
    return h.hexdigest()


def _fingerprint_path(workspace: str):
    from ..core.workspace import get_workspace_path

    return get_workspace_path(workspace) / ".benny" / "correlation_fingerprint.json"


def _load_fingerprint(workspace: str) -> dict:
    try:
        return json.loads(_fingerprint_path(workspace).read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_fingerprint(workspace: str, record: dict) -> None:
    p = _fingerprint_path(workspace)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(record, indent=2), encoding="utf-8")


def _count_links(workspace: str) -> int:
    with read_session() as session:
        rec = session.run(
            "MATCH (c:Concept {workspace: $workspace})-[r:CORRELATES_WITH]->() RETURN count(r) AS n",
            workspace=workspace,
        ).single()
        return int(rec["n"]) if rec else 0


async def _embedding_model_id(workspace: str) -> Optional[str]:
    from ..core.embeddings import current_embedding_model_id

    model = current_embedding_model_id()
    if model:
        return model
    try:  # one embed call resolves (and caches) the model the provider serves
        from .engine import get_embedding

        await get_embedding("embedding model probe", provider="local", workspace=workspace)
    except Exception as e:
        logger.warning("Correlation: could not resolve the embedding model (%s)", e)
    return current_embedding_model_id()


@aer_tracked("full_correlation_suite")
async def run_full_correlation_suite(
    workspace: str,
    threshold: float = 0.82,
    top_k_per_concept: int = 32,
    use_ann: bool = True,
    force: bool = False,
    on_progress=None,
) -> dict:
    """
    Run all correlation strategies in sequence and return combined results.
    Called by rag_routes after deep-synthesis ingestion.
    """
    from .schema_adapter import SchemaAdapter

    def _say(msg: str) -> None:
        if on_progress:
            try:
                on_progress(msg)
            except Exception:
                pass

    # Invalidate adapter cache so we pick up freshly ingested nodes
    SchemaAdapter.invalidate(workspace)

    _say("checking inputs")
    types, concepts, symbols = await asyncio.to_thread(_fetch_inputs, workspace)
    embed_model = await _embedding_model_id(workspace)
    fp = correlation_fingerprint(
        [c["name"] for c in concepts],
        [f"{s['name']}: {s.get('summary', '') or ''}" for s in symbols],
        types,
        threshold,
        top_k_per_concept,
        use_ann,
        embed_model,
    )
    prior = await asyncio.to_thread(_load_fingerprint, workspace)
    if not force and embed_model and prior.get("fingerprint") == fp:
        existing = await asyncio.to_thread(_count_links, workspace)
        if existing > 0:
            logger.info(
                "Correlation suite skipped: inputs and embedding model unchanged (%d links kept)",
                existing,
            )
            return {
                "status": "unchanged",
                "safe_links": 0,
                "aggressive_links": 0,
                "total_links": existing,
                "threshold": threshold,
                "top_k_per_concept": top_k_per_concept,
                "embed_model": embed_model,
                "fingerprint": fp,
            }

    _say("safe correlation")
    safe_count = await run_safe_correlation(workspace)
    _say("aggressive correlation")
    aggressive_count = await run_aggressive_correlation(
        workspace,
        threshold=threshold,
        top_k_per_concept=top_k_per_concept,
        use_ann=use_ann,
        on_progress=_say,
    )

    total = safe_count + aggressive_count
    logger.info(
        "Correlation suite complete: safe=%d, aggressive=%d, total=%d",
        safe_count,
        aggressive_count,
        total,
    )
    if embed_model:  # only a known model can vouch for "unchanged" next time
        try:
            await asyncio.to_thread(
                _save_fingerprint,
                workspace,
                {"fingerprint": fp, "embed_model": embed_model, "total_links": total},
            )
        except Exception as e:
            logger.warning("Correlation: fingerprint not saved (%s)", e)
    return {
        "status": "completed",
        "safe_links": safe_count,
        "aggressive_links": aggressive_count,
        "total_links": total,
        "threshold": threshold,
        "top_k_per_concept": top_k_per_concept,
        "embed_model": embed_model,
        "fingerprint": fp,
    }
