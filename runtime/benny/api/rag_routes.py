"""
RAG Routes - Document ingestion and semantic search
"""

import asyncio
import json
import logging
import os
import uuid
from datetime import datetime
from pathlib import Path
from typing import List, Optional

import anyio
import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from ..core.embeddings import LocalEmbeddingFunction, SearchUnavailable
from ..core.event_bus import event_bus
from ..core.extraction import extract_structured_text
from ..core.ingest_registry import ingest_registry
from ..core.models import LOCAL_PROVIDERS, get_active_model
from ..core.task_manager import task_manager
from ..core.workspace import get_workspace_path
from ..governance.lineage import (
    track_aer,
    track_llm_call,
    track_workflow_complete,
    track_workflow_fail,
    track_workflow_start,
)
from ..governance.permission_manifest import create_ephemeral_manifest, register_manifest
from ..tools.knowledge import (
    get_chromadb_client,
    get_knowledge_collection,
    heal_collection_dimension,
    query_collection,
)

logger = logging.getLogger(__name__)

router = APIRouter()

_BACKGROUND_JOBS: set = set()  # strong refs so background tasks are not garbage-collected

# Consecutive connectivity failures before the ingest loop stops trusting the
# LLM host. Grinding through every remaining document when the host is down
# just re-floods it with abandoned calls (2026-07-15 LM Studio incident).
# Same pattern as the 3-timeout abort in graph_enrichment community naming.
LLM_HOST_BREAKER_THRESHOLD = 3


def _is_llm_connectivity_error(exc: BaseException) -> bool:
    """True when a deep-synthesis failure smells like the model host being
    down or wedged (connection refused, transport error, blown deadline)
    rather than a content problem (bad JSON, schema mismatch). A dead host
    fails every remaining document identically, so only these failures count
    toward the circuit breaker. Also checks one level of cause/context since
    the retry stack re-raises wrapped errors."""
    for e in (exc, exc.__cause__, exc.__context__):
        if e is None:
            continue
        # TimeoutError covers run_with_deadline's A9 deadline (raised
        # `from None`, so it must match on the top-level exception itself).
        if isinstance(e, (TimeoutError, httpx.TransportError)):
            return True
        blob = f"{type(e).__name__}: {e}".lower()
        if any(
            marker in blob
            for marker in (
                "timeout",
                "timed out",
                "connect",
                "connection",
                "deadline",
                "unreachable",
            )
        ):
            return True
    return False


def file_content_sha256(path: Path) -> str:
    """T-050 F1: content identity of a source file (bytes, not mtime)."""
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def unchanged_in_index(collection, source: str, sha: str, embed_model: Optional[str] = None) -> bool:
    """T-050 F1/F1b: True only when the index already holds chunks of this exact content
    embedded by this exact model. A new embedding model is never "unchanged" (owner rule
    2026-12-21: redo derived work only when its input or its model changes); an unknown
    current model cannot vouch for anything, so it re-embeds.

    C2, 2026-12-20: the code phase re-ingested all 447 unchanged cards (clear + re-embed each,
    about 2.5 h) and outlived its caller. Chunks now carry content_sha256, and an unchanged
    file is skipped. Chunks written before this fix have no sha, so they re-embed once. Any
    lookup error means "not known to be unchanged" (re-ingest), never a silent skip.
    """
    if not sha:
        return False
    try:
        got = collection.get(where={"source": source}, limit=1, include=["metadatas"])
    except Exception:
        return False
    metas = (got or {}).get("metadatas") or []
    first = metas[0] if metas else None
    return (
        isinstance(first, dict)
        and bool(embed_model)
        and first.get("content_sha256") == sha
        and first.get("embed_model") == embed_model
    )


def index_model_conflict(collection, embed_model: Optional[str]) -> Optional[str]:
    """T-050 F1b: the model that built this index, if it is NOT the current one.

    Mixing two embedding models in one collection makes search compare vectors from two
    different spaces. Returns the stored model id when it differs, else None (empty index,
    unstamped legacy chunks, or same model).
    """
    if not embed_model:
        return None
    try:
        got = collection.get(where={"embed_model": {"$ne": embed_model}}, limit=1, include=["metadatas"])
    except Exception:
        return None
    metas = (got or {}).get("metadatas") or []
    first = metas[0] if metas else None
    other = first.get("embed_model") if isinstance(first, dict) else None
    return other or None


class IngestRequest(BaseModel):
    workspace: str = "default"
    files: Optional[List[str]] = None
    notebook_id: Optional[str] = None
    batch_size: Optional[int] = 500
    run_id: Optional[str] = None  # Optional existing run/nexus ID
    deep_synthesis: bool = False  # Whether to extract triples and run clustering
    force: bool = False  # T-050 F1: re-embed even when the file content is unchanged
    strategy: str = "safe"  # Heuristic layer: 'safe' or 'aggressive'
    correlation_threshold: float = (
        0.82  # Similarity threshold for aggressive mode (raised from 0.70 — the 0.70 knee produced ~36× noise-tail edges)
    )
    correlation_top_k: int = 32  # Max symbol matches per concept; caps edge fan-out
    correlation_use_ann: bool = (
        True  # Use HNSW ANN index when hnswlib is installed; falls back to numpy top-K
    )
    enrich_merge: bool = (
        False  # Opt-in: also canonical-merge near-duplicate concepts during ingest (destructive; deletes variant nodes)
    )
    force_reingest: bool = False  # Whether to force re-processing even if already in DB
    model: Optional[str] = None  # Optional model override for synthesis
    use_docling: bool = True  # Enable structured extraction (Docling)
    do_ocr: bool = False  # Enable OCR during extraction
    # T-050 F3: reply 202 + task id at once and run in the background; the client follows
    # /api/tasks. A long ingest never holds an HTTP request open (client read timeouts reset
    # connections, which is how RC6 lost the listener).
    background: bool = False


class QueryRequest(BaseModel):
    query: str
    workspace: str = "default"
    top_k: int = 5
    selected_sources: Optional[List[str]] = None
    provider: Optional[str] = None
    model: Optional[str] = None
    mode: str = "semantic"  # "semantic", "graph_agent", or "discovery_swarm"
    active_nexus_id: Optional[str] = None  # For grounding graph agents
    run_id: Optional[str] = None


class AdaptiveRAGRequest(BaseModel):
    query: str
    workspace: str = "default"
    model: str = "Qwen3-8B-Hybrid"
    # 0, not 3. self_check grades every answer now, and after_hallucination_check only
    # rewrites while retries remain — so a non-zero default here silently restores the
    # re-retrieval loop that ran for minutes on a local model and dropped the caller's
    # connection. Detection is cheap and on; correction is expensive and opt-in.
    max_retries: int = 0
    # Off means an ungrounded answer is returned unlabelled. Available for latency-critical
    # callers, but it should be a decision someone made rather than the default.
    self_check: bool = True


class AdaptiveRAGResponse(BaseModel):
    answer: Optional[str]
    route: str
    route_explanation: str
    documents_retrieved: int
    documents_relevant: int
    retry_count: int
    execution_trace: List[str]
    hallucination_check: Optional[bool]
    answer_quality: Optional[bool]


class EvalTriplesRequest(BaseModel):
    text: str
    workspace: str = "default"
    model: str = "lemonade/Qwen3-8B-Hybrid"


class GraphUpsertRequest(BaseModel):
    """longview_v2: persist pre-built, deterministic triples straight into the graph.

    The caller (the longview map/graph phase) has already distilled each session into
    a structured card, so the entities are known — there is nothing to re-extract.
    This route skips the LLM triple-extraction of deep_synthesis entirely and writes
    the supplied triples via the same save_knowledge_triples path, so the graph schema
    (Source / Concept / RELATES_TO / SOURCED_FROM) is identical. Fast and auditable.
    """

    workspace: str = "default"
    source_file: str  # the card this triple set belongs to (becomes the Source node)
    triples: List[dict]  # each shaped like core.schema.KnowledgeTriple


