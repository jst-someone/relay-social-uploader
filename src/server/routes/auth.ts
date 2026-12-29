import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  createSession,
  destroySession,
  getSessionFromRequest,
  requireAuth,
  verifyAdminCredentials
} from "../auth.js";
import { config, getRedirectUri, isProviderConfigured } from "../config.js";
import { query } from "../db.js";
import type { ConfigStatusDTO } from "../../shared/types.js";

export const authRouter = Router();

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

const loginLimiter = rateLimit({
  windowMs: LOGIN_WINDOW_MS,
  max: LOGIN_MAX_ATTEMPTS,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Try again in 15 minutes." }
});

// Bounded in-memory fallback so login rate limiting never fails open on DB errors (C24/#74)
const memAttempts = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();

function memIsLocked(ipKey: string): boolean {
  const entry = memAttempts.get(ipKey);
  if (!entry) return false;
  if (entry.lockedUntil > Date.now()) return true;
  if (Date.now() - entry.windowStart > LOGIN_WINDOW_MS) {
    memAttempts.delete(ipKey);
  }
  return false;
}

function memRecordFailure(ipKey: string): void {
  const now = Date.now();
  if (memAttempts.size > 1000) {
    for (const [k, v] of memAttempts) {
      if (now - v.windowStart > LOGIN_WINDOW_MS && v.lockedUntil <= now) memAttempts.delete(k);
    }
    if (memAttempts.size > 1000) {
      const oldest = memAttempts.keys().next().value;
      if (oldest) memAttempts.delete(oldest);
    }
  }
  const prev = memAttempts.get(ipKey);
  if (!prev || now - prev.windowStart > LOGIN_WINDOW_MS) {
    memAttempts.set(ipKey, { count: 1, windowStart: now, lockedUntil: 0 });
    return;
  }
  prev.count++;
  if (prev.count >= LOGIN_MAX_ATTEMPTS) {
    prev.lockedUntil = now + LOGIN_WINDOW_MS;
  }
}

async function isIpLockedOut(ipKey: string): Promise<boolean> {
  try {
    const res = await query<{ locked_until: Date | null }>(
      `SELECT locked_until FROM login_attempts WHERE ip_key = $1`,
      [ipKey]
    );
    const locked = res.rows[0]?.locked_until;
    return Boolean((locked && locked.getTime() > Date.now()) || memIsLocked(ipKey));
  } catch (err) {
    console.warn("[auth] DB rate-limit read failed; using in-memory fallback:", err instanceof Error ? err.message : err);
    return memIsLocked(ipKey);
  }
}

async function recordFailedAttempt(ipKey: string): Promise<void> {
  try {
    await query(
      `INSERT INTO login_attempts (ip_key, attempts, window_started_at, locked_until)
       VALUES ($1, 1, NOW(), NULL)
       ON CONFLICT (ip_key) DO UPDATE SET
         attempts = CASE
           WHEN login_attempts.window_started_at < NOW() - interval '15 minutes' THEN 1
           ELSE login_attempts.attempts + 1
         END,
         window_started_at = CASE
           WHEN login_attempts.window_started_at < NOW() - interval '15 minutes' THEN NOW()
           ELSE login_attempts.window_started_at
         END,
         locked_until = CASE
           WHEN (
             CASE WHEN login_attempts.window_started_at < NOW() - interval '15 minutes' THEN 1
                  ELSE login_attempts.attempts + 1 END
           ) >= $2 THEN NOW() + interval '15 minutes'
           ELSE NULL
         END`,
      [ipKey, LOGIN_MAX_ATTEMPTS]
    );
  } catch (err) {
    console.warn("[auth] DB rate-limit write failed; recording in-memory fallback:", err instanceof Error ? err.message : err);
    memRecordFailure(ipKey);
  }
}

async function clearLoginAttempts(ipKey: string): Promise<void> {
  memAttempts.delete(ipKey);
  await query(`DELETE FROM login_attempts WHERE ip_key = $1`, [ipKey]).catch(() => undefined);
}

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

