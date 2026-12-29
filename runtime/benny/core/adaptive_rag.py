"""
Adaptive RAG Pipeline — Self-correcting retrieval with Smart Router.

Architecture:
  START → SmartRouter → [NoRetrieval | SingleStep | MultiHop] →
  GradeDocuments → GenerateAnswer → HallucinationGrader →
  AnswerGrader → [END | RewriteQuery → loop back]
"""

from __future__ import annotations

import json
import logging
from typing import List, Literal, Optional, TypedDict

from langgraph.graph import END, START, StateGraph

from ..core.embeddings import SearchUnavailable
from ..core.graph_db import multi_hop_traversal  # For multi-hop traversal
from ..core.models import call_model
from ..tools.knowledge import get_chromadb_client, get_knowledge_collection, query_collection

logger = logging.getLogger(__name__)

# =============================================================================
# STATE DEFINITION
# =============================================================================


class RetrievedDocument(TypedDict):
    """A single retrieved document with metadata."""

    content: str
    source: str
    relevance_score: float  # 0.0 to 1.0, set by RetrieverGrader


class AdaptiveRAGState(TypedDict):
    """State schema for the Adaptive RAG pipeline."""

    # Input
    query: str  # Original user query
    workspace: str  # Workspace for ChromaDB/Neo4j scoping
    model: str  # LLM model identifier (passed to call_model)

    # Routing
    route: Literal[
        "no_retrieval", "single_step", "multi_hop", "structured"
    ]  # Smart Router decision

    # Retrieval
    documents: List[RetrievedDocument]  # Raw retrieved documents
    graded_documents: List[RetrievedDocument]  # Documents that passed relevance grading

    # Generation
    generation: Optional[str]  # Generated answer

    # Quality Control
    hallucination_check: Optional[bool]  # True = grounded, False = hallucinated
    answer_quality: Optional[bool]  # True = adequate, False = needs improvement

    # Self-Correction
    rewritten_query: Optional[str]  # Refined query for retry
    retry_count: int  # Current retry iteration
    max_retries: int  # Maximum retries (default 3)

    # Metadata
    route_explanation: str  # Why the router chose this route
    execution_trace: List[str]  # Ordered list of nodes executed


# =============================================================================
# NODE FUNCTIONS
# =============================================================================


# Greetings and pleasantries are the only things a workspace with its own documents should
# ever answer from model memory. Kept deliberately tiny and literal: anything that is not
# obviously social gets retrieved, because the two mistakes are not equally costly.
_SOCIAL = frozenset(
    {
        "hi",
        "hey",
        "hello",
        "yo",
        "sup",
        "thanks",
        "thank you",
        "ta",
        "cheers",
        "ok",
        "okay",
        "cool",
        "nice",
        "great",
        "bye",
        "goodbye",
        "good morning",
        "good afternoon",
        "good evening",
        "good night",
        "how are you",
        "how are you?",
        "who are you",
        "who are you?",
        "what can you do",
        "what can you do?",
        "help",
        "ping",
        "test",
    }
)


def _is_social(query: str) -> bool:
    q = " ".join((query or "").strip().lower().split()).strip("!.,?")
    return q in _SOCIAL or (len(q) <= 3 and q.isalpha())


def _workspace_has_documents(workspace: str) -> bool:
    """Does this workspace hold anything of its own to answer from?

    Cheap and defensive: a count on the vector collection, then the PageIndex trees. Any
    failure answers False, because the guard below must never be the reason a query fails —
    it only decides whether to prefer the workspace's own material over the model's memory.
    """
    try:
        client = get_chromadb_client(workspace)
        if get_knowledge_collection(client).count() > 0:
            return True
    except Exception:
        pass
    try:
        from .pageindex_builder import list_trees

        return bool(list_trees(workspace))
    except Exception:
        return False


