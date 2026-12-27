import { Router } from "express";
import { query } from "../db.js";
import { isB2Configured } from "../storage.js";

export const healthRouter = Router();

const HEALTH_CACHE_TTL_MS = 5_000;
let cachedAtMs = 0;
let cachedOk = false;

healthRouter.get("/healthz", async (_req, res) => {
  const now = Date.now();
  const storageReady = isB2Configured();
  if (now - cachedAtMs < HEALTH_CACHE_TTL_MS && cachedAtMs > 0) {
    res.status(cachedOk ? 200 : 503).json({
      ok: cachedOk,
      db: cachedOk ? "ok" : "error",
      b2Configured: storageReady,
      r2Configured: storageReady,
      uptimeSec: Math.round(process.uptime())
    });
    return;
  }

  try {
    await query("SELECT 1");
    cachedAtMs = now;
    cachedOk = true;
    res.json({
      ok: true,
      db: "ok",
      b2Configured: storageReady,
      r2Configured: storageReady,
      uptimeSec: Math.round(process.uptime())
    });
  } catch {
    cachedAtMs = now;
    cachedOk = false;
    res.status(503).json({ ok: false, db: "error" });
  }
});