@router.post("/rag/eval-triples")
async def eval_triples(request: EvalTriplesRequest):
    """Evaluate triples extraction on a single text chunk."""
    run_id = str(uuid.uuid4())
    import time

    from ..synthesis.engine import parallel_extract_triples

    start_t = time.time()
    sections = [{"title": "Eval Chunk", "text": request.text}]
    try:
        triples = await parallel_extract_triples(
            sections=sections,
            run_id=run_id,
            workspace=request.workspace,
            model=request.model,
            timeout=120.0,
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Extraction failed: {e}")

    elapsed = time.time() - start_t

    # Run LLM-as-a-judge
    judge_score = None
    try:
        from ..synthesis.engine import call_llm

        triples_str = "\\n".join([f"{t.subject} -> {t.predicate} -> {t.object}" for t in triples])
        judge_prompt = (
            f"You are an impartial judge evaluating a knowledge graph extraction pipeline.\\n"
            f"Given the original text and the extracted triples, score the PRECISION (are the triples factually accurate based ONLY on the text?) "
            f"and RECALL (did it capture the core concepts?) from 0.0 to 1.0.\\n\\n"
            f"TEXT:\\n{request.text}\\n\\n"
            f"TRIPLES:\\n{triples_str}\\n\\n"
            f'Respond ONLY with a JSON object like {{"precision": 0.9, "recall": 0.8}}'
        )
        judge_res = await call_llm(judge_prompt, workspace=request.workspace, run_id=run_id)
        import json
        import re

        match = re.search(r"\\{.*\\}", judge_res, re.DOTALL)
        if match:
            judge_score = json.loads(match.group(0))
    except Exception as e:
        logger.warning(f"Judge failed: {e}")

    return {
        "triples_count": len(triples),
        "elapsed_seconds": round(elapsed, 2),
        "avg_confidence": (
            round(sum(t.confidence for t in triples) / len(triples), 2) if triples else 0
        ),
        "judge_score": judge_score,
        "triples": [t.model_dump() for t in triples],
    }


@router.post("/rag/graph-upsert")
async def graph_upsert(request: GraphUpsertRequest):
    """longview_v2 deterministic graph write — no LLM, no clustering pass.

    Accepts triples already built from a card's structured fragments and merges them
    into Neo4j exactly as deep_synthesis would, minus the (redundant) extraction cost.
    Returns node/edge counts so the caller can show the graph filling in real time.
    """
    from ..core.schema import KnowledgeTriple
    from ..graph.triples import save_knowledge_triples

    if not request.triples:
        # A blank card must never silently write an empty Source hub — surface it so
        # the caller counts it as blank instead of pretending the card was ingested.
        return {
            "status": "empty",
            "source_file": request.source_file,
            "triples": 0,
            "nodes": 0,
            "edges": 0,
        }

    parsed: List[KnowledgeTriple] = []
    errors = 0
    for raw in request.triples:
        try:
            parsed.append(KnowledgeTriple(**raw))
        except Exception as e:  # a malformed triple is dropped, not fatal
            errors += 1
            logger.warning(f"graph-upsert: dropped malformed triple {raw!r}: {e}")

    if not parsed:
        raise HTTPException(status_code=400, detail="no valid triples in request")

    try:
        await save_knowledge_triples(request.workspace, parsed, request.source_file)
    except Exception as e:
        logger.error(f"graph-upsert failed for {request.source_file}: {e}")
        raise HTTPException(status_code=500, detail=f"graph write failed: {e}")

    nodes = set()
    for t in parsed:
        nodes.add(t.subject.lower())
        nodes.add(t.object.lower())
    return {
        "status": "ok",
        "source_file": request.source_file,
        "triples": len(parsed),
        "dropped": errors,
        "nodes": len(nodes),
        "edges": len(parsed),
    }


@router.post("/rag/ingest")
async def ingest_files(request: IngestRequest, background_tasks: BackgroundTasks):
    """Ingest files from data_in into ChromaDB using structured extraction (Docling)."""
    run_id = request.run_id or str(uuid.uuid4())
    # A8: pin the run's primary model so every downstream call in this run —
    # including default-role clustering/correlation after deep synthesis —
    # resolves to the SAME model/engine as the synthesis itself. Without this,
    # unmapped roles fell through to catalog-order auto-detect and alternated
    # engines on one NPU (the 2026-07-06 overnight swap-thrash loop).
    if request.model:
        from ..core.models import set_run_model_affinity

        set_run_model_affinity(run_id, request.model)
    task_manager.create_task(request.workspace, "rag_ingest", task_id=run_id)
    if request.background:
        background_tasks.add_task(_ingest_run_background, request, run_id)
        return JSONResponse(
            status_code=202,
            content={"status": "accepted", "task_id": run_id, "run_id": run_id},
        )
    return await _ingest_run(request, run_id)


async def _ingest_run_background(request: IngestRequest, run_id: str) -> None:
    """T-050 F3 / T-511 H4: the 202 path with guaranteed terminal task status."""
    cur = asyncio.current_task()
    if cur is not None:
        _BACKGROUND_JOBS.add(cur)
    try:
        await _ingest_run(request, run_id)
    except asyncio.CancelledError:
        task_manager.update_task(
            run_id, status="cancelled", message="Background ingest cancelled"
        )
        raise
    except HTTPException as e:
        detail = e.detail if isinstance(e.detail, str) else str(e.detail)
        task_manager.update_task(run_id, status="failed", message=detail)
        logger.error("Background ingest %s ended with HTTP %s: %s", run_id, e.status_code, detail)
    except Exception as e:  # noqa: BLE001 - record failure on task; keep the server up
        task_manager.update_task(run_id, status="failed", message=str(e))
        logger.error("Background ingest %s ended with an error: %s", run_id, e)
    except BaseException as e:
        msg = str(e) or type(e).__name__
        task_manager.update_task(run_id, status="failed", message=msg)
        logger.error("Background ingest %s aborted: %s", run_id, msg)
        raise
    finally:
        if cur is not None:
            _BACKGROUND_JOBS.discard(cur)


def cancel_active_ingests() -> List[str]:
    """T-511 H4: cancel all active ingest runs and tracked background tasks."""
    cancelled_ids = ingest_registry.cancel_all()
    try:
        current = asyncio.current_task()
    except RuntimeError:
        current = None
    for job in list(_BACKGROUND_JOBS):
        if not job.done() and job is not current:
            job.cancel()
    return cancelled_ids


async def _ingest_run(request: IngestRequest, run_id: str):
    try:
        track_workflow_start(run_id, "rag_ingest", request.workspace, inputs=request.files or [])
        task_manager.add_aer_entry(
            run_id,
            intent=f"Ingesting {len(request.files) if request.files else 'all'} files from data_in",
            observation="Initialization complete",
            plan="1. Extract text via Docling 2. Chunk 3. Batch upsert to ChromaDB",
        )
    except Exception as e:
        logger.warning("Lineage tracking failed (init): %s", e)

    try:
        # Promote any raw files still sitting in staging/ into data_in before we
        # glob. Without this, an ingest fired before the staging→data_in
        # conversion has run sees an empty data_in and fails with "No supported
        # files found" — even though the user just staged files. (Race observed
        # 2026-06-25: run 12bf027c failed, then succeeded once conversion ran.)
        try:
            from .etl_routes import promote_staged_files

            promoted = promote_staged_files(
                request.workspace,
                only=request.files,
                use_docling=request.use_docling,
                do_ocr=request.do_ocr,
            )
            if promoted:
                logger.info(f"Promoted {len(promoted)} staged file(s) to data_in: {promoted}")
        except Exception as promote_e:
            logger.warning("Staging promotion failed (continuing): %s", promote_e)

        data_in_path = get_workspace_path(request.workspace, "data_in")
        if not data_in_path.exists():
            task_manager.update_task(run_id, status="failed", message="No files found in data_in")
            raise HTTPException(404, "No files found in data_in")

        # Get files to ingest. A requested name may be a raw upload (e.g.
        # foo.pdf) whose ingestable form in data_in is the converted foo.md —
        # so resolve each name to the file as-named, else its <stem>.md.
        def _resolve_in_data_in(name: str) -> Path:
            direct = data_in_path / name
            if direct.exists():
                return direct
            md = data_in_path / f"{Path(name).stem}.md"
            return md if md.exists() else direct

        if request.files:
            file_paths = [_resolve_in_data_in(f) for f in request.files]
        else:
            file_paths = list(data_in_path.glob("*.*"))

        # Filter for supported types
        supported = [".txt", ".md", ".pdf", ".docx", ".pptx", ".html"]
        file_paths = [f for f in file_paths if f.suffix.lower() in supported]

        logger.info(f"Ingestion started for {len(file_paths)} files in {data_in_path}")

        if not file_paths:
            msg = (
                "No supported files found in data_in. If you just staged files, "
                "they could not be converted — check staging/ and the converter."
            )
            task_manager.update_task(run_id, status="failed", message=msg)
            raise HTTPException(404, msg)

        # Preflight: the knowledge collection embeds via the local HTTP provider
        # (LocalEmbeddingFunction → LM Studio / Lemonade / Ollama). If that
        # provider is down, every file would fail to index. Probe once and fail
        # fast with an actionable message.
        from ..core.embeddings import get_embedding_sync

        try:
            probe_vec = get_embedding_sync("ping")
        except Exception as probe_e:
            probe_vec = []
            logger.warning("Embedding preflight raised: %s", probe_e)
        if not any(probe_vec):
            msg = (
                "Embedding provider unreachable — no documents were indexed. "
                "Start a local embedding server (LM Studio / Lemonade / Ollama) "
                "and retry."
            )
            task_manager.update_task(run_id, status="failed", message=msg)
            try:
                track_workflow_fail(run_id, "rag_ingest", request.workspace, msg)
            except Exception:
                pass
            raise HTTPException(503, msg)

        # Get ChromaDB client
        client = get_chromadb_client(request.workspace)
        collection_name = f"notebook_{request.notebook_id}" if request.notebook_id else "knowledge"
        collection = get_knowledge_collection(client, collection_name)
        # Self-heal a stale collection left by the pre-fix 384-dim default embedder
        # so the zero-install exe needs no manual chromadb cleanup.
        collection = heal_collection_dimension(client, collection, collection_name, probe_vec)

        # T-050 F1b: one index = one embedding model. A new model builds a new index; the
        # old one is kept. Refuse to mix unless the caller forces it.
        from ..core.embeddings import current_embedding_model_id

        embed_model = current_embedding_model_id()
        other_model = index_model_conflict(collection, embed_model)
        if other_model and not request.force:
            msg = (
                f"Index '{collection_name}' was built with embedding model {other_model}; "
                f"the current model is {embed_model}. A new model builds a new index (the old "
                f"one is kept) — re-run with force=true to re-embed into this index on purpose."
            )
            task_manager.update_task(run_id, status="failed", message=msg)
            raise HTTPException(409, msg)

        # Update task total steps
        task_manager.update_task(run_id, total_steps=len(file_paths), progress=10)

        # Register for out-of-band cancellation (POST /rag/ingest/cancel) and
        # the /rag/ingest/active liveness view. The HTTP response only returns
        # once this whole loop finishes, so a client that died mid-run has no
        # other way to stop the server-side processing.
        ingest_registry.register(run_id, docs_total=len(file_paths))

        ingested = []
        total_triples_extracted = 0
        sum_confidence = 0.0
        cancelled = False
        unchanged_files = 0  # T-050 F1
        llm_conn_failures = 0  # consecutive host-connectivity failures; a success resets
        llm_host_down = False
        for idx, file_path in enumerate(file_paths):
            if ingest_registry.is_cancelled(run_id):
                cancelled = True
                logger.info(
                    "Ingest %s cancelled by operator after %d/%d docs",
                    run_id,
                    idx,
                    len(file_paths),
                )
                break
            try:
                msg = f"Processing {file_path.name} ({idx+1}/{len(file_paths)})..."
                logger.info(msg)
                task_manager.update_task(
                    run_id,
                    message=msg,
                    current_step=idx + 1,
                    metadata={"stage": "EXTRACTING", "current_file": file_path.name},
                )

                # T-050 F1: skip a file whose exact content is already indexed (no clear,
                # no re-extract, no re-embed). deep_synthesis needs the text, so it never skips.
                try:
                    content_sha = await anyio.to_thread.run_sync(file_content_sha256, file_path)
                except OSError:
                    content_sha = ""
                if (
                    not request.force
                    and not request.deep_synthesis
                    and await anyio.to_thread.run_sync(
                        unchanged_in_index, collection, file_path.name, content_sha, embed_model
                    )
                ):
                    logger.info(f"Unchanged since last ingest, skipping {file_path.name} (T-050)")
                    unchanged_files += 1
                    ingested.append(
                        {"file": file_path.name, "chunks": 0, "indexed": True, "unchanged": True}
                    )
                    ingest_registry.progress(run_id, idx + 1)
                    continue

                # Emit AER for extraction
                try:
                    track_aer(
                        run_id,
                        "rag_ingest",
                        request.workspace,
                        f"Extracting {file_path.name}",
                        "Docling engine started",
                    )
                except Exception:
                    pass
                text = await anyio.to_thread.run_sync(extract_structured_text, file_path)
                print(
                    f"DEBUG: Extracted {len(text)} chars from {file_path.name}. Preview: {text[:100]}..."
                )

                # Better chunking (split by paragraphs, then size limit)
                raw_chunks = [c.strip() for c in text.split("\n\n") if c.strip()]
                if not raw_chunks and text.strip():
                    raw_chunks = [text.strip()]

                chunks = []
                max_chunk_chars = 4000
                for rc in raw_chunks:
                    if len(rc) > max_chunk_chars:
                        for i in range(0, len(rc), max_chunk_chars):
                            chunks.append(rc[i : i + max_chunk_chars])
                    else:
                        chunks.append(rc)

                index_error = None
                if chunks:
                    try:
                        task_manager.update_task(
                            run_id,
                            metadata={
                                "stage": "INDEXING",
                                "current_file": file_path.name,
                                "chunks": len(chunks),
                            },
                        )

                        # T-080: make every vector BEFORE the old ones go, so an embedding
                        # failure leaves the file searchable as it was.
                        vectors = await anyio.to_thread.run_sync(
                            lambda: LocalEmbeddingFunction()(chunks)
                        )

                        # 1. DELETE old entries for this source to ensure fresh start
                        logger.info(
                            f"Clearing old vectors for {file_path.name} to ensure fresh ingestion."
                        )
                        await anyio.to_thread.run_sync(
                            lambda: collection.delete(where={"source": file_path.name})
                        )

                        # 2. UPLOAD in batches
                        batch_size = request.batch_size or 500
                        for i in range(0, len(chunks), batch_size):
                            batch_chunks = chunks[i : i + batch_size]
                            batch_ids = [
                                f"{file_path.stem}_{run_id[-4:]}_{j}"
                                for j in range(i, i + len(batch_chunks))
                            ]
                            batch_metadatas = [
                                {
                                    "source": file_path.name,
                                    "chunk_index": j,
                                    "run_id": run_id,
                                    **({"content_sha256": content_sha} if content_sha else {}),
                                    **({"embed_model": embed_model} if embed_model else {}),
                                }
                                for j in range(i, i + len(batch_chunks))
                            ]
                            await anyio.to_thread.run_sync(
                                lambda: collection.add(
                                    documents=batch_chunks,
                                    embeddings=vectors[i : i + len(batch_chunks)],
                                    metadatas=batch_metadatas,
                                    ids=batch_ids,
                                )
                            )
                    except Exception as index_e:
                        # An indexing failure means the file produced NO retrievable
                        # vectors — surface it instead of reporting clean success.
                        # Most common cause: the embedding provider (LM Studio /
                        # Lemonade / Ollama) is down, so LocalEmbeddingFunction
                        # raises EmbeddingUnavailable (T-080).
                        index_error = str(index_e)
                        logger.error(f"Vector Indexing error for {file_path.name}: {index_e}")
                        task_manager.add_aer_entry(
                            run_id, "Error", f"Indexing Failed {file_path.name}: {index_error}"
                        )
                        # Do not abort the loop, let it continue to deep synthesis

                # 3. DEEP SYNTHESIS (Optional)
                if request.deep_synthesis:
                    try:
                        from ..graph.triples import save_knowledge_triples
                        from ..synthesis.engine import parallel_extract_triples, run_with_deadline

                        track_aer(
                            run_id,
                            "rag_ingest",
                            request.workspace,
                            f"Deep Synthesis for {file_path.name}",
                            "Extracting triples via LLM Engine",
                        )
                        task_manager.update_task(
                            run_id,
                            metadata={"stage": "SYNTHESIZING", "current_file": file_path.name},
                        )

                        print(f"DEBUG: STARTING Triple Extraction for {file_path.name}...")

                        # Prepare NPU-friendly chunks for synthesis (limit to 10 sections to prevent runaway extraction)
                        synth_chunks = chunks[:10]
                        sections = [
                            {"title": f"{file_path.name} Part {i+1}", "text": c}
                            for i, c in enumerate(synth_chunks)
                            if len(c) > 100
                        ]

                        async def _synthesize_one_file():
                            # A9: everything awaited for this file lives inside
                            # this coroutine so ONE deadline covers extraction,
                            # Neo4j writes, the wiki LLM call, and file IO —
                            # whichever of them hangs, the file fails and the
                            # task record keeps advancing (never frozen at
                            # SYNTHESIZING like the 2026-07-06 incident).
                            nonlocal total_triples_extracted, sum_confidence
                            triples = await parallel_extract_triples(
                                sections=sections,
                                run_id=run_id,
                                workspace=request.workspace,
                                strategy=request.strategy,
                                model=request.model,
                                timeout=300.0,
                                parallel_limit=2,
                                # A dead host fails EVERY section; surfacing that
                                # as an exception (instead of a silent empty
                                # result) is what feeds the circuit breaker below.
                                raise_if_all_failed=True,
                            )
                            print(
                                f"DEBUG: FINISHED Triple Extraction for {file_path.name}: Found {len(triples)} triples"
                            )
                            return triples

                        triples = await run_with_deadline(
                            _synthesize_one_file(),
                            float(os.environ.get("BENNY_SYNTH_FILE_TIMEOUT", "1200")),
                            f"deep synthesis (extraction) of {file_path.name}",
                        )

                        if triples:
                            total_triples_extracted += len(triples)
                            sum_confidence += sum(t.confidence for t in triples)
                            await run_with_deadline(
                                save_knowledge_triples(request.workspace, triples, file_path.name),
                                float(os.environ.get("BENNY_GRAPH_WRITE_TIMEOUT", "300")),
                                f"graph write for {file_path.name}",
                            )
                            track_aer(
                                run_id,
                                "rag_ingest",
                                request.workspace,
                                f"Synthesis complete for {file_path.name}",
                                f"Extracted {len(triples)} triples",
                            )

                            # 3b. Generate Librarian Wiki Article (Karpathy-style)
                            # Skipped when a cancel landed mid-document: no
                            # further optional LLM call after the operator
                            # said stop (the loop exits at the next doc).
                            if not ingest_registry.is_cancelled(run_id):
                                try:
                                    from ..synthesis.engine import save_concept_article

                                    # Use the first few triples to identify the primary concept or use the filename
                                    primary_concept = file_path.stem
                                    summary_prompt = f"Summarize the core concepts of this document section in 3-4 sentences for a technical wiki:\n\n{text[:2000]}"
                                    from ..synthesis.engine import call_llm

                                    summary = await run_with_deadline(
                                        call_llm(
                                            summary_prompt,
                                            run_id=run_id,
                                            workspace=request.workspace,
                                        ),
                                        float(os.environ.get("BENNY_SYNTH_FILE_TIMEOUT", "1200")),
                                        f"wiki summary for {file_path.name}",
                                    )

                                    await save_concept_article(
                                        workspace=request.workspace,
                                        concept_name=primary_concept,
                                        summary=summary,
                                        relationships=[t.model_dump() for t in triples[:10]],
                                        source_files=[file_path.name],
                                    )
                                    track_aer(
                                        run_id,
                                        "rag_ingest",
                                        request.workspace,
                                        "Wiki Generated",
                                        f"Saved Rationale Hub to {primary_concept}.md",
                                    )
                                except Exception as wiki_e:
                                    logger.error(f"Wiki generation error: {wiki_e}")
                        # The host answered this document — any consecutive-
                        # failure streak is broken.
                        llm_conn_failures = 0
                    except Exception as synth_e:
                        logger.error(f"Deep Synthesis error: {synth_e}")
                        track_aer(
                            run_id,
                            "rag_ingest",
                            request.workspace,
                            f"Synthesis failed for {file_path.name}",
                            str(synth_e),
                        )
                        if _is_llm_connectivity_error(synth_e):
                            llm_conn_failures += 1
                            if llm_conn_failures >= LLM_HOST_BREAKER_THRESHOLD:
                                llm_host_down = True
                        else:
                            # A non-transport failure (parse error, schema,
                            # Neo4j write) proves the host is reachable — it
                            # must not count toward the breaker.
                            llm_conn_failures = 0

                file_result = {"file": file_path.name, "chunks": len(chunks)}
                if index_error:
                    # Chunks were produced but none were stored — report the failure
                    # so the caller doesn't treat an empty index as a success.
                    file_result["indexed"] = False
                    file_result["error"] = index_error
                else:
                    file_result["indexed"] = bool(chunks)
                ingested.append(file_result)
                task_manager.update_task(
                    run_id, progress=10 + int(80 * (idx + 1) / len(file_paths))
                )

            except Exception as e:
                task_manager.add_aer_entry(run_id, "Error", f"Failed {file_path.name}: {str(e)}")
                ingested.append({"file": file_path.name, "error": str(e)})

            ingest_registry.progress(run_id, idx + 1)
            if llm_host_down:
                # Every remaining document would burn the same retries and
                # deadlines against a host that is not answering — and each
                # abandoned call re-queues after the host restarts. Stop here.
                abort_msg = (
                    f"LLM host unhealthy — aborting ingest after {idx + 1}/{len(file_paths)} docs"
                )
                logger.error(abort_msg)
                task_manager.add_aer_entry(run_id, "Circuit breaker", abort_msg)
                break

        # 4. FINAL CLUSTERING & CORRELATION (if deep synthesis enabled).
        # Skipped after a cancel or breaker trip: enrichment, clustering and
        # correlation all issue further LLM/host work — running them would
        # re-create exactly the load the stop was meant to end.
        if request.deep_synthesis and not cancelled and not llm_host_down:
            try:
                from ..graph.clustering_service import ClusteringService
                from ..graph.graph_enrichment import enrich_graph
                from ..synthesis.correlation import run_full_correlation_suite

                # Graph enrichment: persist embeddings, add cross-document concept
                # similarity links, and promote typed relations BEFORE clustering so
                # communities form over the enriched edge set. Canonical merge is
                # destructive (deletes nodes), so it stays opt-in (request.enrich_merge);
                # the deliberate `benny enrich-graph --apply` backfill runs it with a
                # dry-run preview first.
                enrich_stages = (
                    ["embeddings", "merge", "similarity", "rel_class"]
                    if getattr(request, "enrich_merge", False)
                    else ["embeddings", "similarity", "rel_class"]
                )
                task_manager.update_task(run_id, metadata={"stage": "ENRICHING"})
                try:
                    await enrich_graph(request.workspace, dry_run=False, stages=enrich_stages)
                except Exception as e:
                    logger.warning("Graph enrichment stage failed (non-fatal): %s", e)

                track_aer(
                    run_id,
                    "rag_ingest",
                    request.workspace,
                    "Running Topological Clustering",
                    "Community detection started (LPA)",
                )
                task_manager.update_task(run_id, metadata={"stage": "CLUSTERING"})
                cluster_results = await ClusteringService.run_lpa_on_workspace(request.workspace)

                track_aer(
                    run_id,
                    "rag_ingest",
                    request.workspace,
                    "Running Knowledge-to-Code Correlation",
                    "Cross-linking Concepts and Symbols",
                )
                task_manager.update_task(run_id, metadata={"stage": "CORRELATING"})
                correlation_results = await run_full_correlation_suite(
                    request.workspace,
                    threshold=request.correlation_threshold,
                    top_k_per_concept=request.correlation_top_k,
                    use_ann=request.correlation_use_ann,
                )

                avg_conf = (
                    sum_confidence / total_triples_extracted if total_triples_extracted > 0 else 0.0
                )
                task_manager.update_task(
                    run_id,
                    metadata={
                        "stage": "COMPLETE",
                        "graph_metrics": {
                            "triples": total_triples_extracted,
                            "confidence": round(avg_conf, 2),
                            "clusters": cluster_results.get("communities_found", 0),
                            "safe_links": correlation_results.get("safe_links", 0),
                        },
                    },
                )

                track_aer(
                    run_id,
                    "rag_ingest",
                    request.workspace,
                    "Deep Processing complete",
                    f"Clusters: {cluster_results.get('communities_found', 0)}, "
                    f"Safe Links: {correlation_results.get('safe_links', 0)}, "
                    f"Aggressive Links: {correlation_results.get('aggressive_links', 0)}",
                )
            except Exception as post_e:
                logger.error(f"Post-processing error: {post_e}")

        # Honest status: a file "indexed" only if its vectors were actually
        # stored. If every file failed to index, this run did nothing useful —
        # report it as failed so the UI surfaces it instead of a green tick.
        succeeded = [f for f in ingested if f.get("indexed")]
        failed = [f for f in ingested if f.get("error")]
        if cancelled or llm_host_down:
            # Partial-but-honest: say how far we got and why we stopped, and
            # never dress a stopped run up as a clean completion.
            final_status = "cancelled" if cancelled else "failed"
            reason = (
                "cancelled by operator"
                if cancelled
                else "aborted: LLM host unhealthy (circuit breaker)"
            )
            final_msg = (
                f"Ingest {reason} after {len(ingested)} of {len(file_paths)} document(s); "
                f"{len(succeeded)} indexed."
            )
        elif succeeded:
            final_status = "completed" if not failed else "completed_with_errors"
            final_msg = (
                "Ingestion finished successfully"
                if not failed
                else f"Ingested {len(succeeded)} file(s); {len(failed)} failed to index."
            )
        else:
            final_status = "failed"
            hint = failed[0]["error"] if failed else "no chunks were produced"
            final_msg = (
                f"No documents were indexed ({hint}). "
                "If the error mentions embeddings/connection, start your local "
                "embedding provider (LM Studio / Lemonade / Ollama) and retry."
            )

        task_manager.update_task(run_id, status=final_status, progress=100, message=final_msg)
        try:
            if final_status in ("failed", "cancelled"):
                track_workflow_fail(run_id, "rag_ingest", request.workspace, final_msg)
            else:
                track_workflow_complete(
                    run_id,
                    "rag_ingest",
                    request.workspace,
                    ["extraction", "chunking", "upsert"],
                    0,
                    outputs=[f"chromadb:{collection_name}"],
                )
        except Exception:
            pass

        return {
            "status": final_status,
            "message": final_msg,
            "run_id": run_id,
            "workspace": request.workspace,
            "ingested": ingested,
            "indexed_files": len(succeeded),
            "failed_files": len(failed),
            "total_documents": collection.count(),
            # Honest partial-result markers (additive; both false on the
            # legacy happy path so existing clients see identical behavior).
            "cancelled": cancelled,
            "llm_host_aborted": llm_host_down,
            "docs_processed": len(ingested),
            "unchanged_files": unchanged_files,  # T-050 F1
            "docs_total": len(file_paths),
        }

    except asyncio.CancelledError:
        msg = "Ingestion cancelled"
        task_manager.update_task(run_id, status="cancelled", message=msg)
        try:
            track_workflow_fail(run_id, "rag_ingest", request.workspace, msg)
        except Exception:
            pass
        raise
    except HTTPException as e:
        detail = e.detail if isinstance(e.detail, str) else str(e.detail)
        task_manager.update_task(run_id, status="failed", message=detail)
        raise
    except Exception as e:
        task_manager.update_task(run_id, status="failed", message=str(e))
        raise HTTPException(500, f"Ingestion failed: {str(e)}")
    except BaseException as e:
        task_manager.update_task(run_id, status="failed", message=str(e) or type(e).__name__)
        raise
    finally:
        # However the run ended — success, cancel, breaker, crash — it must
        # leave the active list, or /rag/ingest/active would report ghosts.
        ingest_registry.finish(run_id)


class IngestCancelRequest(BaseModel):
    run_id: str


@router.post("/rag/ingest/cancel")
async def cancel_ingest(request: IngestCancelRequest):
    """Set the cooperative cancel flag for an in-flight ingest run.

    Cancellation is not instantaneous: the loop polls the flag between
    documents (and before the optional wiki LLM call), so the document
    currently in flight finishes or times out first. known=false means the
    run_id is not active — never started, already finished, or a different
    server process.
    """
    known, was_cancelled = ingest_registry.cancel(request.run_id)
    if known:
        logger.info("Cancel flag set for ingest run %s", request.run_id)
    return {"run_id": request.run_id, "cancelled": was_cancelled, "known": known}


@router.get("/rag/ingest/active")
async def list_active_ingests():
    """In-flight ingest runs: run_id, started_at, docs_done/docs_total."""
    return {"active": ingest_registry.active()}


class PageIndexIngestRequest(BaseModel):
    workspace: str = "default"
    files: Optional[List[str]] = None
    use_llm_summaries: bool = False
    write_graph: bool = True
    extract_triples: bool = True
    model: Optional[str] = None


@router.post("/rag/pageindex/ingest")
async def pageindex_ingest(request: PageIndexIngestRequest):
    """Vectorless ingest (PIX-001): build the PageIndex tree, write the Section
    graph, and fan triple extraction over the tree's leaves. No embedding server.
    """
    from ..core.pageindex_pipeline import run_pageindex_ingest

    data_in = get_workspace_path(request.workspace, "data_in")
    if not data_in.exists():
        raise HTTPException(404, "No data_in folder for workspace")

    supported = {".txt", ".md", ".pdf", ".docx", ".pptx", ".html"}
    if request.files:
        files = [data_in / f for f in request.files]
    else:
        files = [f for f in data_in.glob("*.*") if f.suffix.lower() in supported]
    files = [f for f in files if f.exists() and f.suffix.lower() in supported]
    if not files:
        raise HTTPException(404, "No supported files found")

    run_id = str(uuid.uuid4())
    reports = []
    for fp in files:
        text = extract_structured_text(fp)
        report = await run_pageindex_ingest(
            workspace=request.workspace,
            source=fp.name,
            text=text,
            model=request.model,
            use_llm_summaries=request.use_llm_summaries,
            write_graph=request.write_graph,
            extract_triples=request.extract_triples,
            run_id=run_id,
        )
        report.pop("outline", None)  # keep the API payload compact
        reports.append(report)

    return {
        "status": "completed",
        "run_id": run_id,
        "workspace": request.workspace,
        "documents": len(reports),
        "total_sections": sum(r["sections"] for r in reports),
        "total_triples": sum(r["triples"] for r in reports),
        "reports": reports,
    }


@router.get("/rag/pageindex/outline")
async def pageindex_outline(source: str, workspace: str = "default"):
    """Return the stored indexed-abstract outline for a source document."""
    from ..core.pageindex import abstract_outline
    from ..core.pageindex_builder import list_trees, load_tree

    tree = load_tree(workspace, source)
    if not tree:
        return {"source": source, "available": list_trees(workspace), "outline": None}
    return {"source": source, "outline": abstract_outline(tree)}


@router.get("/rag/logs")
async def get_rag_logs(workspace: str = "default"):
    """Get the latest ingestion tasks from TaskManager."""
    try:
        tasks = task_manager.list_tasks(workspace)
        rag_tasks = [t for t in tasks if t.type == "rag_ingest"]
        if not rag_tasks:
            return {"tasks": []}

        # Sort by updated_at descending
        rag_tasks.sort(key=lambda x: x.updated_at, reverse=True)

        return {"tasks": [t.model_dump() for t in rag_tasks[:5]]}
    except Exception as e:
        return {"error": str(e), "tasks": []}


@router.get("/rag/status")
async def get_rag_status(workspace: str = "default"):
    """Get RAG status and document count"""
    try:
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)

        # Get unique sources - optimized by only fetching metadatas
        all_data = collection.get(include=["metadatas"])
        sources = set()
        for meta in all_data["metadatas"]:
            sources.add(meta.get("source", "Unknown"))

        return {
            "workspace": workspace,
            "total_chunks": collection.count(),
            "unique_documents": len(sources),
            "documents": list(sources),
            "sources": list(sources),  # Alias for consistency with graph API
        }

    except Exception as e:
        raise HTTPException(500, f"Status check failed: {str(e)}")