async def smart_router(state: AdaptiveRAGState) -> dict:
    """Classify the query into no_retrieval, single_step, multi_hop or structured.

    A model's classification is advisory here, not final. `no_retrieval` is the one route
    that never opens the workspace and never gets grounded — check_hallucination is skipped
    because there are no documents to check against — so a question answered there arrives
    unverifiable by construction. Asked "can an agent sign its own work", a question this
    estate answers with a hard rule, the router picked no_retrieval and returned a generic
    essay on digital signatures: fluent, confident, and contradicting the manual sitting in
    the workspace.

    So the choice is overridden deterministically when the workspace has material of its
    own. The two errors are not symmetric — retrieving for a greeting wastes one lookup,
    while skipping retrieval on a domain question yields a wrong answer that nothing checks —
    and the override is recorded in the explanation and the trace rather than applied quietly.
    """
    logger.info("--- NODE: smart_router ---")

    system_prompt = """You are a smart router for a RAG pipeline.
Your goal is to classify a user query into one of three routes based on its complexity:

1. `no_retrieval`: ONLY greetings and pleasantries — "Hi", "thanks", "who are you".
   Do NOT use this for questions, even ones that look like general knowledge. This workspace
   holds its own documents, and a plain-sounding question ("can an agent sign its own work?",
   "what is a proposal?") is usually asking what THESE documents say, not what the words mean
   in general. Answering such a question from memory produces a fluent answer that quietly
   contradicts the material. When in doubt, retrieve.
2. `single_step`: Questions requiring a simple document lookup but not complex relational reasoning.
   Example: "What does the Frolov report say about AI?", "Who is the CEO of Company X?".
3. `multi_hop`: Questions requiring cross-document reasoning, entity relationships, or causal chains.
   Example: "How would a recession in sector X affect portfolio Y based on the filings?".
4. `structured`: Questions about a specific long, structured document (manual, report, guide) where
   navigating its sections/table-of-contents is the right move.
   Example: "What does the user guide say about configuring the home directory?".

Respond ONLY with a JSON object: {"route": "no_retrieval" | "single_step" | "multi_hop" | "structured", "explanation": "Brief reasoning"}"""

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": state["query"]},
    ]

    # Pre-initialise so the except block can't raise UnboundLocalError when
    # call_model itself fails (e.g. the resolved provider is down / 500s). A
    # dead LLM must degrade to single_step retrieval, not crash the pipeline.
    response = ""
    route = "single_step"
    explanation = "Defaulted to single_step"
    try:
        response = await call_model(model=state["model"], messages=messages, temperature=0.0)
        # Handle cases where response might be wrapped in ```json ... ```
        clean_response = (response or "").strip()
        if clean_response.startswith("```json"):
            clean_response = clean_response[7:-3].strip()
        elif clean_response.startswith("```"):
            clean_response = clean_response[3:-3].strip()

        parsed = json.loads(clean_response)
        route = parsed.get("route", "single_step")
        explanation = parsed.get("explanation", "")
    except Exception as e:
        logger.warning(f"Router fell back to single_step ({e}). Raw: {response!r}")
        explanation = f"Defaulted to single_step (router LLM unavailable: {e})"

    # The backstop. Prompt wording alone would not carry this: the model is being asked to
    # know that a plain-sounding question is domain-specific, which is exactly what it cannot
    # know from the question alone.
    trace_entry = "smart_router"
    if route == "no_retrieval" and not _is_social(state["query"]):
        if _workspace_has_documents(state["workspace"]):
            logger.info(
                "Router said no_retrieval for a non-social query in a workspace with its own "
                "documents; retrieving instead."
            )
            route = "single_step"
            explanation = (
                f"{explanation} — overridden to single_step: this workspace has its own "
                f"documents, and an unretrieved answer here would be ungrounded by "
                f"construction (no_retrieval skips the hallucination check)."
            )
            trace_entry = "smart_router:no_retrieval-overridden"

    return {
        "route": route,
        "route_explanation": explanation,
        "execution_trace": state.get("execution_trace", []) + [trace_entry],
    }


async def retrieve_single_step(state: AdaptiveRAGState) -> dict:
    """Retrieve documents from ChromaDB."""
    logger.info("--- NODE: retrieve_single_step ---")

    query = state.get("rewritten_query") or state["query"]
    workspace = state["workspace"]

    try:
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)

        results = query_collection(workspace, collection, query_texts=[query], n_results=10)

        documents = []
        if results and results["documents"] and results["documents"][0]:
            for doc, meta in zip(results["documents"][0], results["metadatas"][0]):
                documents.append(
                    {
                        "content": doc,
                        "source": meta.get("source", "Unknown"),
                        "relevance_score": 0.0,
                    }
                )

        return {
            "documents": documents,
            "execution_trace": state.get("execution_trace", []) + ["retrieve_single_step"],
        }
    except SearchUnavailable:
        raise
    except Exception as e:
        logger.error(f"Retrieval failed: {e}")
        return {
            "documents": [],
            "execution_trace": state.get("execution_trace", []) + ["retrieve_single_step"],
        }


