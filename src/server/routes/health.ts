import { Router } from "express";
import { getPool } from "../db.js";
import { isB2Configured } from "../storage.js";

export const healthRouter = Router();

export type ReadinessState = "starting" | "ready" | "failed";

let readinessState: ReadinessState = "ready";
let startupError: string | null = null;

export function setReadinessState(state: ReadinessState, errorMessage?: string | null): void {
  readinessState = state;
  startupError = errorMessage ?? null;
}

export function getReadinessState(): ReadinessState {
  return readinessState;
}

const HEALTH_CACHE_TTL_MS = 5_000;
const HEALTH_ERROR_CACHE_TTL_MS = 2_000;
const HEALTH_QUERY_TIMEOUT_MS = 2_000;
let cachedAtMs = 0;
let cachedHealthy = false;
let inFlightCheck: Promise<boolean> | null = null;
let inFlightGen = 0;

async function checkDbHealthy(): Promise<boolean> {
  if (inFlightCheck) return inFlightCheck;
  const myGen = ++inFlightGen;
  const dbPromise = getPool().query({
    text: "SELECT 1",
    query_timeout: HEALTH_QUERY_TIMEOUT_MS
  } as unknown as string);

  const run = (async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        dbPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Health DB timeout")), HEALTH_QUERY_TIMEOUT_MS);
          timer.unref?.();
        })
      ]);
      if (inFlightGen === myGen) {
        cachedAtMs = Date.now();
        cachedHealthy = true;
      }
      return true;
    } catch {
      if (inFlightGen === myGen) {
        cachedAtMs = Date.now();
        cachedHealthy = false;
      }
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();

  inFlightCheck = run;
  const safetyTimer = setTimeout(() => {
    if (inFlightGen === myGen) inFlightCheck = null;
  }, HEALTH_QUERY_TIMEOUT_MS * 3);
  safetyTimer.unref?.();
  void dbPromise
    .finally(() => {
      clearTimeout(safetyTimer);
      if (inFlightGen === myGen) inFlightCheck = null;
    })
    .catch(() => undefined);

  return run;
}

healthRouter.get("/healthz", async (_req, res) => {
  if (readinessState === "starting") {
    res.setHeader("Retry-After", "5");
    res.status(503).json({
      ok: false,
      status: "starting",
      db: "migrating",
      uptimeSec: Math.round(process.uptime())
    });
    return;
  }
  if (readinessState === "failed") {
    res.status(503).json({
      ok: false,
      status: "failed",
      db: "error",
      error: "Startup failed. Check server logs.",
      uptimeSec: Math.round(process.uptime())
    });
    return;
  }

  const now = Date.now();
  const storageReady = isB2Configured();
  const ttl = cachedHealthy ? HEALTH_CACHE_TTL_MS : HEALTH_ERROR_CACHE_TTL_MS;
  if (cachedAtMs > 0 && now - cachedAtMs < ttl) {
    if (cachedHealthy) {
      res.json({
        ok: true,
        status: "ready",
        db: "ok",
        b2Configured: storageReady,
        r2Configured: storageReady,
        uptimeSec: Math.round(process.uptime())
      });
    } else {
      res.status(503).json({ ok: false, status: "degraded", db: "error" });
    }
    return;
  }

  const ok = await checkDbHealthy();
  if (ok) {
    res.json({
      ok: true,
      status: "ready",
      db: "ok",
      b2Configured: storageReady,
      r2Configured: storageReady,
      uptimeSec: Math.round(process.uptime())
    });
  } else {
    res.status(503).json({ ok: false, status: "degraded", db: "error" });
  }
});