@router.get("/rag/indexing-manifest")
async def get_indexing_manifest(workspace: str = "default"):
    """Reconcile workspace files with ChromaDB to find unindexed or changed documents."""
    try:
        # 1. Get indexed sources
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)
        all_data = collection.get(include=["metadatas"])

        indexed_sources = {}  # source_name -> {chunk_count, last_indexed}
        if all_data.get("metadatas"):
            for meta in all_data["metadatas"]:
                if meta is None:
                    continue
                src = meta.get("source")
                if not src:
                    continue
                if src not in indexed_sources:
                    indexed_sources[src] = {"chunks": 0, "last_indexed": meta.get("timestamp")}
                indexed_sources[src]["chunks"] += 1

        # 2. Get disk files (Recursive scan focus on data_in and root)
        data_in_path = get_workspace_path(workspace, "data_in")
        supported = [
            ".txt",
            ".md",
            ".pdf",
            ".docx",
            ".pptx",
            ".html",
            ".py",
            ".ts",
            ".json",
            ".sql",
        ]

        manifest = []
        import os

        for base_path_obj in [data_in_path]:
            base_path = str(base_path_obj)
            if not os.path.exists(base_path):
                continue

            for root, dirs, files in os.walk(base_path):
                # Skip some folders
                if "chromadb" in root or "__pycache__" in root or ".git" in root:
                    continue

                for name in files:
                    file_path = Path(root) / name
                    ext = file_path.suffix.lower()
                    if ext not in supported:
                        continue

                    # Use os.path.relpath for Windows resilience (handles c: vs C: issues)
                    rel_path_str = os.path.relpath(str(file_path), base_path)
                    source_key = name  # We often use just the filename as the source key

                    status = "MISSING"
                    chunks = 0
                    if source_key in indexed_sources:
                        status = "ALIGNED"  # Basic check: existence. In future: hash check
                        chunks = indexed_sources[source_key]["chunks"]

                    manifest.append(
                        {
                            "name": name,
                            "path": rel_path_str.replace("\\", "/"),
                            "status": status,
                            "chunks": chunks,
                            "size": file_path.stat().st_size,
                            "modified": file_path.stat().st_mtime,
                            "type": ext.lstrip("."),
                        }
                    )

        return {"workspace": workspace, "manifest": manifest, "total_indexed": len(indexed_sources)}
    except Exception as e:
        raise HTTPException(500, f"Indexing manifest failed: {str(e)}")


