"""
Knowledge Tools - ChromaDB-based semantic search capabilities
"""

import logging
import os
import threading
import time
from typing import List, Optional

import chromadb
from chromadb.config import Settings
from langchain_core.tools import tool

from ..core.embeddings import LocalEmbeddingFunction, SearchUnavailable
from ..core.workspace import get_workspace_path, smart_output

logger = logging.getLogger(__name__)


class StaleIndex(SearchUnavailable):
    """The store changed under this process and reopening it did not help (T-084)."""


# T-084: ChromaDB keeps the vector index of an open store in memory. When another process
# changes the store, this process keeps finding deleted rows and never finds new ones, and
# opening the client again returns the same cached index. A tool that changes a store from
# outside the server calls mark_store_changed(); the next open here then drops the old index.
STORE_CHANGED_FILE = "store-changed.txt"
_seen_change: dict = {}
_seen_lock = threading.Lock()


def _change_stamp(chromadb_path) -> str:
    try:
        return (chromadb_path / STORE_CHANGED_FILE).read_text(encoding="utf-8")
    except OSError:
        return ""


def mark_store_changed(workspace_id: str) -> None:
    """Call after changing a workspace's vectors from a process that is not the server."""
    chromadb_path = get_workspace_path(workspace_id, "chromadb")
    if not chromadb_path.exists():
        return
    tmp = chromadb_path / f"{STORE_CHANGED_FILE}.{os.getpid()}"
    tmp.write_text(f"{os.getpid()} {time.time_ns()}", encoding="utf-8")
    os.replace(tmp, chromadb_path / STORE_CHANGED_FILE)


def _drop_cached_store(chromadb_path) -> None:
    """Forget the cached index of ONE store. Handles already in use keep working until released."""
    from chromadb.api.shared_system_client import SharedSystemClient

    with SharedSystemClient._refcount_lock:
        SharedSystemClient._identifier_to_system.pop(str(chromadb_path), None)
        SharedSystemClient._identifier_to_refcount.pop(str(chromadb_path), None)


def get_chromadb_client(workspace_id: str = "default") -> chromadb.PersistentClient:
    """Get ChromaDB client for workspace"""
    chromadb_path = get_workspace_path(workspace_id, "chromadb")
    chromadb_path.mkdir(parents=True, exist_ok=True)
    key, stamp = str(chromadb_path), _change_stamp(chromadb_path)
    with _seen_lock:
        if _seen_change.setdefault(key, stamp) != stamp:
            logger.info(
                "Vector store of %s was changed outside this process: reopening", workspace_id
            )
            _drop_cached_store(chromadb_path)
            _seen_change[key] = stamp
    return chromadb.PersistentClient(
        path=str(chromadb_path), settings=Settings(anonymized_telemetry=False)
    )


def query_collection(workspace_id: str, collection, **kwargs) -> dict:
    """collection.query() that never returns a hit whose record is gone (T-084).

    A missing record means this process holds an old index. Reopen the store and ask once more;
    if records are still missing, raise. Dropping such hits would hide that the rest is old too.
    """

    def gone(result) -> bool:
        return any(doc is None for docs in (result.get("documents") or []) for doc in docs)

    result = collection.query(**kwargs)
    if not gone(result):
        return result
    logger.warning("Search in %s found deleted records: reopening the vector store", workspace_id)
    _drop_cached_store(get_workspace_path(workspace_id, "chromadb"))
    fresh = get_chromadb_client(workspace_id).get_collection(
        collection.name, embedding_function=getattr(collection, "_embedding_function", None)
    )
    result = fresh.query(**kwargs)
    if gone(result):
        raise StaleIndex(f"the search index of '{workspace_id}' points to records that are gone")
    return result


def get_knowledge_collection(
    client: "chromadb.PersistentClient", collection_name: str = "knowledge"
):
    """Get/create a RAG collection bound to the local HTTP embedder.

    CRITICAL — every ingest / query / tool path MUST open the knowledge
    collection through this helper. Opening it with a bare
    ``client.get_or_create_collection(name)`` makes ChromaDB fall back to its
    networked ONNX ``DefaultEmbeddingFunction`` (all-MiniLM-L6-v2, 384-dim),
    which (a) needs ``onnxruntime`` + an internet download that is absent in
    the bundled/offline runtime, so ``collection.add`` raises, and (b) does not
    match the 768-dim ``LocalEmbeddingFunction`` used by the agent search tools,
    causing a Chroma dimensionality error when both touch the same collection.
    Routing everything through here keeps a single, offline-safe embedding
    space across ingest, query, chat, adaptive-RAG and the graph agent.
    """
    ef = LocalEmbeddingFunction()
    try:
        return client.get_or_create_collection(collection_name, embedding_function=ef)
    except Exception as e:
        msg = str(e).lower()
        # T-511 / H5 (owner rule 2026-12-21): old vectors are kept, never deleted.
        # On an embedding-function conflict, archive/rename the existing collection
        # the same way heal_collection_dimension does; if archiving fails, refuse with 409.
        if "embedding function" in msg or "conflict" in msg:
            archived = archived_collection_name(collection_name)
            try:
                try:
                    existing = client.get_collection(collection_name, embedding_function=None)
                except TypeError:
                    existing = client.get_collection(collection_name)
                existing.modify(name=archived)
            except Exception as archive_exc:
                from fastapi import HTTPException

                logger.error(
                    "Embedding function conflict on %s; could not archive to %s: %s",
                    collection_name,
                    archived,
                    archive_exc,
                )
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"Index '{collection_name}' has an embedding function conflict "
                        f"and could not be archived safely (old vectors preserved): {archive_exc}"
                    ),
                ) from archive_exc
            logger.warning(
                "Embedding function conflict on %s: index kept as %s; creating a new %s",
                collection_name,
                archived,
                collection_name,
            )
            return client.get_or_create_collection(collection_name, embedding_function=ef)
        raise


