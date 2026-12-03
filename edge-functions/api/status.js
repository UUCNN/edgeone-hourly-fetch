import { getCacheState } from "../../lib/cache.js";

export async function onRequestGet() {
  try {
    const { metadata, attempt } = await getCacheState();

    return new Response(JSON.stringify({
      ok: true,
      sourceUrl: metadata?.sourceUrl || attempt?.sourceUrl || "https://gx.cmcnn.com/",
      lastSuccessfulFetch: metadata?.fetchedAt || null,
      lastAttempt: attempt?.attemptedAt || null,
      lastAttemptSucceeded: typeof attempt?.succeeded === "boolean" ? attempt.succeeded : null,
      lastError: attempt?.error || null,
      contentBytes: metadata?.contentBytes ?? null,
      upstreamStatus: metadata?.upstreamStatus ?? null
    }, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    }, null, 2), {
      status: 500,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  }
}