@router.post("/rag/query")
async def query_rag(request: QueryRequest):
    """Test semantic search"""
    try:
        client = get_chromadb_client(request.workspace)
        collection = get_knowledge_collection(client)

        if collection.count() == 0:
            return {"results": [], "message": "Knowledge base is empty"}

        results = query_collection(
            request.workspace,
            collection,
            query_texts=[request.query],
            n_results=min(request.top_k, collection.count()),
        )

        formatted_results = []
        for doc, meta, distance in zip(
            results["documents"][0], results["metadatas"][0], results["distances"][0]
        ):
            formatted_results.append(
                {
                    "text": doc,
                    "source": meta.get("source", "Unknown"),
                    "relevance": round((1 - distance) * 100, 1),
                }
            )

        return {
            "query": request.query,
            "results": formatted_results,
            "count": len(formatted_results),
        }

    except SearchUnavailable as e:
        raise HTTPException(503, str(e))
    except Exception as e:
        raise HTTPException(500, f"Query failed: {str(e)}")


@router.get("/rag/embed-check")
def embed_check():
    """Prove search can work: one real vector through the same path a query uses (T-080)."""
    from ..core.embeddings import current_embedding_model_id, get_embedding_sync

    try:
        vector = get_embedding_sync("ping")
    except SearchUnavailable as e:
        raise HTTPException(503, str(e))
    return {"ok": True, "dimensions": len(vector), "model": current_embedding_model_id()}


