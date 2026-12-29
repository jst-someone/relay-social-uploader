import type { RequestHandler, Router } from "express";
import { ProviderError } from "./providers/types.js";

export const DEFAULT_FETCH_TIMEOUT_MS = 60_000;
export const UPLOAD_FETCH_TIMEOUT_MS = 180_000;
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB safety cap for JSON/text bodies

function createTimeoutController(
  timeoutMs: number,
  parentSignal?: AbortSignal | null
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)),
    timeoutMs
  );
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
  };
}

export class BodySizeExceededError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Response body exceeded maximum allowed size (${maxBytes} bytes).`);
    this.name = "BodySizeExceededError";
    this.maxBytes = maxBytes;
  }
}

/**
 * Reads a Response body as UTF-8 text while enforcing a maximum byte cap so
 * oversized upstream payloads cannot exhaust server memory.
 */
async function readResponseTextCapped(res: Response, maxBytes: number): Promise<string> {
  // Bodyless statuses (notably YouTube's 308 Resume Incomplete) only carry headers;
  // avoid reading streams that upstream may abruptly close with undici "terminated".
  if (res.status === 204 || res.status === 304 || res.status === 308) {
    await res.body?.cancel?.().catch(() => undefined);
    return "";
  }
  const contentLen = Number(res.headers?.get?.("content-length") ?? "0");
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel?.().catch(() => undefined);
    throw new BodySizeExceededError(maxBytes);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new BodySizeExceededError(maxBytes);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new BodySizeExceededError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * Wraps fetch with an AbortController timeout covering the response headers.
 * Prefer fetchTextWithTimeout when reading text/JSON bodies so the timer stays
 * active until the entire body has been consumed and capped.
 */
export async function fetchWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const { controller, cleanup } = createTimeoutController(timeoutMs, init.signal);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    cleanup();
  }
}

/**
 * Performs fetch AND reads the full response text under a single AbortController
 * timeout and byte-size cap so a stalled or huge body can never starve the queue.
 */
export async function fetchTextWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch,
  maxBytes = DEFAULT_MAX_BODY_BYTES
): Promise<{ res: Response; text: string }> {
  const { controller, cleanup } = createTimeoutController(timeoutMs, init.signal);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await readResponseTextCapped(res, maxBytes);
    return { res, text };
  } finally {
    cleanup();
  }
}

/**
 * Safely parses JSON from a 2xx upstream response so malformed bodies become
 * structured ProviderErrors (optionally needsCheck on publish calls) instead of
 * uncaught SyntaxErrors.
 */
export function safeJsonParse<T>(
  text: string,
  options: { code: string; needsCheck?: boolean; retryable?: boolean }
): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError({
      code: options.code,
      message: `Upstream returned invalid JSON: ${text.slice(0, 200)}`,
      needsCheck: Boolean(options.needsCheck),
      retryable: Boolean(options.retryable)
    });
  }
}

/**
 * Wraps every route handler on an Express 4 Router so rejected promises are
 * forwarded to Express error middleware instead of triggering unhandledRejection
 * process crashes.
 */
export function wrapAsyncRouter(router: Router): Router {
  const stack = (
    router as unknown as {
      stack?: Array<{
        route?: { stack?: Array<{ handle?: RequestHandler }> };
        handle?: RequestHandler;
      }>;
    }
  ).stack;
  if (!Array.isArray(stack)) return router;

  const wrapFn = (fn: RequestHandler): RequestHandler => {
    if (fn.length === 4) return fn;
    return (req, res, next) => {
      try {
        const result = fn(req, res, next) as unknown;
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          (result as PromiseLike<unknown>).then(undefined, next);
        }
      } catch (err) {
        next(err);
      }
    };
  };

  for (const layer of stack) {
    if (layer.route?.stack) {
      for (const routeLayer of layer.route.stack) {
        if (typeof routeLayer.handle === "function") {
          routeLayer.handle = wrapFn(routeLayer.handle);
        }
      }
    } else if (typeof layer.handle === "function") {
      layer.handle = wrapFn(layer.handle);
    }
  }
  return router;
}

export function coverMimeTypeFromKey(key: string | null | undefined): string {
  if (!key) return "image/jpeg";
  const lower = key.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

/**
 * Verifies a presigned Backblaze B2 / S3 GetObject URL is reachable before
 * creating a Meta container or starting rupload.facebook.com ingestion.
 *
 * Uses GET with `Range: bytes=0-0` (NOT HEAD) because SigV4 presigned GET URLs
 * bind the signature to the HTTP GET method — sending HEAD to a presigned GET
 * URL returns `403 SignatureDoesNotMatch` on Backblaze B2 and AWS S3.
 * Fails fast with a storage-specific non-retryable ProviderError instead of a
 * generic Meta fetch error.
 */
async function cancelBodyWithTimeout(res: Response, timeoutMs = 3_000): Promise<void> {
  const body = res.body;
  if (!body || typeof body.cancel !== "function") return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      body.cancel().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function preflightMediaUrl(
  url: string,
  expectedSizeBytes: number,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = 15_000,
  maxAttempts = 3
): Promise<void> {
  const attempts = Math.max(1, Math.min(5, Math.floor(maxAttempts)));
  let res: Response | null = null;
  let lastError: ProviderError | null = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      res = await fetchWithTimeout(
        url,
        {
          method: "GET",
          headers: { Range: "bytes=0-0" },
          signal
        },
        timeoutMs,
        fetchFn
      );
    } catch (err) {
      if (signal?.aborted) {
        throw new ProviderError({
          code: "LOCK_LOST",
          message: "Job lock lost during storage media preflight check.",
          retryable: false
        });
      }
      const msg = err instanceof Error ? err.message : "network error";
      lastError = new ProviderError({
        code: "STORAGE_MEDIA_UNREACHABLE",
        message: `Storage media preflight check failed: ${msg}. Verify Backblaze B2 is reachable and the object exists.`,
        retryable: true
      });
      res = null;
      if (attempt < attempts) {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2000, 300 * attempt)));
        continue;
      }
      throw lastError;
    }

    // Cancel body with bounded timeout so a server ignoring Range never hangs or streams the whole video
    await cancelBodyWithTimeout(res, 3_000);

    if (res.status === 200 || res.status === 206) {
      break;
    }

    const isTransient = res.status === 429 || res.status >= 500;
    lastError = new ProviderError({
      code: "STORAGE_MEDIA_UNREACHABLE",
      message: `Storage media URL returned HTTP ${res.status} during preflight check. Confirm the video still exists in Backblaze B2.`,
      retryable: isTransient,
      httpStatus: res.status
    });
    if (!isTransient || attempt >= attempts) {
      throw lastError;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2000, 300 * attempt)));
    res = null;
  }

  if (!res) {
    throw (
      lastError ??
      new ProviderError({
        code: "STORAGE_MEDIA_UNREACHABLE",
        message: "Storage media preflight check failed.",
        retryable: true
      })
    );
  }

  const contentType = (res.headers?.get?.("content-type") ?? "").trim().toLowerCase();
  if (contentType) {
    const baseMime = contentType.split(";")[0].trim();
    const validType = baseMime.startsWith("video/") || baseMime === "application/octet-stream";
    if (!validType) {
      throw new ProviderError({
        code: "STORAGE_MEDIA_UNREACHABLE",
        message: `Storage media URL returned unexpected content-type "${baseMime}" (expected video/*).`,
        retryable: false
      });
    }
  }

  // For 206 Partial Content, total size is in Content-Range ("bytes 0-0/12345").
  // For 200 OK, total size is in Content-Length.
  if (expectedSizeBytes > 0) {
    let actualTotal: number | null = null;
    if (res.status === 206) {
      const contentRange = res.headers?.get?.("content-range") ?? "";
      const match = /\/(\d+)\s*$/.exec(contentRange);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed) && parsed > 0) actualTotal = parsed;
      }
    } else {
      const rawLen = res.headers?.get?.("content-length");
      if (rawLen) {
        const parsed = Number(rawLen);
        if (Number.isFinite(parsed) && parsed > 0) actualTotal = parsed;
      }
    }
    if (actualTotal !== null && actualTotal !== expectedSizeBytes) {
      throw new ProviderError({
        code: "STORAGE_MEDIA_UNREACHABLE",
        message: `Storage media size mismatch: Backblaze B2 reported ${actualTotal} bytes, expected ${expectedSizeBytes} bytes.`,
        retryable: false
      });
    }
  }
}
