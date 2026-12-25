"""
Multi-Model Orchestration - LiteLLM integration with local/cloud providers
"""

import datetime
import functools
import json
import logging
import os
from typing import Any, Dict, List, Optional

import anyio
import httpx
from litellm import completion

from .event_bus import event_bus
from .litert_engine import LiteRTEngine

# Local Executor imports (added for direct access)
from .local_executor import _as_text, resolve_executor

logger = logging.getLogger(__name__)

# Registry of local providers and their base URLs
LOCAL_PROVIDERS = {
    "ollama": {
        "port": 11434,
        "base_url": "http://localhost:11434/v1",
        "doc_url": "https://ollama.com",
    },
    "lemonade": {
        "port": 13305,
        "base_url": "http://127.0.0.1:13305/api/v1",
        "docs": "https://github.com/skybluecycology/lemonade",
        "startup_cmd": "LemonadeServer.exe serve --port 13305",
        "check_url": "http://127.0.0.1:13305/api/v1/models",
    },
    "fastflowlm": {
        "port": 52625,
        "base_url": "http://localhost:52625/v1",
        "docs": "https://github.com/skybluecycology/fastflow",
    },
    "lmstudio": {
        "port": 1234,
        "base_url": "http://localhost:1234/v1",
        "docs": "https://lmstudio.ai",
    },
}

# ---------------------------------------------------------------------------
# Cloud providers with custom base URLs (OpenAI-compatible APIs).
# API keys are read from env vars at call time — never stored here.
# ---------------------------------------------------------------------------
CLOUD_PROVIDERS = {
    "nvidia_nim": {
        "base_url": "https://integrate.api.nvidia.com/v1",
        "api_key_env": "NVIDIA_API_KEY",
        "docs": "https://build.nvidia.com/explore/reasoning",
        "offline_safe": False,  # requires internet — blocked by BENNY_OFFLINE=1
    },
}

MODEL_REGISTRY = {
    # Cloud providers
    "openai/gpt-4o": {"provider": "openai", "model": "gpt-4o", "cost_per_1k": 0.03},
    "anthropic/claude-3-sonnet": {
        "provider": "anthropic",
        "model": "claude-3-sonnet-20240229",
        "cost_per_1k": 0.015,
    },
    # Local models for privacy and cost savings
    "local_lemonade": {
        "model": "qwen3.5-9b-FLM",
        "provider": "lemonade",
        "cost_per_1k": 0.0,
        "use_for": ["offline", "sensitive_data", "testing", "reasoning", "content_generation"],
    },
    "local_ollama": {
        "model": "ollama/llama3",
        "provider": "ollama",
        "cost_per_1k": 0.0,
        "use_for": ["offline", "sensitive_data"],
    },
    "local_fastflow": {
        "model": "openai/deepseek-r1:8b",
        "provider": "fastflowlm",
        "cost_per_1k": 0.0,
        "use_for": ["intel_npu", "offline", "testing", "reasoning"],
    },
    "local_lmstudio": {
        "model": "openai/Gemma-4-E4B-it-GGUF",  # Optimized ID for Lemonade-compatible requests
        "provider": "lmstudio",
        "cost_per_1k": 0.0,
        "use_for": ["offline", "sensitive_data", "testing", "reasoning"],
    },
    "local_litert": {
        "model": "litert/gemma-4-E4B-it.litertlm",
        "provider": "litert",
        "cost_per_1k": 0.0,
        "use_for": ["on-device", "offline", "npu-accelerated", "testing", "gemma-4"],
    },
    "voice_speed": {
        "model": "openai/qwen3-tk-4b-FLM",
        "provider": "lemonade",
        "cost_per_1k": 0.0,
        "use_for": ["voice", "speed", "high_speed", "low_latency"],
    },
    # ---------------------------------------------------------------------------
    # NVIDIA NIM — OpenAI-compatible cloud inference
    # API key: NVIDIA_API_KEY env var (never stored in registry)
    # Browse full catalogue: https://build.nvidia.com/explore/reasoning
    # ---------------------------------------------------------------------------
    "nvidia/deepseek-ai/deepseek-r1": {
        "provider": "nvidia_nim",
        "model": "deepseek-ai/deepseek-r1",
        "cost_per_1k": 0.004,
        "use_for": ["reasoning", "cloud", "nvidia", "thinking"],
    },
    "nvidia/deepseek-ai/deepseek-v3": {
        "provider": "nvidia_nim",
        "model": "deepseek-ai/deepseek-v3",
        "cost_per_1k": 0.0004,
        "use_for": ["general", "cloud", "nvidia"],
    },
    "nvidia/meta/llama-3.3-70b-instruct": {
        "provider": "nvidia_nim",
        "model": "meta/llama-3.3-70b-instruct",
        "cost_per_1k": 0.00077,
        "use_for": ["general", "cloud", "nvidia", "instruction"],
    },
    "nvidia/mistralai/mistral-large-2-instruct": {
        "provider": "nvidia_nim",
        "model": "mistralai/mistral-large-2-instruct",
        "cost_per_1k": 0.002,
        "use_for": ["general", "cloud", "nvidia"],
    },
    "nvidia/google/gemma-3-27b-it": {
        "provider": "nvidia_nim",
        "model": "google/gemma-3-27b-it",
        "cost_per_1k": 0.0002,
        "use_for": ["general", "cloud", "nvidia"],
    },
    # AOS-001 OQ-1 (2026-04-26): default model for all AOS personas.
    # Exact Lemonade model name confirmed at Phase 0 wire-up — adjust the
    # "model" string below if the Lemonade catalogue uses a different slug.
    # Fallback: alias resolves to "local_lemonade" if qwen3_5_9b is absent.
    "qwen3_5_9b": {
        "model": "openai/Qwen3-8B-Instruct-FLM",
        "provider": "lemonade",
        "cost_per_1k": 0.0,
        "use_for": ["sdlc", "offline", "planner", "architect", "aos_default"],
    },
    # VIS-001 / ADR-003: local vision-language model for the `vision` role
    # (figure/diagram/chart/table description). OQ-1 (2026-06-28) confirmed
    # qwen3vl-it-4b-FLM on Lemonade accepts OpenAI `image_url` content and truly
    # sees images. Workspaces route a role here via manifest model_roles["vision"].
    "qwen3vl": {
        "model": "qwen3vl-it-4b-FLM",
        "provider": "lemonade",
        "cost_per_1k": 0.0,
        "use_for": ["vision", "offline", "image", "diagram", "chart", "ocr"],
    },
}


