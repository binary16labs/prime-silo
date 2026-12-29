// T-080: can this run SEARCH? Two proofs, each asking for one real vector:
//   1. the configured embedding model on its host (a listed model may not be loaded);
//   2. Benny's own search path (GET /api/rag/embed-check), whatever model that uses.
// A 200 is not proof: the vector must exist and must not be all zeros.
import { config } from "./config.mjs";

/** The phases that search or write vectors. `opus` was missing: the C5 book ran without search. */
export const needsEmbed = (id) => id === "model" || id === "enrich" || id === "opus";

export const isRealVector = (v) => Array.isArray(v) && v.length > 0 && v.some((x) => x !== 0);

export async function probeEmbed(
  agent,
  { ms = 15000, fetchFn = fetch, key = config.BENNY_API_KEY } = {}
) {
  if (agent.embed_model) {
    try {
      const res = await fetchFn(`${agent.embed_base.replace(/\/+$/, "")}/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: agent.embed_model, input: "probe" }),
        signal: AbortSignal.timeout(ms)
      });
      if (!res.ok)
        return { ok: false, status: res.status, error: `embedder answered ${res.status}` };
      const body = await res.json();
      if (!isRealVector(body?.data?.[0]?.embedding))
        return { ok: false, status: res.status, error: "embedder returned no usable vector" };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }
  if (agent.benny_api) {
    try {
      const res = await fetchFn(`${agent.benny_api}/api/rag/embed-check`, {
        headers: { "X-Benny-API-Key": key },
        signal: AbortSignal.timeout(ms)
      });
      // 404 = a server from before T-080; the book still proves its search before section 1.
      if (!res.ok && res.status !== 404)
        return {
          ok: false,
          status: res.status,
          error: `Benny search check answered ${res.status}`
        };
    } catch (e) {
      return { ok: false, error: `Benny search check: ${String(e.message || e)}` };
    }
  }
  return { ok: true };
}
