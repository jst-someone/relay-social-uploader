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

const CRON_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CRON_RESPONSE_WAIT_MS = 20_000;
const CRON_DRAIN_TIME_BUDGET_MS = 40_000;
const CRON_MAX_JOBS_PER_TICK = 5;

async function readSchedulerStatus(): Promise<{ lastCronTickAt?: string | null; lastCleanupAt?: string | null }> {
  try {
    const r = await query<{ value_json: { lastCronTickAt?: string | null; lastCleanupAt?: string | null } | null }>(
      `SELECT value_json FROM app_settings WHERE key = 'scheduler_status'`
    );
    return r.rows[0]?.value_json ?? {};
  } catch {
    return {};
  }
}

async function patchSchedulerStatus(patch: Record<string, unknown>): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES ('scheduler_status', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value_json = COALESCE(app_settings.value_json, '{}'::jsonb) || $1::jsonb,
       updated_at = NOW()`,
    [JSON.stringify(patch)]
  ).catch((err) => {
    console.warn("[internal] Failed to update scheduler_status:", err instanceof Error ? err.message : err);
  });
}

async function recordCronTickTimestamp(): Promise<string> {
  const nowIso = new Date().toISOString();
  await patchSchedulerStatus({ lastCronTickAt: nowIso });
  return nowIso;
}

const CRON_STALE_TICK_MS = 5 * 60_000;
let inProcessTimerCount = 0;
let tickInFlight = false;
let tickStartedAtMs = 0;
let activeTickRunId = 0;
let nextTickRunId = 1;

export function tryAcquireCronTick(nowMs = Date.now()): { acquired: boolean; runId?: number; recoveredStale?: boolean; runningForMs?: number } {
  if (tickInFlight) {
    const runningForMs = tickStartedAtMs > 0 ? Math.max(0, nowMs - tickStartedAtMs) : 0;
    if (runningForMs < CRON_STALE_TICK_MS) {
      return { acquired: false, runningForMs };
    }
    const runId = nextTickRunId++;
    activeTickRunId = runId;
    tickStartedAtMs = nowMs;
    return { acquired: true, runId, recoveredStale: true, runningForMs };
  }
  const runId = nextTickRunId++;
  tickInFlight = true;
  activeTickRunId = runId;
  tickStartedAtMs = nowMs;
  return { acquired: true, runId };
}

export function releaseCronTick(runId: number): boolean {
  if (activeTickRunId !== runId) return false;
  tickInFlight = false;
  tickStartedAtMs = 0;
  return true;
}

export function setInProcessTimerCount(count: number): void {
  inProcessTimerCount = count;
}

internalRouter.post("/tick", async (req, res) => {
  const provided = req.header("x-cron-secret") || "";
  if (!config.cronSecret || !timingSafeEqualStr(provided, config.cronSecret)) {
    res.status(401).json({ error: "Unauthorized cron tick." });
    return;
  }

  // Acquire synchronously BEFORE any await so concurrent ticks cannot race admission.
  const admission = tryAcquireCronTick();
  const attemptIso = new Date().toISOString();
  if (!admission.acquired) {
    const priorStatus = await readSchedulerStatus();
    await patchSchedulerStatus({ lastAttemptAt: attemptIso, inProcessTimerCount });
    res.json({
      ok: true,
      inProgress: true,
      skippedOverlap: true,
      runningForMs: admission.runningForMs ?? 0,
      lastAttemptAt: attemptIso,
      lastCronTickAt: priorStatus.lastCronTickAt ?? null,
      inProcessTimerCount
    });
    return;
  }
  const runId = admission.runId!;
  if (admission.recoveredStale) {
    console.warn(`[internal] Previous cron tick appeared hung (${Math.round((admission.runningForMs ?? 0) / 1000)}s); allowing recovery tick.`);
  }

  const priorStatus = await readSchedulerStatus();
  await patchSchedulerStatus({ lastAttemptAt: attemptIso, inProcessTimerCount });
  const forceCleanup = req.query.cleanup === "1";
  const collectAnalytics = req.query.analytics === "1";

  const runPromise = (async () => {
    const tickStartMs = Date.now();
    const errors: string[] = [];
    const tokensRefreshed = await refreshExpiringInstagramTokens().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`token_refresh: ${msg.slice(0, 200)}`);
      console.warn("[internal] Token refresh error:", msg);
      return 0;
    });
    const automated = await runAutomationTick().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`automation: ${msg.slice(0, 200)}`);
      console.warn("[internal] Automation tick error:", msg);
      return 0;
    });

    // Drain multiple due jobs sequentially (single-concurrency RAM safety) so multi-account
    // schedules on Render free tier don't wait 10 min per account.
    let processed = 0;
    while (processed < CRON_MAX_JOBS_PER_TICK && Date.now() - tickStartMs < CRON_DRAIN_TIME_BUDGET_MS) {
      const didWork = await runJobTick().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`runner: ${msg.slice(0, 200)}`);
        console.warn("[internal] Job tick error:", msg);
        return false;
      });
      if (!didWork) break;
      processed++;
    }

    let cleaned = 0;
    const status = await readSchedulerStatus();
    const lastCleanupMs = status.lastCleanupAt ? Date.parse(status.lastCleanupAt) : 0;
    const cleanupDue =
      forceCleanup || !Number.isFinite(lastCleanupMs) || Date.now() - lastCleanupMs >= CRON_CLEANUP_INTERVAL_MS;
    if (cleanupDue) {
      try {
        cleaned = await runR2Cleanup();
        // Stamp lastCleanupAt ONLY after cleanup succeeds so transient failures retry on next tick
        await patchSchedulerStatus({ lastCleanupAt: new Date().toISOString() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`cleanup: ${msg.slice(0, 200)}`);
        console.warn("[internal] Cleanup error:", msg);
      }
    }

    const analyticsSaved = collectAnalytics
      ? await collectDailyAnalytics().catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`analytics: ${msg.slice(0, 200)}`);
          console.warn("[internal] Analytics error:", msg);
          return 0;
        })
      : 0;

    const hadError = errors.length > 0;
    const completedAt = !hadError ? new Date().toISOString() : null;
    if (completedAt) {
      await patchSchedulerStatus({
        lastCronTickAt: completedAt,
        lastTickOk: true,
        lastTickErrors: [],
        inProcessTimerCount
      });
    } else {
      await patchSchedulerStatus({
        lastTickOk: false,
        lastTickErrors: errors.slice(0, 5).map((e) => e.slice(0, 200)),
        inProcessTimerCount
      });
    }

    return {
      ok: !hadError,
      ...(hadError ? { errors } : {}),
      lastAttemptAt: attemptIso,
      lastCronTickAt: completedAt ?? status.lastCronTickAt ?? priorStatus.lastCronTickAt ?? null,
      inProcessTimerCount,
      tokensRefreshed,
      automated,
      processed,
      cleaned,
      cleanupDue,
      analyticsSaved
    };
  })();

  activeInternalTicks.add(runPromise);
  void runPromise.finally(() => {
    releaseCronTick(runId);
    activeInternalTicks.delete(runPromise);
  });

  // Respond quickly if a large upload runs past 20s so external cron services never time out and pause the job
  let timeoutHandle: NodeJS.Timeout | undefined;
  const raceResult = await Promise.race([
    runPromise,
    new Promise<{ ok: true; inProgress: true; lastAttemptAt: string; lastCronTickAt: string | null }>((resolve) => {
      timeoutHandle = setTimeout(
        () =>
          resolve({
            ok: true,
            inProgress: true,
            lastAttemptAt: attemptIso,
            lastCronTickAt: priorStatus.lastCronTickAt ?? null
          }),
        CRON_RESPONSE_WAIT_MS
      );
      timeoutHandle.unref?.();
    })
  ]);
  if (timeoutHandle) clearTimeout(timeoutHandle);
  res.json(raceResult);
});
