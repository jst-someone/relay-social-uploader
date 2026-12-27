import { Router } from "express";
import { collectDailyAnalytics } from "../analytics.js";
import { runAutomationTick } from "../automation.js";
import { config } from "../config.js";
import { timingSafeEqualStr } from "../crypto.js";
import { runR2Cleanup } from "../jobs/cleanup.js";
import { runJobTick } from "../jobs/runner.js";
import { refreshExpiringInstagramTokens } from "../tokens.js";

export const internalRouter = Router();

internalRouter.post("/tick", async (req, res) => {
  const provided = req.header("x-cron-secret") || "";
  if (!config.cronSecret || !timingSafeEqualStr(provided, config.cronSecret)) {
    res.status(401).json({ error: "Unauthorized cron tick." });
    return;
  }

  const tokensRefreshed = await refreshExpiringInstagramTokens().catch(() => 0);
  const automated = await runAutomationTick();
  const processed = await runJobTick();
  const cleaned = await runR2Cleanup();
  const collectAnalytics = req.query.analytics === "1";
  const analyticsSaved = collectAnalytics ? await collectDailyAnalytics() : 0;

  res.json({ ok: true, tokensRefreshed, automated, processed, cleaned, analyticsSaved });
});
