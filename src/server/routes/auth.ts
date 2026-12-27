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
import type { ConfigStatusDTO } from "../../shared/types.js";

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Try again in 15 minutes." }
});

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

  try {
    const ok = await verifyAdminCredentials(parsed.data.email, parsed.data.password);
    if (!ok) {
      res.status(401).json({ error: "Invalid email or password." });
      return;
    }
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

authRouter.get("/me", async (req, res) => {
  const session = await getSessionFromRequest(req);
  if (!session) {
    res.status(401).json({ authenticated: false });
    return;
  }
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
    r2CleanupDays: config.r2CleanupDays
  };
  res.json({ authenticated: true, ...dto });
});

authRouter.get("/config", requireAuth, (_req, res) => {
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
    r2CleanupDays: config.r2CleanupDays
  };
  res.json(dto);
});