authRouter.post("/login", loginLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter a valid email and password." });
    return;
  }

  const ipKey = (req.ip || req.socket.remoteAddress || "unknown").slice(0, 128);
  if (await isIpLockedOut(ipKey)) {
    res.status(429).json({ error: "Too many login attempts. Try again in 15 minutes." });
    return;
  }

  try {
    const ok = await verifyAdminCredentials(parsed.data.email, parsed.data.password);
    if (!ok) {
      await recordFailedAttempt(ipKey);
      res.status(401).json({ error: "Invalid email or password." });
      return;
    }
    await clearLoginAttempts(ipKey);
    const session = await createSession(res, config.adminEmail);
    res.json({ ok: true, email: session.email, expiresAt: session.expiresAt });
  } catch (err) {
    console.error("[auth] Login error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Authentication service error." });
  }
});

authRouter.post("/logout", async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
});

async function getSchedulerStatus(): Promise<{
  lastCronTickAt: string | null;
  lastCronAttemptAt: string | null;
  lastCronTickOk: boolean | null;
  lastCronErrors: string[];
}> {
  try {
    const res = await query<{
      value_json: {
        lastCronTickAt?: unknown;
        lastAttemptAt?: unknown;
        lastTickOk?: unknown;
        lastTickErrors?: unknown;
      } | null;
    }>(`SELECT value_json FROM app_settings WHERE key = 'scheduler_status'`);
    const v = res.rows[0]?.value_json;
    return {
      lastCronTickAt: typeof v?.lastCronTickAt === "string" && v.lastCronTickAt ? v.lastCronTickAt : null,
      lastCronAttemptAt: typeof v?.lastAttemptAt === "string" && v.lastAttemptAt ? v.lastAttemptAt : null,
      lastCronTickOk: typeof v?.lastTickOk === "boolean" ? v.lastTickOk : null,
      lastCronErrors: Array.isArray(v?.lastTickErrors)
        ? v.lastTickErrors.filter((x): x is string => typeof x === "string").slice(0, 5)
        : []
    };
  } catch {
    return { lastCronTickAt: null, lastCronAttemptAt: null, lastCronTickOk: null, lastCronErrors: [] };
  }
}

authRouter.get("/me", async (req, res) => {
  const session = await getSessionFromRequest(req);
  if (!session) {
    res.status(401).json({ authenticated: false });
    return;
  }
  const sched = await getSchedulerStatus();
  const dto: ConfigStatusDTO = {
    email: session.email,
    features: {
      tiktokDirectPost: config.tiktok.directPostEnabled,
      llmConfigured: Boolean(config.llm.apiKey),
      llmModel: config.llm.model,
      analyticsScopesEnabled: config.enableAnalyticsScopes
    },
    providersConfigured: {
      google: isProviderConfigured("google"),
      facebook: isProviderConfigured("facebook"),
      instagram: isProviderConfigured("instagram"),
      tiktok: isProviderConfigured("tiktok")
    },
    redirectUris: {
      google: getRedirectUri("google"),
      facebook: getRedirectUri("facebook"),
      instagram: getRedirectUri("instagram"),
      tiktok: getRedirectUri("tiktok")
    },
    r2CleanupDays: config.r2CleanupDays,
    ...sched
  };
  res.json({ authenticated: true, ...dto });
});

authRouter.get("/config", requireAuth, async (_req, res) => {
  const sched = await getSchedulerStatus();
  const dto: ConfigStatusDTO = {
    email: config.adminEmail,
    features: {
      tiktokDirectPost: config.tiktok.directPostEnabled,
      llmConfigured: Boolean(config.llm.apiKey),
      llmModel: config.llm.model,
      analyticsScopesEnabled: config.enableAnalyticsScopes
    },
    providersConfigured: {
      google: isProviderConfigured("google"),
      facebook: isProviderConfigured("facebook"),
      instagram: isProviderConfigured("instagram"),
      tiktok: isProviderConfigured("tiktok")
    },
    redirectUris: {
      google: getRedirectUri("google"),
      facebook: getRedirectUri("facebook"),
      instagram: getRedirectUri("instagram"),
      tiktok: getRedirectUri("tiktok")
    },
    r2CleanupDays: config.r2CleanupDays,
    ...sched
  };
  res.json(dto);
});