# =============================================================================
# PORTABILITY / OFFLINE HARDENING (PBR-001 Phase 3)
# =============================================================================

# Prefixes that identify a model string as pointing at a local provider.
# ``litert`` is the only one that doesn't carry a live process — it's an
# on-device inference engine — but it is still "local" for the purposes of
# offline/local-only policy.
_LOCAL_PREFIXES: tuple[str, ...] = tuple(f"{name}/" for name in LOCAL_PROVIDERS.keys())


def is_local_model(model_name: str) -> bool:
    """Return True if ``model_name`` is served by a local provider."""
    if model_name.startswith(_LOCAL_PREFIXES) or model_name.startswith("litert/"):
        return True

    # nvidia/ prefix is always a remote cloud provider
    if model_name.startswith("nvidia/"):
        return False

    # Check if it's a registry key pointing to a local provider
    if model_name in MODEL_REGISTRY:
        provider = MODEL_REGISTRY[model_name].get("provider", "").lower()
        return provider in LOCAL_PROVIDERS or provider == "litert"

    return False


def _offline_enabled() -> bool:
    """Return True if the BENNY_OFFLINE kill-switch is active."""
    return os.environ.get("BENNY_OFFLINE", "").lower() in ("1", "true", "yes")


class OfflineRefusal(Exception):
    """Raised when a non-local model is requested while offline mode is active."""


# =============================================================================
# MODEL RESOLUTION
# =============================================================================


def get_model_config(model_id: str) -> Dict[str, Any]:
    """Resolve a model ID to a provider and configuration."""
    if model_id in MODEL_REGISTRY:
        config = dict(MODEL_REGISTRY[model_id])
        # Enrich cloud-provider registry entries with base_url / api_key_env
        provider = config.get("provider", "")
        if provider in CLOUD_PROVIDERS and "base_url" not in config:
            config.update(
                {
                    "base_url": CLOUD_PROVIDERS[provider]["base_url"],
                    "api_key_env": CLOUD_PROVIDERS[provider]["api_key_env"],
                }
            )
        return config

    # Handle direct provider/model strings
    if "/" in model_id:
        provider, model = model_id.split("/", 1)
        config = {"provider": provider, "model": model, "cost_per_1k": 0.0}
        # Inject base_url for local providers if not in registry
        if provider in LOCAL_PROVIDERS:
            config["base_url"] = LOCAL_PROVIDERS[provider]["base_url"]
        # nvidia/org/model-name — everything after "nvidia/" is the NIM model slug
        elif provider == "nvidia":
            nim = CLOUD_PROVIDERS["nvidia_nim"]
            config["provider"] = "nvidia_nim"
            config["model"] = model  # full slug e.g. "deepseek-ai/deepseek-r1"
            config["base_url"] = nim["base_url"]
            config["api_key_env"] = nim["api_key_env"]
        return config

    return {"provider": "openai", "model": model_id, "cost_per_1k": 0.0}


