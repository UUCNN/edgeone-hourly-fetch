import { getStore } from "@edgeone/pages-blob";

// 默认上游地址；也可通过 EdgeOne Makers 环境变量 SOURCE_URL 覆盖。
const DEFAULT_SOURCE_URL = "https://gx.cmcnn.com/";
const STORE_NAME = "hourly-upstream-cache";
const CONTENT_KEY = "latest-content.txt";
const META_KEY = "latest-metadata.json";
const ATTEMPT_KEY = "last-attempt.json";

const MIN_SUCCESS_INTERVAL_MS = 60 * 60 * 1000;
const MIN_ATTEMPT_INTERVAL_MS = 2 *  60 * 1000;
const MAX_CONTENT_BYTES = 24 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20 * 1000;
const MAX_FETCH_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function store() {
  return getStore({ name: STORE_NAME, consistency: "strong" });
}

function sourceUrlFromEnv(env) {
  const candidate = typeof env?.SOURCE_URL === "string" ? env.SOURCE_URL.trim() : "";
  return candidate || DEFAULT_SOURCE_URL;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function readJson(storage, key) {
  try {
    return await storage.get(key, { type: "json", consistency: "strong" });
  } catch {
    return null;
  }
}

async function fetchUpstreamWithRetry(sourceUrl) {
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
    let controller = null;
    let timeoutId = null;

    try {
      controller = typeof AbortController !== "undefined"
        ? new AbortController()
        : null;

      if (controller) {
        timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      }

      const response = await fetch(sourceUrl, {
        method: "GET",
        redirect: "follow",
        ...(controller ? { signal: controller.signal } : {}),
        headers: {
          "User-Agent": "EdgeOne-Hourly-Fetch-Cache/1.1",
          "Accept": "*/*",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache"
        }
      });

      const content = await response.text();

      if (!response.ok) {
        const detail = content.trim().slice(0, 500);
        const suffix = detail ? `；响应内容：${detail}` : "";
        const error = new Error(`上游返回 HTTP ${response.status}${suffix}`);
        error.retryable = RETRYABLE_STATUS.has(response.status);
        throw error;
      }

      return {
        status: response.status,
        contentType: response.headers.get("content-type") || "text/plain; charset=utf-8",
        content
      };
    } catch (error) {
      if (controller?.signal.aborted) {
        lastError = new Error(`上游请求超过 ${FETCH_TIMEOUT_MS / 1000} 秒，已超时中止`);
        lastError.retryable = true;
      } else {
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      const retryable = lastError.retryable !== false;
      if (!retryable || attempt >= MAX_FETCH_ATTEMPTS) {
        break;
      }

      await sleep(attempt * 1500);
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }

  throw new Error(
    `${lastError?.message || "上游获取失败"}（已尝试 ${MAX_FETCH_ATTEMPTS} 次）`
  );
}

export async function getCacheState() {
  const storage = store();
  const [metadata, attempt] = await Promise.all([
    readJson(storage, META_KEY),
    readJson(storage, ATTEMPT_KEY)
  ]);
  return { storage, metadata, attempt };
}

export async function refreshUpstream(env = {}) {
  const storage = store();
  const sourceUrl = sourceUrlFromEnv(env);
  const now = Date.now();

  const [metadata, previousAttempt] = await Promise.all([
    readJson(storage, META_KEY),
    readJson(storage, ATTEMPT_KEY)
  ]);

  const lastSuccessMs = Date.parse(metadata?.fetchedAt || "");
  if (Number.isFinite(lastSuccessMs) && now - lastSuccessMs < MIN_SUCCESS_INTERVAL_MS) {
    return {
      updated: false,
      skipped: true,
      reason: "最近一次成功获取未满 60 分钟",
      metadata
    };
  }

  const lastAttemptMs = Date.parse(previousAttempt?.attemptedAt || "");
  if (Number.isFinite(lastAttemptMs) && now - lastAttemptMs < MIN_ATTEMPT_INTERVAL_MS) {
    return {
      updated: false,
      skipped: true,
      reason: "距离上一次请求不足 2 分钟，请稍后再试",
      metadata,
      attempt: previousAttempt
    };
  }

  const attemptedAt = new Date(now).toISOString();

  try {
    await storage.setJSON(ATTEMPT_KEY, { attemptedAt, sourceUrl, inProgress: true });

    const upstream = await fetchUpstreamWithRetry(sourceUrl);
    const contentBytes = new TextEncoder().encode(upstream.content).byteLength;

    if (contentBytes > MAX_CONTENT_BYTES) {
      throw new Error(`返回内容超过 24 MB 限制（当前 ${contentBytes} 字节）`);
    }

    // 只有 HTTP 成功且正文完整读取后才覆盖缓存；失败时保留旧缓存。
    await storage.set(CONTENT_KEY, upstream.content);

    const nextMetadata = {
      sourceUrl,
      fetchedAt: new Date().toISOString(),
      upstreamStatus: upstream.status,
      contentType: upstream.contentType,
      contentBytes
    };

    await storage.setJSON(META_KEY, nextMetadata);
    await storage.setJSON(ATTEMPT_KEY, {
      attemptedAt,
      succeeded: true,
      sourceUrl,
      retriesAllowed: MAX_FETCH_ATTEMPTS
    });

    return { updated: true, skipped: false, metadata: nextMetadata };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failedAttempt = {
      attemptedAt,
      succeeded: false,
      sourceUrl,
      error: message
    };

    try {
      await storage.setJSON(ATTEMPT_KEY, failedAttempt);
    } catch {
      // 不让写入失败记录的异常覆盖最初的抓取错误。
    }

    return { updated: false, skipped: false, error: message, metadata };
  }
}

export async function serveCachedContent(env = {}) {
  let { storage, metadata } = await getCacheState();
  let content = await storage.get(CONTENT_KEY, { consistency: "strong" });

  // 访问触发刷新：没有缓存，或缓存时间达到 60 分钟时，尝试抓取上游。
  const fetchedAtMs = Date.parse(metadata?.fetchedAt || "");
  const cacheAgeMs = Number.isFinite(fetchedAtMs)
    ? Date.now() - fetchedAtMs
    : Number.POSITIVE_INFINITY;
  const shouldRefresh =
    content === null ||
    !Number.isFinite(fetchedAtMs) ||
    cacheAgeMs >= MIN_SUCCESS_INTERVAL_MS;

  if (shouldRefresh) {
    const result = await refreshUpstream(env);

    // 成功刷新后重新读取，确保返回新内容和新时间。
    if (result.updated) {
      ({ storage, metadata } = await getCacheState());
      content = await storage.get(CONTENT_KEY, { consistency: "strong" });
    } else if (content === null) {
      // 首次访问没有旧缓存，且抓取失败或被限流时，不能返回空内容。
      if (result.error) {
        return new Response(`首次获取失败：${result.error}\n`, {
          status: 502,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          }
        });
      }

      // 可能有另一个请求刚刚完成首次写入，再读取一次缓存。
      ({ storage, metadata } = await getCacheState());
      content = await storage.get(CONTENT_KEY, { consistency: "strong" });
    }
    // 已有旧缓存时，即使刷新失败或因 2 分钟请求保护而跳过，
    // 也继续返回旧缓存，避免上游故障导致页面不可用。
  }

  if (content === null) {
    return new Response("缓存暂时为空，请稍后重试。\n", {
      status: 503,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  }

  return new Response(content, {
    status: 200,
    headers: {
      "Content-Type": metadata?.contentType || "text/plain; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "X-Source-Fetched-At": metadata?.fetchedAt || ""
    }
  });
}
