import { Router } from "express";
import { query } from "../db.js";
import { isR2Configured } from "../storage.js";

export const healthRouter = Router();

healthRouter.get("/healthz", async (_req, res) => {
  try {
    await query("SELECT 1");
    res.json({
      ok: true,
      db: "ok",
      r2Configured: isR2Configured(),
      uptimeSec: Math.round(process.uptime())
    });
  } catch {
    res.status(503).json({ ok: false, db: "error" });
  }
});
