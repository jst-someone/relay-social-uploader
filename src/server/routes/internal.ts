import { Router } from "express";
import { collectDailyAnalytics } from "../analytics.js";
import { runAutomationTick } from "../automation.js";
import { config } from "../config.js";
import { timingSafeEqualStr } from "../crypto.js";
import { query } from "../db.js";
import { runR2Cleanup } from "../jobs/cleanup.js";
import { runJobTick } from "../jobs/runner.js";
import { refreshExpiringInstagramTokens } from "../tokens.js";

export const internalRouter = Router();

const activeInternalTicks = new Set<Promise<unknown>>();

export async function waitForInternalTicksIdle(timeoutMs = 10_000): Promise<void> {
  if (activeInternalTicks.size === 0) return;
  await Promise.race([
    Promise.allSettled(Array.from(activeInternalTicks)),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

async function recordCronTickTimestamp(): Promise<string> {
  const nowIso = new Date().toISOString();
  await query(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES ('scheduler_status', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value_json = COALESCE(app_settings.value_json, '{}'::jsonb) || $1::jsonb,
       updated_at = NOW()`,
    [JSON.stringify({ lastCronTickAt: nowIso })]
  ).catch((err) => {
    console.warn("[internal] Failed to record lastCronTickAt:", err instanceof Error ? err.message : err);
  });
  return nowIso;
}

internalRouter.post("/tick", async (req, res) => {
  const provided = req.header("x-cron-secret") || "";
  if (!config.cronSecret || !timingSafeEqualStr(provided, config.cronSecret)) {
    res.status(401).json({ error: "Unauthorized cron tick." });
    return;
  }

  const runPromise = (async () => {
    const lastCronTickAt = await recordCronTickTimestamp();
    const tokensRefreshed = await refreshExpiringInstagramTokens().catch(() => 0);
    const automated = await runAutomationTick();
    const processed = await runJobTick();
    const cleaned = await runR2Cleanup();
    const collectAnalytics = req.query.analytics === "1";
    const analyticsSaved = collectAnalytics ? await collectDailyAnalytics() : 0;
    return { ok: true, lastCronTickAt, tokensRefreshed, automated, processed, cleaned, analyticsSaved };
  })();

  activeInternalTicks.add(runPromise);
  try {
    const result = await runPromise;
    res.json(result);
  } finally {
    activeInternalTicks.delete(runPromise);
  }
});