def archived_collection_name(collection_name: str, now=None) -> str:
    """Name for an index set aside by a model change (Chroma: 3-63 chars, [A-Za-z0-9._-])."""
    from datetime import datetime, timezone

    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%S")
    suffix = f"__prev_{stamp}"
    return f"{collection_name[: 63 - len(suffix)]}{suffix}"


def heal_collection_dimension(client, collection, collection_name: str, probe_vec: List[float]):
    """Auto-reset a stale vector collection whose stored embedding dimension no
    longer matches the active embedder, and return the collection to use.

    Pre-fix installs built ``knowledge`` with ChromaDB's 384-dim default
    embedder; adding 768-dim local vectors now raises a dimensionality error.
    Those old vectors are unsearchable with the new embedder anyway, so on a
    mismatch we drop and recreate the collection — the user never has to delete
    ``chromadb`` dirs by hand (zero-install exe stays self-healing).

    The check uses an explicit-embedding canary add (bypasses the embedding
    function) so it is deterministic and offline-safe.
    """
    canary_id = "__benny_dim_canary__"
    vec = [float(x) for x in (probe_vec or [])]
    if not vec:
        return collection  # nothing to check against; let real adds proceed
    try:
        collection.add(ids=[canary_id], embeddings=[vec], documents=["canary"])
        # Clean up the canary so it never pollutes retrieval.
        try:
            collection.delete(ids=[canary_id])
        except Exception:
            pass
        return collection
    except Exception as e:
        msg = str(e).lower()
        if "dimension" in msg or "dimensionality" in msg:
            # T-050 F1b: a new embedding model builds a new index; the old vectors are
            # kept (renamed aside), never deleted (owner rule 2026-12-21).
            archived = archived_collection_name(collection_name)
            collection.modify(name=archived)
            logger.warning(
                "Embedding dimension changed: index %s kept as %s; building a new %s",
                collection_name,
                archived,
                collection_name,
            )
            return get_knowledge_collection(client, collection_name)
        # Unknown failure — best-effort canary cleanup, then re-raise so the
        # caller surfaces a real indexing problem rather than masking it.
        try:
            collection.delete(ids=[canary_id])
        except Exception:
            pass
        raise


@tool
def search_knowledge_workspace(
    query: str, workspace: str = "default", top_k: int = 20, active_nexus_id: Optional[str] = None
) -> str:
    """
    Search the workspace knowledge base using semantic similarity.

    Args:
        query: Search query to find relevant documents
        workspace: Workspace ID for scoped search
        top_k: Number of results to return

    Returns:
        Formatted search results with sources and relevance scores
    """
    try:
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)

        if collection.count() == 0:
            return "📭 Knowledge base is empty. Ingest documents first."

        # Filter by run_id if a Nexus is active
        query_params = {"query_texts": [query], "n_results": min(top_k, collection.count())}
        if active_nexus_id and active_nexus_id.strip() and active_nexus_id != "neural_nexus":
            query_params["where"] = {"run_id": active_nexus_id.strip()}

        results = query_collection(workspace, collection, **query_params)

        if not results["documents"][0]:
            return "No relevant documents found."

        output_lines = [f"🔍 Found {len(results['documents'][0])} results for: '{query}'\n"]

        for i, (doc, meta, distance) in enumerate(
            zip(results["documents"][0], results["metadatas"][0], results["distances"][0])
        ):
            source = meta.get("source", "Unknown")
            relevance = round((1 - distance) * 100, 1)
            output_lines.append(f"**[{i+1}] {source}** (relevance: {relevance}%)")
            output_lines.append(f"```\n{doc[:500]}{'...' if len(doc) > 500 else ''}\n```\n")

        return "\n".join(output_lines)

    except Exception as e:
        return f"❌ Search error: {str(e)}"


@tool
def list_available_documents(workspace: str = "default") -> str:
    """
    List all documents in a workspace's knowledge base.

    Args:
        workspace: Workspace ID

    Returns:
        List of documents with chunk counts
    """
    try:
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)

        if collection.count() == 0:
            return "📭 No documents in knowledge base."

        # Get all metadata to extract unique sources
        all_data = collection.get(include=["metadatas"])
        sources = {}

        for meta in all_data["metadatas"]:
            source = meta.get("source", "Unknown")
            sources[source] = sources.get(source, 0) + 1

        output_lines = [
            f"📚 Knowledge Base: {len(sources)} documents ({collection.count()} total chunks)\n"
        ]
        for source, chunks in sorted(sources.items()):
            output_lines.append(f"  • {source} ({chunks} chunks)")

        return "\n".join(output_lines)

    except Exception as e:
        return f"❌ Error listing documents: {str(e)}"


@tool
def read_full_document(document_name: str, workspace: str = "default") -> str:
    """
    Retrieve complete document content from the knowledge base.

    Args:
        document_name: Name of document to read
        workspace: Workspace ID

    Returns:
        Full document text (pass-by-reference if >5KB)
    """
    try:
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)

        # Get all chunks for this document
        all_data = collection.get(
            where={"source": document_name}, include=["documents", "metadatas"]
        )

        if not all_data["documents"]:
            return f"❌ Document '{document_name}' not found in knowledge base."

        # Sort by chunk index if available
        chunks = list(zip(all_data["documents"], all_data["metadatas"]))
        chunks.sort(key=lambda x: x[1].get("chunk_index", 0))

        full_text = "\n\n".join([doc for doc, _ in chunks])

        return smart_output(full_text, f"{document_name}_full.txt", workspace)

    except Exception as e:
        return f"❌ Error reading document: {str(e)}"
