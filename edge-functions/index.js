import { serveCachedContent } from "../lib/cache.js";

// 访问项目根地址时，检查缓存是否过期；过期后由本次访问触发刷新。
export async function onRequestGet(context) {
  return serveCachedContent(context.env);
}
