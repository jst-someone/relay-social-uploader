import type { RequestHandler, Router } from "express";
import { ProviderError } from "./providers/types.js";

export const DEFAULT_FETCH_TIMEOUT_MS = 60_000;
export const UPLOAD_FETCH_TIMEOUT_MS = 180_000;

/**
 * Wraps fetch with an AbortController timeout covering the response headers.
 * Prefer fetchTextWithTimeout when reading text/JSON bodies so the timer stays
 * active until the entire body has been consumed.
 */
export async function fetchWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const parentSignal = init.signal;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)),
    timeoutMs
  );
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Performs fetch AND reads the full response text under a single AbortController
 * timeout so a stalled body read can never hold a job lock or starve the queue.
 */
export async function fetchTextWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch
): Promise<{ res: Response; text: string }> {
  const controller = new AbortController();
  const parentSignal = init.signal;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)),
    timeoutMs
  );
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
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