# =============================================================================
# RUN-LEVEL MODEL AFFINITY (A8 — 2026-07-06 swap-thrash incident)
# =============================================================================
# One run must never alternate models/engines by accident. On a single NPU,
# graph_synthesis calls pinned to qwen (FLM engine) alternating with
# default-role calls resolved by catalog order to a GGUF model (llamacpp
# engine) evict each other on EVERY alternation; the load race then fails
# both sides with "No model loaded". The /rag/ingest handler registers the
# request's model here; every role in that run that the workspace manifest
# does not EXPLICITLY map then resolves to the run's primary model.
_RUN_MODEL_AFFINITY: Dict[str, str] = {}
_RUN_MODEL_AFFINITY_MAX = 512


def set_run_model_affinity(run_id: str, model: str) -> None:
    """Pin a run's primary model. First write wins — a mid-run caller cannot
    flip the run onto a second engine."""
    if not run_id or not model or run_id in _RUN_MODEL_AFFINITY:
        return
    if len(_RUN_MODEL_AFFINITY) >= _RUN_MODEL_AFFINITY_MAX:
        # insertion-ordered dict: drop the oldest half (runs are transient)
        for k in list(_RUN_MODEL_AFFINITY)[: _RUN_MODEL_AFFINITY_MAX // 2]:
            _RUN_MODEL_AFFINITY.pop(k, None)
    _RUN_MODEL_AFFINITY[run_id] = model


def get_run_model_affinity(run_id: Optional[str]) -> Optional[str]:
    return _RUN_MODEL_AFFINITY.get(run_id) if run_id else None


def clear_run_model_affinity() -> None:
    """Test hook."""
    _RUN_MODEL_AFFINITY.clear()


async def get_active_model(
    workspace_id: str = "default",
    role: str = "chat",
    run_id: Optional[str] = None,
    executor_override: Optional[str] = None,
    local_only: bool = False,
) -> str:
    """Determine which model is currently 'active' for a role in a workspace."""
    if executor_override:
        if local_only and not is_local_model(executor_override):
            raise ValueError(f"local_only is True; refusing cloud model: {executor_override}")
        return executor_override

    resolved = await _get_active_model_raw(workspace_id, role, run_id)
    if local_only and not is_local_model(resolved):
        raise ValueError(f"local_only is True; refusing cloud model: {resolved}")
    return resolved


def _loaded_model_from_health(hdata: dict) -> Optional[str]:
    """Extract the currently-loaded LLM id from a local provider's /health payload.

    A8.3 (2026-07-08): real lemonade reports loaded models as
    ``all_models_loaded: [{"model_name": ..., "type": "llm"}, ...]`` (a list) —
    the authoritative shape. Older code scanned only the flat ``model_loaded``
    key, so against live lemonade the loaded-model preference silently fell
    through to catalog roulette (the exact swap-thrash A8 exists to prevent).
    Prefer the list form (an ``llm``-typed entry, else the first), then fall
    back to the flat keys for providers/versions that only expose those.
    """
    entries = hdata.get("all_models_loaded")
    if isinstance(entries, list) and entries:
        llm_entries = [e for e in entries if isinstance(e, dict) and e.get("type") == "llm"]
        chosen = (llm_entries or [e for e in entries if isinstance(e, dict)] or [None])[0]
        if isinstance(chosen, dict):
            name = chosen.get("model_name") or chosen.get("model")
            if isinstance(name, str) and name:
                return name
    for key in ("model_loaded", "loaded_model", "model"):
        loaded = hdata.get(key)
        if isinstance(loaded, str) and loaded:
            return loaded
    return None


async def _get_active_model_raw(
    workspace_id: str = "default", role: str = "chat", run_id: Optional[str] = None
) -> str:
    """Determine which model is currently 'active' for a role in a workspace."""
    # Priority -1: Global environment override
    env_default = os.environ.get("BENNY_DEFAULT_MODEL")
    if env_default:
        return env_default

    # Priority 0: Check for an active swarm manifest snapshot in the run_store
    if run_id:
        try:
            from ..persistence.run_store import get_run

            record = get_run(run_id)
            if record and record.manifest_snapshot:
                # SwarmManifest.config.model is the primary override
                cfg = record.manifest_snapshot.get("config", {})
                if cfg.get("model"):
                    return cfg["model"]
                # Fallback to variables.model
                vrs = record.manifest_snapshot.get("variables", {})
                if vrs.get("model"):
                    return vrs["model"]
        except Exception as e:
            logger.debug(f"RunStore lookup failed for {run_id}: {e}")

    manifest = None
    try:
        from .workspace import load_manifest

        manifest = load_manifest(workspace_id)
    except Exception as e:
        logger.debug(f"Manifest load failed for {workspace_id}: {e}")

    # 1. Explicit role-specific mapping — the ONLY thing that may put a second
    #    model inside a run (opt-in alternation, e.g. a vision role).
    if manifest is not None:
        if hasattr(manifest, "model_roles") and role in manifest.model_roles:
            return manifest.model_roles[role]

    # 2. Run-level affinity (A8): the run's primary model, registered by the
    #    entry handler (e.g. /rag/ingest from the request's `model` field).
    #    Beats the workspace default — a run already committed to one engine.
    affinity = get_run_model_affinity(run_id)
    if affinity:
        return affinity

    # 3. Workspace default
    if manifest is not None:
        if hasattr(manifest, "default_model") and manifest.default_model:
            return manifest.default_model

    # 4. Auto-detect local providers (Heartbeat probe)
    # Increased timeout (5.0s) to handle busy local NPUs/CPUs (PBR-001 Phase 3)
    for provider_name, config in LOCAL_PROVIDERS.items():
        try:
            # OpenAI-compatible model list lives at <base_url>/models (e.g.
            # http://localhost:1234/v1/models). The old `.replace("/v1","/models")`
            # STRIPPED the /v1 segment → hit a 404 path, so local chat models were
            # never detected and routing leaked to openai/gpt-4o (which has no key
            # in a local/bundled install → "Missing OPENAI_API_KEY").
            models_url = config["base_url"].rstrip("/") + "/models"
            async with httpx.AsyncClient(timeout=5.0) as client:
                resp = await client.get(models_url)
                if resp.status_code != 200:
                    continue
                data = resp.json()
                models = data.get("data", [])
                if not models:
                    continue
                catalog_ids = [m.get("id") for m in models if m.get("id")]

                # 4a. Prefer the provider's CURRENTLY LOADED model — a
                #     swap-free choice by definition (A8: catalog order once
                #     picked DeepSeek-GGUF while qwen-FLM was loaded, and the
                #     two engines evicted each other all night).
                try:
                    health_url = config["base_url"].rstrip("/") + "/health"
                    hresp = await client.get(health_url)
                    if hresp.status_code == 200:
                        hdata = hresp.json()
                        loaded = _loaded_model_from_health(hdata)
                        if loaded:
                            resolved = f"{provider_name}/{loaded}"
                            if run_id:
                                set_run_model_affinity(run_id, resolved)
                            return resolved
                except Exception:
                    pass  # no health endpoint — fall through to catalog

                # 4b. Last resort: first catalog entry. Legal but LOUD, and
                #     sticky per run so even the fallback cannot ping-pong
                #     two engines within one run.
                resolved = f"{provider_name}/{catalog_ids[0]}"
                logger.warning(
                    "model roulette: no explicit model for role=%r ws=%r run=%r — "
                    "falling back to first catalog entry %r. Pin BENNY_DEFAULT_MODEL "
                    "or pass `model` on the request to avoid engine swaps.",
                    role,
                    workspace_id,
                    run_id,
                    resolved,
                )
                if run_id:
                    set_run_model_affinity(run_id, resolved)
                return resolved
        except Exception:
            pass

    # T-061 (carry C1-02): reaching here means no pin, no manifest model and no reachable local
    # provider. One wedge produced 574 silent call_model failures on "lemonade/default"; say so loudly.
    logger.error(
        "no model resolvable for role=%r ws=%r run=%r: BENNY_DEFAULT_MODEL unset and no local provider "
        "answered /models — returning a placeholder that WILL fail. Pin BENNY_DEFAULT_MODEL (the "
        "F:\\ launch wrapper does) or start the local model host.",
        role,
        workspace_id,
        run_id,
    )
    # 4. Global fallback — stay local-first.
    # Leaking to a cloud model here means an offline/bundled install silently
    # fails with "Missing OPENAI_API_KEY" (the synthesis path carries no key).
    # Only use the cloud default when we're online AND a key is actually present.
    if workspace_id != "default":
        return "lemonade/default"
    if _offline_enabled() or not os.environ.get("OPENAI_API_KEY"):
        return "lemonade/default"
    return "openai/gpt-4o"


# =============================================================================
# LOGGING & AUDIT
# =============================================================================


def log_llm_call(data: Dict[str, Any]):
    """Log LLM call metadata to a JSONL file for audit and fine-tuning."""
    log_file = os.path.join("logs", "llm_calls.jsonl")
    os.makedirs("logs", exist_ok=True)
    with open(log_file, "a", encoding="utf-8") as f:
        f.write(json.dumps(data) + "\n")


# =============================================================================
# CORE DISPATCHER
# =============================================================================


async def _await_if_needed(obj):
    if hasattr(obj, "__await__"):
        return await obj
    return obj


def _run_completion(**kwargs):
    """Sync wrapper for litellm.completion to allow easy patching."""
    return completion(**kwargs)


async def _complete_off_loop(**kwargs):
    """Run the blocking LLM call in a worker thread, never on the event loop.

    Found live 2026-11-22 (T-029): litellm.completion is synchronous, and calling it straight
    from async call_model froze the whole API for the length of every model call. A clustering
    pass that names thousands of communities (each a call_model) refused /api/health for an hour
    and timed out every LONGVIEW code scan. A patched _run_completion may return a coroutine
    (tests do), so the result is still awaited if needed.
    """
    result = await anyio.to_thread.run_sync(functools.partial(_run_completion, **kwargs))
    return await _await_if_needed(result)


def _thinking_disabled(model: str, actual_model: str, workspace_id: str) -> bool:
    """True if the operator explicitly toggled this model to 'off' in the Agents
    screen (manifest model_thinking). Back-compat wrapper around the tri-state
    override; the full profile-aware decision lives in model_profiles."""
    return _operator_thinking_override(model, actual_model, workspace_id) is True


def thinking_off_extra(model: Optional[str]) -> Dict[str, Any]:
    """Request keys that turn hidden reasoning off for this model's server.

    Qwen-style templates read chat_template_kwargs.enable_thinking. LM Studio ignores
    that and honours reasoning_effort "none" (T-050 F6c: without it gemma-4-e4b-agent
    returned its whole community-naming reply as reasoning, 0-char content).
    """
    extra: Dict[str, Any] = {"chat_template_kwargs": {"enable_thinking": False}}
    if str(model or "").lower().startswith("lmstudio/"):
        extra["reasoning_effort"] = "none"
    return extra


def _operator_thinking_override(model: str, actual_model: str, workspace_id: str):
    """Tri-state operator override from manifest.model_thinking: True ('off' →
    suppress), False ('on' → keep), or None (no explicit override → defer to the
    model profile). Compares on the BARE model id so a toggle set as
    "Qwen3-8B-Hybrid" matches a prefixed call "lemonade/Qwen3-8B-Hybrid"."""
    try:
        from .workspace import load_manifest

        prefs = getattr(load_manifest(workspace_id), "model_thinking", {}) or {}
    except Exception:
        return None
    if not prefs:
        return None
    model_bare = {key.split("/")[-1] for key in (model, actual_model) if key}
    for pref_key, value in prefs.items():
        if pref_key.split("/")[-1] in model_bare:
            if value == "off":
                return True
            if value == "on":
                return False
    return None


async def call_model(
    model: str,
    messages: List[Dict[str, str]],
    temperature: float = 0.7,
    max_tokens: int = 2048,
    fallbacks: Optional[List[str]] = None,
    timeout: Optional[float] = None,
    run_id: Optional[str] = None,
    authorized_tools: Optional[List[str]] = None,
    workspace_id: Optional[str] = None,
    role: Optional[str] = None,
) -> str:
    """
    Main entry point for LLM inference.
    Handles LiteRT (local), LiteLLM (cloud/local), and system prompt augmentation.
    """
    print(f"DEBUG: call_model(model='{model}', run_id='{run_id}')")

    # Force low temperature for structured local planners to prevent schema hallucinations
    if role == "planner" and is_local_model(model):
        temperature = 0.1
        print(f"DEBUG: Local planner detected. Clamped temperature to {temperature}")

    # 0. RESOLVE REGISTRY KEY (Ensures LiteLLM doesn't see 'local_lemonade')
    actual_model = model
    if model in MODEL_REGISTRY:
        config = MODEL_REGISTRY[model]
        actual_model = config.get("model", model)
        provider = config.get("provider", "").lower()
        if "/" not in actual_model and provider:
            actual_model = f"{provider}/{actual_model}"
        print(f"DEBUG: Resolved registry key '{model}' to '{actual_model}'")

    start_ts = datetime.datetime.now()
    log_data = {"ts": start_ts.isoformat(), "run_id": run_id, "model": model, "ok": False}

    # 1. OFFLINE KILL-SWITCH (PBR-001 Phase 3)
    if _offline_enabled() and not is_local_model(model):
        raise OfflineRefusal(f"BENNY_OFFLINE is set; refusing to call non-local model: {model}")

    # 2. SYSTEM PROMPT AUGMENTATION
    # Prefer an explicitly-passed workspace_id (e.g. from the synthesis engine,
    # whose extraction prompts carry no "workspace:" system marker). Fall back to
    # parsing it out of a system message for callers that embed it there.
    if not workspace_id:
        workspace_id = "default"
        for msg in messages:
            if msg.get("role") == "system" and "workspace:" in msg.get("content", ""):
                import re

                match = re.search(r"workspace:\s*(\S+)", msg["content"])
                if match:
                    workspace_id = match.group(1)
                    break

    from ..governance.operating_manual import build_system_prompt_augmentation

    augmentation = build_system_prompt_augmentation(workspace_id, tools=authorized_tools)
    if augmentation:
        system_found = False
        for i, msg in enumerate(messages):
            if msg.get("role") == "system":
                messages[i]["content"] = augmentation + msg.get("content", "")
                system_found = True
                break
        if not system_found:
            messages.insert(0, {"role": "system", "content": augmentation})

    # 2b. THINKING SUPPRESSION (profile-aware, default-safe)
    # The model profile classifies each model as capable / fragile / none; for a
    # 'capable' model on a structured role (e.g. graph_synthesis) hidden reasoning
    # is auto-suppressed so triple extraction gets parseable JSON — no operator
    # toggle required. 'fragile' (FLM) models are never touched (/no_think empties
    # them). An explicit Agents-screen toggle (model_thinking) still wins for
    # capable/none models. Suppression uses BOTH the Qwen "/no_think" soft
    # directive and chat_template_kwargs.enable_thinking=false so the local-executor
    # and LiteLLM paths both inherit it.
    think_extra = None
    from .model_profiles import should_suppress_thinking

    _override = _operator_thinking_override(model, actual_model, workspace_id)
    if should_suppress_thinking(
        model, actual_model, workspace_id, role, operator_override=_override
    ):
        for i in range(len(messages) - 1, -1, -1):
            if messages[i].get("role") == "user":
                content = messages[i].get("content", "")
                # Multimodal (vision) content is a list of parts — prepend the
                # directive to the first text part (or insert one) instead of
                # string-concatenating, which would crash on a list (VIS-001).
                if isinstance(content, list):
                    for part in content:
                        if isinstance(part, dict) and part.get("type") == "text":
                            part["text"] = "/no_think\n" + part.get("text", "")
                            break
                    else:
                        content.insert(0, {"type": "text", "text": "/no_think\n"})
                else:
                    messages[i]["content"] = "/no_think\n" + content
                break
        think_extra = thinking_off_extra(model)

    # 3. RESOLVE TIMEOUT
    actual_timeout = timeout
    if actual_timeout is None:
        env_timeout = os.environ.get("BENNY_LLM_TIMEOUT")
        if env_timeout:
            actual_timeout = float(env_timeout)
        else:
            try:
                from .workspace import load_manifest

                manifest = load_manifest(workspace_id)
                actual_timeout = getattr(manifest, "llm_timeout", 300.0)
            except Exception:
                actual_timeout = 300.0

    # 4. LITERT ROUTING (Local On-Device)
    if actual_model.startswith("litert/"):
        try:
            model_id = actual_model.split("/")[-1]
            engine = LiteRTEngine()
            response = await engine.generate(model_id, messages, temperature, max_tokens)
            log_data["ok"] = True
            log_data["provider"] = "litert"
            log_data["duration_ms"] = int(
                (datetime.datetime.now() - start_ts).total_seconds() * 1000
            )
            log_llm_call(log_data)
            return response
        except Exception as e:
            log_data["error"] = str(e)
            log_llm_call(log_data)
            raise

    # 5. LOCAL EXECUTOR SHORT-CIRCUIT (PBR-001 Phase 5)
    # If the model is local, we bypass LiteLLM to ensure reliability
    if is_local_model(model) or is_local_model(actual_model):
        # Resolve to a specific provider/model string if it's a registry key
        config = get_model_config(model)
        provider = config.get("provider", "").lower()
        model_id = config.get("model", "")

        lookup_str = model
        if "/" not in model and provider:
            lookup_str = f"{provider}/{model_id}"

        executor = resolve_executor(lookup_str)
        print(f"DEBUG: is_local_model=True, lookup='{lookup_str}', executor={executor}")
        if executor:
            system_msg = None
            user_msg = ""
            for msg in messages:
                if msg.get("role") == "system":
                    system_msg = msg.get("content")
                elif msg.get("role") == "user":
                    user_msg = msg.get("content", "")

            try:
                content = await executor.generate(
                    prompt=user_msg,
                    system=system_msg,
                    temperature=temperature,
                    max_tokens=max_tokens,
                    run_id=run_id,
                    timeout=actual_timeout or 300.0,
                    extra_body=think_extra,
                )

                log_data["ok"] = True
                log_data["provider"] = f"local/{executor.provider_name}"
                log_data["duration_ms"] = int(
                    (datetime.datetime.now() - start_ts).total_seconds() * 1000
                )
                try:
                    # user_msg may be multimodal list content (vision) — flatten
                    # to its text parts before token counting (VIS-001).
                    log_data["tokens_in"] = executor.count_tokens(
                        _as_text(user_msg) + (system_msg or "")
                    )
                    log_data["tokens_out"] = executor.count_tokens(content)
                except Exception:
                    pass
                log_llm_call(log_data)
                return content
            except Exception as e:
                log_data["error"] = str(e)
                log_data["duration_ms"] = int(
                    (datetime.datetime.now() - start_ts).total_seconds() * 1000
                )
                log_llm_call(log_data)
                raise

    # 6. LITELLM DISPATCHER (Cloud)
    try:
        config = get_model_config(model)
        provider = config.get("provider", "openai").lower()

        # Multi-endpoint fan-out: if a worker pool is configured for this local
        # provider (BENNY_MODEL_ENDPOINTS / BENNY_<PROVIDER>_ENDPOINTS), round-robin
        # this call across the pool so concurrent fan-out lands on different
        # machines instead of serializing on one model server. No pool → unchanged.
        if config.get("base_url") and provider in LOCAL_PROVIDERS:
            from .endpoints import resolve_endpoint

            config["base_url"] = resolve_endpoint(provider, config["base_url"])

        # Strip ONLY the leading provider segment for the actual call. The remainder
        # is the id the endpoint keys on and may itself contain a slash — LM Studio
        # serves org/model ids like "google/gemma-4-12b", so split("/")[-1] would
        # over-strip to "gemma-4-12b" and 400 ("No models loaded").
        litellm_model = actual_model
        if "/" in litellm_model and (
            provider in ["lemonade", "ollama", "fastflowlm", "lmstudio"] or "base_url" in config
        ):
            prefix = f"{provider}/"
            if litellm_model.startswith(prefix):
                litellm_model = litellm_model[len(prefix) :]
            else:
                litellm_model = litellm_model.split("/", 1)[-1]

        # Normalize local providers for LiteLLM if they somehow leaked here
        local_mapping = ["lemonade", "fastflowlm", "lmstudio", "ollama"]
        if provider in local_mapping or "base_url" in config:
            if not litellm_model.startswith("openai/"):
                litellm_model = f"openai/{litellm_model}"

        # NOTE: we do NOT auto-inject "/no_think" by name heuristic — some
        # thinking models (Qwen3-8B-Hybrid) need it while others (qwen3.5-9b-FLM)
        # return EMPTY with it. It is now driven explicitly per-model by the
        # Agents thinking toggle (think_extra, applied in section 2b above).
        kwargs = {
            "model": litellm_model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "fallbacks": fallbacks or [],
        }
        if think_extra:
            kwargs["extra_body"] = think_extra

        if "base_url" in config and config["base_url"]:
            kwargs["api_base"] = config["base_url"]
            kwargs["base_url"] = config["base_url"]  # Double-bagging for OpenAI v1
            kwargs["custom_llm_provider"] = "openai"  # Force OpenAI-compatible mode

        # 6a. TOOL RESOLUTION
        if authorized_tools:
            from .skill_registry import registry

            tool_schemas = registry.get_tool_schemas(authorized_tools, workspace_id)
            if tool_schemas:
                kwargs["tools"] = tool_schemas

        # Inject API key — cloud providers read from env; local providers use sentinel.
        if provider == "nvidia_nim":
            # Key comes from env — never hardcoded. Warn clearly if missing.
            nvidia_key = os.environ.get(config.get("api_key_env", "NVIDIA_API_KEY"), "")
            if not nvidia_key:
                logger.warning(
                    "NVIDIA_API_KEY is not set. NVIDIA NIM calls will be rejected. "
                    "Set it with: [Environment]::SetEnvironmentVariable('NVIDIA_API_KEY','nvapi-...','User')"
                )
            kwargs["api_key"] = nvidia_key or "not-set"
            kwargs["custom_llm_provider"] = "openai"  # NIM is OpenAI-compatible
        elif "api_key" in config and config["api_key"]:
            kwargs["api_key"] = config["api_key"]
        elif provider in local_mapping or "api_base" in kwargs:
            kwargs["api_key"] = "not-needed"

        if actual_timeout:
            kwargs["timeout"] = actual_timeout

        # 6b. EXECUTION LOOP (Handles Tool Calls)
        max_steps = 5
        current_step = 0
        final_content = ""

        while current_step < max_steps:
            current_step += 1
            print(
                f"DEBUG: Calling model={model} (step {current_step}) via LiteLLM as {litellm_model} @ {kwargs.get('api_base')}"
            )

            response = await _complete_off_loop(**kwargs)

            if isinstance(response, str):
                final_content = response
                break

            # Extract message
            if hasattr(response, "choices") and len(response.choices) > 0:
                message = response.choices[0].message
            elif (
                isinstance(response, dict)
                and "choices" in response
                and len(response["choices"]) > 0
            ):
                message = response["choices"][0].get("message")
            else:
                final_content = str(response)
                break

            messages.append(message)

            # Handle Tool Calls
            tool_calls = getattr(message, "tool_calls", None) or (
                message.get("tool_calls") if isinstance(message, dict) else None
            )
            if tool_calls:
                from .skill_registry import registry

                for tc in tool_calls:
                    func_name = (
                        tc.function.name
                        if hasattr(tc, "function")
                        else tc.get("function", {}).get("name")
                    )
                    call_id = tc.id if hasattr(tc, "id") else tc.get("id")
                    args_str = (
                        tc.function.arguments
                        if hasattr(tc, "function")
                        else tc.get("function", {}).get("arguments", "{}")
                    )

                    try:
                        args = json.loads(args_str)
                        print(f"DEBUG: Executing tool '{func_name}' with args: {args}")

                        # Execute skill
                        result = await registry.execute_skill(
                            func_name, workspace_id, agent_id=run_id, **args
                        )

                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": call_id,
                                "name": func_name,
                                "content": str(result),
                            }
                        )
                    except Exception as te:
                        print(f"DEBUG: Tool execution failed: {te}")
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": call_id,
                                "name": func_name,
                                "content": f"Error: {str(te)}",
                            }
                        )
                # Update kwargs with new messages for next iteration
                kwargs["messages"] = messages
            else:
                # No more tool calls, we are done
                final_content = (
                    message.content if hasattr(message, "content") else message.get("content", "")
                )
                if not final_content:
                    # LM Studio's reasoning parser can divert the entire reply
                    # into reasoning_content, leaving content empty (observed
                    # 2026-07-14: community naming got "0 chars" after a host
                    # restart). Fall back so callers get the text at all.
                    final_content = getattr(message, "reasoning_content", None) or (
                        message.get("reasoning_content", "") if isinstance(message, dict) else ""
                    )
                break

        # Final result from the loop
        response_obj = response
        content = final_content

        # Usage Tracking
        try:
            usage = (
                response_obj.get("usage", {})
                if hasattr(response_obj, "get")
                else getattr(response_obj, "usage", {})
            )
            usage_data = (
                usage
                if isinstance(usage, dict)
                else (usage.model_dump() if hasattr(usage, "model_dump") else dict(usage))
            )

            event_bus.emit(
                run_id,
                "resource_usage",
                {
                    "model": litellm_model,
                    "provider": provider,
                    "usage": usage_data,
                    "duration_ms": int((datetime.datetime.now() - start_ts).total_seconds() * 1000),
                    "timestamp": datetime.datetime.now().isoformat(),
                },
            )

            log_data["ok"] = True
            log_data["provider"] = provider
            log_data["tokens_in"] = usage_data.get("prompt_tokens", 0)
            log_data["tokens_out"] = usage_data.get("completion_tokens", 0)
            log_data["duration_ms"] = int(
                (datetime.datetime.now() - start_ts).total_seconds() * 1000
            )
            log_llm_call(log_data)
        except Exception:
            pass

        if not content:
            logger.warning(f"Model {model} returned an empty response (run_id={run_id})")

        return content

    except Exception as e:
        log_data["error"] = str(e)
        log_data["duration_ms"] = int((datetime.datetime.now() - start_ts).total_seconds() * 1000)
        log_llm_call(log_data)

        if fallbacks:
            for fallback in fallbacks:
                try:
                    return await call_model(
                        fallback, messages, temperature, max_tokens, timeout=timeout, run_id=run_id
                    )
                except:
                    continue
        raise e
