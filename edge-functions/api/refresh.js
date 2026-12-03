import { refreshUpstream } from "../../lib/cache.js";

async function handleRefresh(context) {
  const result = await refreshUpstream(context.env);
  const status = result.error ? 502 : 200;
  return new Response(JSON.stringify({
    ok: !result.error,
    ...result
  }, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

// 保留手动刷新接口，支持 GET 和 POST。
export async function onRequestPost(context) {
  return handleRefresh(context);
}

export async function onRequestGet(context) {
  return handleRefresh(context);
}
