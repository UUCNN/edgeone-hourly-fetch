import { serveCachedContent } from "../lib/cache.js";

// /content 与根地址返回相同内容，并在缓存过期时触发刷新。
export async function onRequestGet(context) {
  return serveCachedContent(context.env);
}
