import { Router } from "express";
import { config } from "../config.js";
import { timingSafeEqualStr } from "../crypto.js";
import { runR2Cleanup } from "../jobs/cleanup.js";
import { runJobTick } from "../jobs/runner.js";

export const internalRouter = Router();

internalRouter.post("/tick", async (req, res) => {
  const provided = req.header("x-cron-secret") || "";
  if (!config.cronSecret || !timingSafeEqualStr(provided, config.cronSecret)) {
    res.status(401).json({ error: "Unauthorized cron tick." });
    return;
  }

  const processed = await runJobTick();
  const cleaned = await runR2Cleanup();
  res.json({ ok: true, processed, cleaned });
});