async def retrieve_multi_hop(state: AdaptiveRAGState) -> dict:
    """Retrieve from ChromaDB and perform multi-hop graph traversal."""
    logger.info("--- NODE: retrieve_multi_hop ---")

    query = state.get("rewritten_query") or state["query"]
    workspace = state["workspace"]

    # 1. ChromaDB Retrieval
    chroma_docs = []
    try:
        client = get_chromadb_client(workspace)
        collection = get_knowledge_collection(client)
        results = query_collection(workspace, collection, query_texts=[query], n_results=10)
        if results and results["documents"] and results["documents"][0]:
            for doc, meta in zip(results["documents"][0], results["metadatas"][0]):
                chroma_docs.append(
                    {
                        "content": doc,
                        "source": meta.get("source", "Unknown"),
                        "relevance_score": 0.0,
                    }
                )
    except SearchUnavailable:
        raise
    except Exception as e:
        logger.error(f"ChromaDB retrieval failed in multi-hop: {e}")

    # 2. Neo4j Multi-Hop Traversal
    graph_docs = multi_hop_traversal(query, workspace=workspace)
    formatted_graph_docs = []
    for gdoc in graph_docs:
        formatted_graph_docs.append(
            {"content": gdoc["content"], "source": gdoc["source"], "relevance_score": 0.0}
        )

    # Merge and deduplicate (by source/content simplified)
    merged = chroma_docs + formatted_graph_docs
    seen = set()
    deduped = []
    for d in merged:
        if d["content"] not in seen:
            deduped.append(d)
            seen.add(d["content"])

    return {
        "documents": deduped,
        "execution_trace": state.get("execution_trace", []) + ["retrieve_multi_hop"],
    }