@router.post("/rag/chat")
async def chat_rag(request: QueryRequest):
    """RAG-augmented chat for workspace documents or Neural Graph Agent"""
    # Generate a consistent run_id for lineage tracking
    run_id = request.run_id or f"chat-{uuid.uuid4().hex[:8]}"
    start_time = datetime.now()

    # Audit trail: Include configuration details
    lineage_audit = {
        "run_id": run_id,
        "workspace": request.workspace,
        "mode": request.mode,
        "provider": request.provider,
        "model": request.model,
        "top_k": request.top_k,
        "active_nexus_id": request.active_nexus_id,
        "timestamp": start_time.isoformat(),
    }

    try:
        # Handle Graph Agent Mode (Linear)
        if request.mode == "graph_agent":
            # 1. Load the System Workflow Definition
            from .studio_executor import topological_sort
            from .workflow_routes import workflow_storage

            wf_def = workflow_storage.get_workflow("System_GraphChatAgent")
            if not wf_def:
                track_workflow_fail(
                    run_id,
                    "chat_graph_agent",
                    request.workspace,
                    "System_GraphChatAgent definition missing",
                )
                raise HTTPException(404, "System_GraphChatAgent workflow definition not found.")

            # 2. Trigger Workflow Execution
            # Map workflow definition to request nodes/edges
            nodes = wf_def.get("nodes", [])
            edges = wf_def.get("edges", [])

            # Update the LLM node with the user's specific request and provider/model choice
            for node in nodes:
                if node.get("type") == "llm":
                    if "config" not in node["data"]:
                        node["data"]["config"] = {}
                    if request.model:
                        node["data"]["config"]["model"] = request.model

            from .studio_executor import StudioEdge, StudioNode

            pydantic_nodes = [StudioNode(**n) for n in nodes]
            pydantic_edges = [StudioEdge(**e) for e in edges]

            # Sort and Run
            sorted_nodes = topological_sort(pydantic_nodes, pydantic_edges)

            context = {
                "message": request.query,
                "workspace": request.workspace,
                "active_nexus_id": request.active_nexus_id,
            }

            # PRE-CHECK: If no nexus is provided for a graph agent, fail fast to trigger UI wizard
            if not request.active_nexus_id or request.active_nexus_id == "neural_nexus":
                track_workflow_fail(
                    run_id, "chat_graph_agent", request.workspace, "nexus_required interruption"
                )
                return {
                    "answer": "",
                    "status": "nexus_required",
                    "message": "Neural Graph Agent requires a grounded Nexus context selection to proceed. Use the Map or Forge to select an active Nexus.",
                    "run_id": run_id,
                    "lineage_audit": lineage_audit,
                }

            # Security: Register ephemeral manifest for this specific chat agent run
            chat_manifest = create_ephemeral_manifest(
                run_id,
                [
                    "query_graph",
                    "search_kb",
                    "read_file",
                    "get_neighbors",
                    "search_knowledge_workspace",
                ],
            )
            register_manifest(chat_manifest)

            # Initial track
            track_workflow_start(
                run_id, "chat_graph_agent", request.workspace, inputs=[request.query]
            )
            task_manager.create_task(request.workspace, "chat_graph_agent", task_id=run_id)

            from .studio_executor import execute_data_node, execute_llm_node, execute_trigger_node

            final_answer = ""
            nodes_executed = 0

            for node in sorted_nodes:
                try:
                    nodes_executed += 1
                    if node.type == "trigger":
                        output = await execute_trigger_node(node, request.query, context)
                    elif node.type == "llm":
                        output = await execute_llm_node(
                            node, context, request.workspace, run_id=run_id, agent_id=run_id
                        )
                        if output.get("response"):
                            context["llm_output"] = output["response"]
                            final_answer = output["response"]
                    elif node.type == "data":
                        output = await execute_data_node(node, context, request.workspace)

                    if output.get("error"):
                        final_answer = (
                            f"Agent execution stopped at node '{node.id}': {output['error']}"
                        )
                        break
                except Exception as e:
                    track_workflow_fail(run_id, "chat_graph_agent", request.workspace, str(e))
                    final_answer = f"Error in agent reasoning at node '{node.id}': {str(e)}"
                    break

            lineage_audit["nodes_executed"] = nodes_executed
            track_workflow_complete(
                run_id,
                "chat_graph_agent",
                request.workspace,
                ["reasoning"],
                int((datetime.now() - start_time).total_seconds() * 1000),
            )
            task_manager.update_task(
                run_id, status="completed" if final_answer else "failed", progress=100
            )

            return {
                "answer": final_answer or "No response generated.",
                "sources": ["Neural Graph", "Workspace Files"],
                "query": request.query,
                "mode": "graph_agent",
                "run_id": run_id,
                "lineage_audit": lineage_audit,
            }

        # Handle Discovery Swarm Mode (Progressive)
        if request.mode == "discovery_swarm":
            from ..graph.discovery_swarm import run_discovery_swarm

            # Pre-check Nexus grounding
            if not request.active_nexus_id or request.active_nexus_id == "neural_nexus":
                track_workflow_fail(
                    run_id, "discovery_swarm", request.workspace, "nexus_required interruption"
                )
                return {
                    "answer": "",
                    "status": "nexus_required",
                    "message": "Discovery Swarm requires a grounded Nexus context selection. Use the Map or Forge to select an active Nexus.",
                    "run_id": run_id,
                    "lineage_audit": lineage_audit,
                }

            track_workflow_start(
                run_id, "discovery_swarm", request.workspace, inputs=[request.query]
            )

            # Execute the Swarm
            swarm_result = await run_discovery_swarm(
                workspace=request.workspace,
                nexus_id=request.active_nexus_id,
                query=request.query,
                run_id=run_id,
                provider=request.provider,
                model=request.model,
            )

            final_report = "\n".join(swarm_result.get("findings", ["No findings generated."]))

            track_workflow_complete(
                run_id,
                "discovery_swarm",
                request.workspace,
                ["scouting", "planning"],
                int((datetime.now() - start_time).total_seconds() * 1000),
            )

            return {
                "answer": swarm_result.get("answer", f"### Discovery Report\n\n{final_report}"),
                "sources": ["Neural Graph"],
                "query": request.query,
                "mode": "discovery_swarm",
                "run_id": run_id,
                "lineage_audit": lineage_audit,
            }

        # --- ADAPTIVE / AGENTIC MODE ---
        # The agent decides whether to retrieve (no_retrieval / single_step /
        # multi_hop), grades the retrieved chunks, and self-corrects with a
        # query rewrite if it comes up empty — instead of the legacy always-
        # prepend. Reads the same `knowledge` collection the Documents panel
        # ingests into, so ingested PDFs are visible and validatable here.
        if request.mode in ("adaptive", "agent"):
            from ..core.adaptive_rag import run_adaptive_rag

            track_workflow_start(
                run_id, "chat_adaptive_rag", request.workspace, inputs=[request.query]
            )
            result = await run_adaptive_rag(
                query=request.query,
                workspace=request.workspace,
                model=request.model,  # None → resolved to the workspace chat model
            )
            graded = result.get("graded_documents") or []
            sources = list({d.get("source", "Unknown") for d in graded})
            answer = result.get("generation") or "No answer generated."
            track_workflow_complete(
                run_id,
                "chat_adaptive_rag",
                request.workspace,
                result.get("execution_trace", []),
                int((datetime.now() - start_time).total_seconds() * 1000),
            )
            return {
                "answer": answer,
                "sources": sources,
                "query": request.query,
                "mode": "adaptive",
                "route": result.get("route"),
                "route_explanation": result.get("route_explanation", ""),
                "documents_retrieved": len(result.get("documents", [])),
                "documents_relevant": len(graded),
                "retry_count": result.get("retry_count", 0),
                "execution_trace": result.get("execution_trace", []),
                "run_id": run_id,
                "lineage_audit": lineage_audit,
            }

        # --- LEGACY / SEMANTIC MODE ---
        track_workflow_start(run_id, "chat_semantic_rag", request.workspace, inputs=[request.query])

        # 1. Retrieve context
        client = get_chromadb_client(request.workspace)
        collection = get_knowledge_collection(client)

        context_text = ""
        sources = []

        if collection.count() > 0:
            import re
            from pathlib import Path

            all_data = collection.get(include=["metadatas"])
            available_sources = set(
                meta.get("source", "Unknown") for meta in all_data["metadatas"] if "source" in meta
            )
            mentioned_sources = []

            if request.selected_sources and len(request.selected_sources) > 0:
                mentioned_sources = [s for s in request.selected_sources if s in available_sources]
            else:
                query_lower = request.query.lower()
                for source in available_sources:
                    source_stem = Path(source).stem.lower()
                    words = [w for w in set(re.split(r"[^a-zA-Z0-9]", source_stem)) if len(w) > 3]
                    for w in words:
                        if w in query_lower:
                            mentioned_sources.append(source)
                            break

            results_list = []
            if mentioned_sources:
                k_per_source = max(3, request.top_k // len(mentioned_sources))
                for source in mentioned_sources:
                    try:
                        res = query_collection(
                            request.workspace,
                            collection,
                            query_texts=[request.query],
                            n_results=min(k_per_source, collection.count()),
                            where={"source": source},
                        )
                        if res["documents"] and res["documents"][0]:
                            for doc, meta in zip(res["documents"][0], res["metadatas"][0]):
                                results_list.append((doc, meta))
                    except SearchUnavailable:
                        raise
                    except Exception:
                        pass
                try:
                    gen_res = query_collection(
                        request.workspace,
                        collection,
                        query_texts=[request.query],
                        n_results=min(3, collection.count()),
                    )
                    if gen_res["documents"] and gen_res["documents"][0]:
                        for doc, meta in zip(gen_res["documents"][0], gen_res["metadatas"][0]):
                            results_list.append((doc, meta))
                except SearchUnavailable:
                    raise
                except Exception:
                    pass
            else:
                try:
                    res = query_collection(
                        request.workspace,
                        collection,
                        query_texts=[request.query],
                        n_results=min(request.top_k, collection.count()),
                    )
                    if res["documents"] and res["documents"][0]:
                        for doc, meta in zip(res["documents"][0], res["metadatas"][0]):
                            results_list.append((doc, meta))
                except SearchUnavailable:
                    raise
                except Exception:
                    pass

            seen_docs = set()
            for doc, meta in results_list:
                if doc not in seen_docs:
                    seen_docs.add(doc)
                    source = meta.get("source", "Unknown")
                    context_text += f"[Source: {source}]\n{doc}\n\n"
                    sources.append(source)

        lineage_audit["selected_sources"] = request.selected_sources
        lineage_audit["sources_retrieved"] = list(set(sources))

        # 2. Build Prompt
        system_prompt = "You are a helpful AI assistant. Answer based on context. Cite sources [Source: filename.ext]."

        # Truncate context to prevent 'Max length reached' errors
        from ..core.context_guard import ContextGuard

        profile = ContextGuard.get_profile(request.model or "fastflowlm")
        context_text = ContextGuard.guard_string(
            context_text, profile.max_rag_context_chars, "rag_context"
        )

        content = f"{system_prompt}\n\nCONTEXT:\n{context_text if context_text else 'No documents found.'}\n\nQUESTION: {request.query}\n\nANSWER:"

        # 3. Call LLM
        try:
            # Resolve model via role-based orchestrator
            active_model = await get_active_model(request.workspace, role="chat")

            from ..core.models import get_model_config

            config = get_model_config(active_model)
            provider_name = config.get("provider", "openai")
            provider_config = LOCAL_PROVIDERS.get(provider_name, LOCAL_PROVIDERS["fastflowlm"])
            model_core = config.get("model", active_model).split("/")[-1]

            chat_url = f"{provider_config['base_url']}/chat/completions"
            payload = {
                "model": model_core,
                "messages": [{"role": "user", "content": content}],
                "temperature": 0.7,
                "max_tokens": 1024,
            }

            async with httpx.AsyncClient(timeout=300.0) as client:
                response = await client.post(
                    chat_url, json=payload, headers={"Content-Type": "application/json"}
                )

                if response.status_code == 200:
                    data = response.json()

                    if "error" in data:
                        err_obj = data["error"]
                        err_msg = (
                            err_obj.get("message", str(err_obj))
                            if isinstance(err_obj, dict)
                            else str(err_obj)
                        )
                        error_msg = f"LLM Error in 200 OK: {err_msg}"
                        track_workflow_fail(
                            run_id, "chat_semantic_rag", request.workspace, error_msg
                        )
                        raise HTTPException(
                            503, f"LLM Provider {provider_name} returned error: {error_msg}"
                        )

                    if "choices" not in data or not data["choices"]:
                        error_msg = f"LLM unexpected response format: {json.dumps(data)}"
                        track_workflow_fail(
                            run_id, "chat_semantic_rag", request.workspace, error_msg
                        )
                        raise HTTPException(503, error_msg)

                    answer = (
                        data.get("choices", [{}])[0]
                        .get("message", {})
                        .get("content", "No content in LLM response.")
                    )

                    # Trace LLM Call
                    track_llm_call(
                        run_id,
                        model_core,
                        provider_name,
                        usage=data.get("usage"),
                        parent_job_name="chat_semantic_rag",
                    )
                    track_workflow_complete(
                        run_id,
                        "chat_semantic_rag",
                        request.workspace,
                        ["retrieval", "generation"],
                        int((datetime.now() - start_time).total_seconds() * 1000),
                    )

                    return {
                        "answer": answer,
                        "sources": list(set(sources)),
                        "query": request.query,
                        "run_id": run_id,
                        "lineage_audit": lineage_audit,
                    }
                else:
                    error_msg = f"LLM Error {response.status_code}: {response.text}"
                    track_workflow_fail(run_id, "chat_semantic_rag", request.workspace, error_msg)
                    raise HTTPException(
                        503, f"LLM Provider {provider_name} returned error: {error_msg}"
                    )

        except HTTPException:
            raise
        except Exception as e:
            import traceback

            error_msg = f"Internal chat system error (LLM Call): {str(e)}\n{traceback.format_exc()}"
            logger.error(error_msg)
            track_workflow_fail(run_id, "chat_system", request.workspace, str(e))
            raise HTTPException(500, f"Internal chat system error. Check logs for trace: {run_id}")

    except HTTPException:
        raise
    except SearchUnavailable as e:
        track_workflow_fail(run_id, "chat_system", request.workspace, str(e))
        raise HTTPException(503, str(e))
    except Exception as e:
        import traceback

        error_msg = f"Internal chat system error (Main): {str(e)}\n{traceback.format_exc()}"
        logger.error(error_msg)
        track_workflow_fail(run_id, "chat_system", request.workspace, str(e))
        raise HTTPException(500, f"Internal chat system error. Check logs for trace: {run_id}")


@router.get("/rag/chat/events/{run_id}")
async def stream_chat_events(run_id: str):
    """
    SSE endpoint: stream real-time progress events for a chat / swarm run.
    """
    return StreamingResponse(
        event_bus.subscribe(run_id),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


from fastapi import Response


@router.get("/rag/wiki/articles")
async def list_wiki_articles(workspace: str = "default"):
    """List all Rationale Hub articles generated by synthesis."""
    try:
        from ..core.workspace import get_workspace_path

        wiki_path = get_workspace_path(workspace) / ".benny" / "wiki"

        if not wiki_path.exists():
            return {"articles": []}

        articles = []
        for file in wiki_path.glob("*.md"):
            articles.append(
                {
                    "name": file.stem.replace("_", " "),
                    "filename": file.name,
                    "path": str(file),
                    "modified": file.stat().st_mtime,
                }
            )

        return {"articles": sorted(articles, key=lambda x: x["modified"], reverse=True)}
    except Exception as e:
        raise HTTPException(500, f"Failed to list wiki: {str(e)}")


@router.get("/rag/wiki/article/{filename}")
async def get_wiki_article(filename: str, workspace: str = "default"):
    """Get content of a specific Rationale Hub article."""
    try:
        from ..core.workspace import get_workspace_path

        wiki_path = get_workspace_path(workspace) / ".benny" / "wiki"
        file_path = wiki_path / filename

        if not file_path.exists():
            raise HTTPException(404, "Article not found")

        with open(file_path, "r", encoding="utf-8") as f:
            content = f.read()

        return {"content": content, "filename": filename}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, f"Failed to read article: {str(e)}")


@router.post("/rag/adaptive-query", response_model=AdaptiveRAGResponse)
async def adaptive_rag_query(request: AdaptiveRAGRequest, response: Response):
    """
    Adaptive RAG query — self-correcting retrieval pipeline.
    Routes queries through no_retrieval / single_step / multi_hop
    with quality grading and automatic query rewriting.
    """
    from ..core.adaptive_rag import run_adaptive_rag

    try:
        result = await run_adaptive_rag(
            query=request.query,
            workspace=request.workspace,
            model=request.model,
            max_retries=request.max_retries,
            self_check=request.self_check,
        )

        # Set the strategy header
        response.headers["X-RAG-Strategy"] = result.get("route", "single_step")
        # Groundedness travels in a header too, so a caller that only reads headers (or a
        # proxy that logs them) cannot end up treating an ungrounded answer as a plain 200.
        grounded = result.get("hallucination_check")
        response.headers["X-RAG-Grounded"] = (
            "unchecked" if grounded is None else ("true" if grounded else "false")
        )

        return AdaptiveRAGResponse(
            answer=result.get("generation"),
            route=result.get("route", "single_step"),
            route_explanation=result.get("route_explanation", ""),
            documents_retrieved=len(result.get("documents", [])),
            documents_relevant=len(result.get("graded_documents", [])),
            retry_count=result.get("retry_count", 0),
            execution_trace=result.get("execution_trace", []),
            hallucination_check=result.get("hallucination_check"),
            answer_quality=result.get("answer_quality"),
        )
    except SearchUnavailable as e:
        raise HTTPException(503, str(e))
    except Exception as e:
        raise HTTPException(500, f"Adaptive RAG failed: {str(e)}")


@router.post("/rag/correlate")
async def manual_correlate(
    workspace: str = "default",
    threshold: float = 0.82,
    top_k: int = 32,
    use_ann: bool = True,
    background: bool = False,
    force: bool = False,
):
    """Manually trigger the correlation suite (Neural Spark) for a workspace.

    Raised default threshold 0.70 → 0.82 and added top_k (bounds edges per
    concept). Set use_ann=false to force the numpy fallback even when hnswlib
    is installed.

    T-050 F6b: background=true returns at once with a task_id (poll
    GET /api/tasks/{task_id}); a correlation can outlast any client read
    timeout, and a held request is what started the C2 listener loss.
    The suite is skipped when its inputs and embedding model are unchanged
    (force=true re-runs it).
    """
    from ..synthesis.correlation import run_full_correlation_suite

    if background:
        task_id = str(uuid.uuid4())
        task_manager.create_task(workspace, "correlate", task_id=task_id)
        task_manager.update_task(task_id, message="correlating")

        async def _job() -> None:
            try:
                res = await run_full_correlation_suite(
                    workspace,
                    threshold=threshold,
                    top_k_per_concept=top_k,
                    use_ann=use_ann,
                    force=force,
                    on_progress=lambda m: task_manager.update_task(task_id, message=m),
                )
                task_manager.update_task(
                    task_id,
                    status="completed",
                    progress=100,
                    message=json.dumps(res, default=str)[:2000],
                    metadata={"result": res},
                )
            except Exception as e:  # recorded on the task; the poller reports it
                logger.error("Background correlation failed: %s", e, exc_info=True)
                task_manager.update_task(task_id, status="failed", message=f"Correlation failed: {e}")

        job = asyncio.create_task(_job())
        _BACKGROUND_JOBS.add(job)
        job.add_done_callback(_BACKGROUND_JOBS.discard)
        return {"status": "accepted", "task_id": task_id, "workspace": workspace}

    try:
        results = await run_full_correlation_suite(
            workspace,
            threshold=threshold,
            top_k_per_concept=top_k,
            use_ann=use_ann,
            force=force,
        )
        return {
            "status": "completed",
            "workspace": workspace,
            "threshold": threshold,
            "top_k": top_k,
            "use_ann": use_ann,
            "results": results,
        }
    except Exception as e:
        raise HTTPException(500, f"Correlation failed: {str(e)}")


@router.get("/rag/config/context")
async def get_context_config(model: str = "fastflowlm"):
    """Expose ContextGuard profiles to the frontend."""
    from ..core.context_guard import ContextGuard

    profile = ContextGuard.get_profile(model)
    return {
        "model": model,
        "max_total_chars": profile.max_total_chars,
        "max_tool_output_chars": profile.max_tool_output_chars,
        "max_rag_context_chars": profile.max_rag_context_chars,
    }
