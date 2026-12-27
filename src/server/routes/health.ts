import { Router } from "express";
import { query } from "../db.js";
import { isB2Configured } from "../storage.js";

export const healthRouter = Router();

healthRouter.get("/healthz", async (_req, res) => {
  try {
    await query("SELECT 1");
    const storageReady = isB2Configured();
    res.json({
      ok: true,
      db: "ok",
      b2Configured: storageReady,
      r2Configured: storageReady,
      uptimeSec: Math.round(process.uptime())
    });
  } catch {
    res.status(503).json({ ok: false, db: "error" });
  }
});