async def retrieve_structured(state: AdaptiveRAGState) -> dict:
    """Vectorless retrieval over the PageIndex spine (PIX-F14).

    NPU-safe by design: ONE node-selection call over the compact abstract
    outline (titles + summaries only), then load the selected leaves' full text.
    No embedding server, no agentic N-hop traversal — two LLM round-trips total
    across the whole pipeline (select + generate).
    """
    logger.info("--- NODE: retrieve_structured ---")

    query = state.get("rewritten_query") or state["query"]
    workspace = state["workspace"]

    try:
        from .pageindex import abstract_outline
        from .pageindex_builder import list_trees, load_tree
    except Exception as e:
        logger.error(f"PageIndex unavailable, falling back to vector retrieval: {e}")
        return await retrieve_single_step(state)

    trees = {name: load_tree(workspace, name) for name in list_trees(workspace)}
    trees = {k: v for k, v in trees.items() if v}
    if not trees:
        # No spine built yet → fall back to the vector path so we still answer.
        logger.info("No PageIndex trees in workspace; falling back to single_step.")
        return await retrieve_single_step(state)

    # Build a compact catalogue: source → outline (titles + summaries, no body).
    catalogue = "\n\n".join(f"## {name}\n{abstract_outline(tree)}" for name, tree in trees.items())

    system_prompt = (
        "You navigate a document's table of contents. Given a question and a "
        "catalogue of documents with section ids in [brackets], return the "
        "section ids whose content most likely answers the question. Respond "
        'ONLY with a JSON array of strings like ["USER_GUIDE:0.2", "GUIDE:0.5"], '
        "using the form SOURCE:node_id. Pick at most 6."
    )
    user_prompt = f"QUESTION: {query}\n\nCATALOGUE:\n{catalogue}"

    selected: List[tuple] = []
    try:
        response = await call_model(
            model=state["model"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.0,
        )
        import re as _re

        match = _re.search(r"\[.*\]", response or "", _re.DOTALL)
        if match:
            for item in json.loads(match.group(0)):
                if isinstance(item, str) and ":" in item:
                    src, nid = item.split(":", 1)
                    selected.append((src.strip(), nid.strip()))
    except Exception as e:
        logger.warning(f"Structured node-selection failed ({e}); using top sections.")

    # Resolve selected (source, node_id) → text.
    #
    # A SELECTED BRANCH MEANS ITS SUBTREE, NOT NOTHING. Asked "which section covers X",
    # a model names the section — "0.0.5.0", the feature — not the individual leaf
    # beneath it. Matching only against leaves made every such answer resolve to
    # nothing, and the empty result then fell through to "first three leaves of the
    # document", which is an arbitrary slice of the front matter. The pipeline reported
    # three documents retrieved and three graded relevant while holding none of the
    # content asked for. Branch ids now expand to the leaves under them.
    from .pageindex import flatten_leaves, iter_nodes

    #
    # THE SOURCE LABEL IS A HINT; THE node_id IS THE KEY. The selector echoes back whatever
    # name it saw, and what it sees in the outline is the root node's TITLE — which for
    # "PRIME-SILO-MANUAL-PAGEINDEX.md" renders as "PRIME-SILO-MANUAL-PAGEINDEX". Keying
    # strictly on (source, node_id) therefore missed every id over one absent extension, and
    # the miss was indistinguishable from the model choosing badly. Match the source
    # leniently, and fall back to the node_id alone when only one document is loaded.
    documents: List[RetrievedDocument] = []
    node_index = {
        (name, node.get("node_id")): node
        for name, tree in trees.items()
        for node in iter_nodes(tree)
    }

    def _resolve(src: str, nid: str):
        exact = node_index.get((src, nid))
        if exact is not None:
            return exact
        s = (src or "").strip().lower()
        for (name, node_id), node in node_index.items():
            if node_id != nid:
                continue
            n = name.lower()
            # "MANUAL" ~ "MANUAL.md" ~ "manual.md"; a stem match is enough to identify a
            # document, and an id that exists in only one tree is unambiguous anyway.
            if n == s or n.startswith(s) or s.startswith(n.rsplit(".", 1)[0]):
                return node
        candidates = [n for (nm, n_id), n in node_index.items() if n_id == nid]
        return candidates[0] if len(candidates) == 1 else None

    chosen: List[dict] = []
    seen_ids: set = set()
    for key in selected:
        node = _resolve(key[0], key[1])
        if node is None:
            continue
        # A leaf carries its own text; a branch stands for everything under it.
        picked = [node] if not node.get("children") else flatten_leaves(node)
        for leaf in picked:
            nid = leaf.get("node_id")
            if nid in seen_ids or not (leaf.get("text") or "").strip():
                continue
            seen_ids.add(nid)
            chosen.append(leaf)
    chosen = chosen[:12]  # a selected branch can be large; cap what reaches the prompt

    selection_failed = not chosen
    if selection_failed:
        # Nothing the selector named could be resolved. Answering from the first few
        # leaves is a guess, not a retrieval, so it is still done (an answer beats a
        # blank) but it is recorded in the trace instead of passing for a hit.
        logger.warning(
            "Structured selection resolved to nothing (selected=%r); "
            "falling back to leading sections — treat this as unrouted.",
            selected,
        )
        for name, tree in trees.items():
            chosen.extend(flatten_leaves(tree)[:3])
        chosen = chosen[:6]

    for leaf in chosen:
        documents.append(
            {
                "content": leaf.get("text", ""),
                "source": f"{leaf.get('title', 'Section')} [{leaf.get('node_id', '')}]",
                "relevance_score": 1.0,
            }
        )

    return {
        "documents": documents,
        "execution_trace": state.get("execution_trace", [])
        + ["retrieve_structured" + (":unresolved-fallback" if selection_failed else "")],
    }


# Cap how many candidate docs we grade in one shot. Each extra excerpt costs
# prompt tokens, and local NPU context windows are small; 6 keeps the single
# grading call well inside a ~2k-token budget while still covering the top hits.
_MAX_GRADE_DOCS = 6


async def grade_documents(state: AdaptiveRAGState) -> dict:
    """Grade retrieved docs for relevance in a SINGLE batched LLM call.

    The original implementation issued one call per document (up to 10). On a
    local NPU that degrades under sustained load that would stall or time out,
    and because zero graded docs triggers a query rewrite it would then spiral
    into re-retrieval + re-grading. We instead grade all candidates in one call
    and, if the grader returns nothing usable, fall back to the top retrieved
    docs so generation always has real context to answer/validate against.
    """
    logger.info("--- NODE: grade_documents ---")

    query = state.get("rewritten_query") or state["query"]
    documents = state["documents"][:_MAX_GRADE_DOCS]

    if not documents:
        return {
            "graded_documents": [],
            "execution_trace": state.get("execution_trace", []) + ["grade_documents"],
        }

    listing = "\n\n".join(f"[{i}] {d['content'][:600]}" for i, d in enumerate(documents))
    system_prompt = (
        "You are a relevance grader. Given a question and a numbered list of "
        "document excerpts, return the indices of the excerpts that help answer "
        "the question. Respond ONLY with a JSON array of integers, e.g. [0,2]. "
        "If none are relevant, return []."
    )
    user_prompt = f"QUESTION: {query}\n\nEXCERPTS:\n{listing}"

    graded_documents = []
    try:
        response = await call_model(
            model=state["model"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.0,
        )

        import re as _re

        match = _re.search(r"\[[\d,\s]*\]", response or "")
        if match:
            for i in json.loads(match.group(0)):
                if isinstance(i, int) and 0 <= i < len(documents):
                    documents[i]["relevance_score"] = 1.0
                    graded_documents.append(documents[i])
    except Exception as e:
        logger.warning(f"Batched grading failed ({e}); falling back to top retrieved docs.")

    # Anti-spiral fallback: never hand generation an empty context when we DID
    # retrieve documents. Keep the top 3 so the model can answer/validate
    # instead of looping back into a rewrite (which multiplies local LLM calls).
    if not graded_documents and documents:
        for doc in documents[:3]:
            doc["relevance_score"] = 0.5
            graded_documents.append(doc)

    return {
        "graded_documents": graded_documents,
        "execution_trace": state.get("execution_trace", []) + ["grade_documents"],
    }


async def generate_answer(state: AdaptiveRAGState) -> dict:
    """Generate the answer based on context or parametric knowledge."""
    logger.info("--- NODE: generate_answer ---")

    query = state.get("rewritten_query") or state["query"]
    route = state["route"]
    graded_docs = state["graded_documents"]

    if route == "no_retrieval":
        system_prompt = "You are a helpful research assistant. Answer the question accurately based on your knowledge."
        context_str = "No external context used."
    else:
        system_prompt = """You are a helpful research assistant. Answer the question based STRICTLY on the provided context. 
If the context doesn't contain the answer, say so explicitly."""
        context_str = "\n".join([f"[Source: {d['source']}]\n{d['content']}" for d in graded_docs])

    user_prompt = f"CONTEXT:\n{context_str}\n\nQUESTION: {query}"

    try:
        generation = await call_model(
            model=state["model"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        )

        return {
            "generation": generation,
            "execution_trace": state.get("execution_trace", []) + ["generate_answer"],
        }
    except Exception as e:
        logger.error(f"Generation failed: {e}")
        return {
            "generation": f"Error generating answer: {str(e)}",
            "execution_trace": state.get("execution_trace", []) + ["generate_answer"],
        }


async def check_hallucination(state: AdaptiveRAGState) -> dict:
    """Check if the answer is grounded in the documents."""
    logger.info("--- NODE: check_hallucination ---")

    if state["route"] == "no_retrieval":
        return {
            "hallucination_check": True,
            "execution_trace": state.get("execution_trace", []) + ["check_hallucination"],
        }

    graded_docs = state["graded_documents"]
    generation = state["generation"]

    context_str = "\n".join([d["content"] for d in graded_docs])

    system_prompt = """You are a hallucination grader. evaluate if the generated answer is fully grounded in the provided facts.
Respond with ONLY 'yes' if it is grounded, or 'no' if it contains hallucinations or unverified info."""

    user_prompt = f"FACTS:\n{context_str}\n\nANSWER:\n{generation}"

    try:
        response = await call_model(
            model=state["model"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.0,
        )

        is_grounded = "yes" in response.lower()
        return {
            "hallucination_check": is_grounded,
            "execution_trace": state.get("execution_trace", []) + ["check_hallucination"],
        }
    except Exception as e:
        logger.warning(f"Hallucination check failed: {e}")
        return {"hallucination_check": True}  # Default to true on error to avoid loops


async def check_answer_quality(state: AdaptiveRAGState) -> dict:
    """Check if the answer addresses the user query."""
    logger.info("--- NODE: check_answer_quality ---")

    query = state["query"]
    generation = state["generation"]

    system_prompt = """You are a quality grader. Does the following answer adequately address the original question? Is it complete and useful? 
Respond with ONLY 'yes' or 'no'."""

    user_prompt = f"QUESTION: {query}\n\nANSWER: {generation}"

    try:
        response = await call_model(
            model=state["model"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.0,
        )

        is_adequate = "yes" in response.lower()
        return {
            "answer_quality": is_adequate,
            "execution_trace": state.get("execution_trace", []) + ["check_answer_quality"],
        }
    except Exception as e:
        logger.warning(f"Quality check failed: {e}")
        return {"answer_quality": True}


async def rewrite_query(state: AdaptiveRAGState) -> dict:
    """Rewrite the query for better retrieval."""
    logger.info("--- NODE: rewrite_query ---")

    query = state["query"]

    system_prompt = """The following question did not produce a satisfactory answer. 
Rewrite it to be more specific and searchable for a vector database. 
Return ONLY the rewritten question, nothing else."""

    try:
        new_query = await call_model(
            model=state["model"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": query},
            ],
        )

        return {
            "rewritten_query": new_query.strip(),
            "retry_count": state["retry_count"] + 1,
            "execution_trace": state.get("execution_trace", []) + ["rewrite_query"],
        }
    except Exception as e:
        logger.warning(f"Query rewrite failed: {e}")
        return {
            "retry_count": state["retry_count"] + 1,
            "execution_trace": state.get("execution_trace", []) + ["rewrite_query"],
        }


# =============================================================================
# ROUTING FUNCTIONS
# =============================================================================


def route_query(
    state: AdaptiveRAGState,
) -> Literal[
    "generate_answer", "retrieve_single_step", "retrieve_multi_hop", "retrieve_structured"
]:
    """Route after smart_router based on the classified route."""
    route = state.get("route", "single_step")
    if route == "no_retrieval":
        return "generate_answer"
    elif route == "multi_hop":
        return "retrieve_multi_hop"
    elif route == "structured":
        return "retrieve_structured"
    else:
        return "retrieve_single_step"


def after_grading(state: AdaptiveRAGState) -> Literal["generate_answer", "rewrite_query"]:
    """After grading, decide: generate or rewrite."""
    graded = state.get("graded_documents", [])
    if len(graded) == 0 and state.get("retry_count", 0) < state.get("max_retries", 3):
        return "rewrite_query"
    return "generate_answer"


def after_hallucination_check(
    state: AdaptiveRAGState,
) -> Literal["check_answer_quality", "rewrite_query"]:
    """After hallucination check: if hallucinated and retries left, rewrite."""
    if not state.get("hallucination_check", True) and state.get("retry_count", 0) < state.get(
        "max_retries", 3
    ):
        return "rewrite_query"
    return "check_answer_quality"


def after_answer_quality(state: AdaptiveRAGState) -> Literal["__end__", "rewrite_query"]:
    """After answer quality check: if poor and retries left, rewrite."""
    if not state.get("answer_quality", True) and state.get("retry_count", 0) < state.get(
        "max_retries", 3
    ):
        return "rewrite_query"
    return "__end__"


def after_rewrite(
    state: AdaptiveRAGState,
) -> Literal["retrieve_single_step", "retrieve_multi_hop", "retrieve_structured"]:
    """After rewrite, go back to retrieval using the original route."""
    route = state.get("route", "single_step")
    if route == "multi_hop":
        return "retrieve_multi_hop"
    if route == "structured":
        return "retrieve_structured"
    return "retrieve_single_step"


# =============================================================================
# GRAPH CONSTRUCTION
# =============================================================================


def build_adaptive_rag_graph(self_check: bool = True) -> StateGraph:
    """Build the Adaptive RAG LangGraph.

    self_check=True (default) grades the answer after generating it:
        router → retrieve → grade → generate → hallucination → quality → END

    It was previously off, and the reason was sound but too broad. Two separable
    things live under this flag: the CHECK, which costs one call and tells you
    whether the answer is grounded in the retrieved documents, and the REWRITE
    LOOP it triggers, which re-retrieves and re-generates and is what ran for
    minutes on a local model until the caller's connection dropped.

    Only the loop is expensive, and the loop is already governed by max_retries
    (default 0): after_hallucination_check only rewrites while retries remain,
    so the default configuration detects and reports without ever looping. The
    cost is two extra calls; the thing bought is that an ungrounded answer
    arrives labelled `hallucination_check: false` instead of arriving as a fact.

    That trade is worth making because the failure it catches is not theoretical:
    asked about a section it could not retrieve, this pipeline produced a
    block-quoted passage of an operating manual that does not exist, and nothing
    downstream could tell that from a real quotation. Pass self_check=False for
    latency-critical paths where an unverified answer is acceptable — but that
    should be a decision someone made, not the default.
    """
    graph = StateGraph(AdaptiveRAGState)

    graph.add_node("smart_router", smart_router)
    graph.add_node("retrieve_single_step", retrieve_single_step)
    graph.add_node("retrieve_multi_hop", retrieve_multi_hop)
    graph.add_node("retrieve_structured", retrieve_structured)
    graph.add_node("grade_documents", grade_documents)
    graph.add_node("generate_answer", generate_answer)
    graph.add_node("rewrite_query", rewrite_query)

    graph.add_edge(START, "smart_router")
    graph.add_conditional_edges(
        "smart_router",
        route_query,
        {
            "generate_answer": "generate_answer",
            "retrieve_single_step": "retrieve_single_step",
            "retrieve_multi_hop": "retrieve_multi_hop",
            "retrieve_structured": "retrieve_structured",
        },
    )
    graph.add_edge("retrieve_single_step", "grade_documents")
    graph.add_edge("retrieve_multi_hop", "grade_documents")
    graph.add_edge("retrieve_structured", "grade_documents")
    graph.add_conditional_edges(
        "grade_documents",
        after_grading,
        {
            "generate_answer": "generate_answer",
            "rewrite_query": "rewrite_query",
        },
    )
    graph.add_conditional_edges(
        "rewrite_query",
        after_rewrite,
        {
            "retrieve_single_step": "retrieve_single_step",
            "retrieve_multi_hop": "retrieve_multi_hop",
            "retrieve_structured": "retrieve_structured",
        },
    )

    if self_check:
        graph.add_node("check_hallucination", check_hallucination)
        graph.add_node("check_answer_quality", check_answer_quality)
        graph.add_conditional_edges(
            "generate_answer",
            lambda s: (
                "check_answer_quality" if s["route"] == "no_retrieval" else "check_hallucination"
            ),
            {
                "check_hallucination": "check_hallucination",
                "check_answer_quality": "check_answer_quality",
            },
        )
        graph.add_conditional_edges(
            "check_hallucination",
            after_hallucination_check,
            {
                "check_answer_quality": "check_answer_quality",
                "rewrite_query": "rewrite_query",
            },
        )
        graph.add_conditional_edges(
            "check_answer_quality",
            after_answer_quality,
            {
                "__end__": END,
                "rewrite_query": "rewrite_query",
            },
        )
    else:
        # Lean: stop after a grounded answer — no extra LLM round-trips.
        graph.add_edge("generate_answer", END)

    return graph.compile()


async def run_adaptive_rag(
    query: str,
    workspace: str = "default",
    model: Optional[str] = None,
    max_retries: int = 0,
    self_check: bool = True,
) -> AdaptiveRAGState:
    """Execute the Adaptive RAG pipeline.

    Grading is on and the rewrite loop is off (max_retries=0): the answer is
    checked against its sources and labelled, without the re-retrieval cycle
    that made the full self-correcting variant unusable on a local model.
    """
    # Honour local-first routing: when the caller doesn't pin a model, resolve
    # the workspace's configured chat model (Agents screen / manifest) instead
    # of a hardcoded default that may not be loaded on this machine.
    if not model:
        try:
            from ..core.models import get_active_model

            model = await get_active_model(workspace, role="chat")
        except Exception:
            model = "fastflowlm/default"

    graph = build_adaptive_rag_graph(self_check=self_check)

    initial_state: AdaptiveRAGState = {
        "query": query,
        "workspace": workspace,
        "model": model,
        "route": "single_step",  # Will be overwritten by smart_router
        "documents": [],
        "graded_documents": [],
        "generation": None,
        "hallucination_check": None,
        "answer_quality": None,
        "rewritten_query": None,
        "retry_count": 0,
        "max_retries": max_retries,
        "route_explanation": "",
        "execution_trace": [],
    }

    result = await graph.ainvoke(initial_state)
    return result
