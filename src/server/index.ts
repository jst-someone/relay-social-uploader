import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { config, validateRequiredConfig } from "./config.js";
import { closePool, runMigrations } from "./db.js";
import { collectDailyAnalytics } from "./analytics.js";
import { runAutomationTick } from "./automation.js";
import { wrapAsyncRouter } from "./http.js";
import { startJobRunner, stopJobRunner, waitForRunnerIdle } from "./jobs/runner.js";
import { recoverStrandedDeletingVideos, runR2Cleanup } from "./jobs/cleanup.js";
import { refreshExpiringInstagramTokens } from "./tokens.js";
import { healthRouter } from "./routes/health.js";
import { authRouter } from "./routes/auth.js";
import { accountsRouter } from "./routes/accounts.js";
import { oauthRouter } from "./routes/oauth.js";
import { uploadsRouter } from "./routes/uploads.js";
import { videosRouter } from "./routes/videos.js";
import { postsRouter } from "./routes/posts.js";
import { internalRouter, waitForInternalTicksIdle } from "./routes/internal.js";
import { calendarRouter } from "./routes/calendar.js";
import { aiRouter } from "./routes/ai.js";
import { libraryRouter } from "./routes/library.js";
import { automationRouter } from "./routes/automation.js";
import { analyticsRouter } from "./routes/analytics.js";
import { notificationsRouter } from "./routes/notifications.js";
import { settingsRouter } from "./routes/settings.js";
import { legalRouter } from "./routes/legal.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolvePublicDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), "dist/public");
  if (fs.existsSync(cwdCandidate)) return cwdCandidate;
  // Built layout: dist/server/server/index.js -> ../../public
  return path.resolve(MODULE_DIR, "../../public");
}

async function main() {
  const missing = validateRequiredConfig(config);
  if (missing.length > 0) {
    console.error(
      `[startup] Missing or placeholder required environment variables: ${missing.join(", ")}. See .env.example.`
    );
    process.exit(1);
  }

  if (config.isProduction && (!config.appUrl.startsWith("https://") || config.appUrl.includes("localhost"))) {
    console.warn(`[startup] WARNING: APP_URL="${config.appUrl}" looks non-production; OAuth redirects may fail.`);
  }
  const contactEmail = process.env.PUBLIC_CONTACT_EMAIL?.trim() || "";
  if (config.isProduction && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
    console.warn(
      "[startup] WARNING: PUBLIC_CONTACT_EMAIL is unset or invalid. Set it so /privacy and /terms list a contact email for OAuth review."
    );
  }

  process.on("unhandledRejection", (reason) => {
    console.error("[process] Unhandled promise rejection:", reason instanceof Error ? reason.message : reason);
  });

  const applied = await runMigrations();
  if (applied.length > 0) {
    console.log(`[db] Applied migrations: ${applied.join(", ")}`);
  }
  await recoverStrandedDeletingVideos();

  const app = express();
  app.set("trust proxy", config.isProduction ? 1 : false);

  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: "4mb" }));

  // Public health check (wrapped for Express 4 async error safety)
  app.use(wrapAsyncRouter(healthRouter));

  // Public legal pages (/privacy and /terms) served as semantic HTML for OAuth reviewers & browsers
  app.use(legalRouter);

  // Secret-protected internal cron endpoint (call every 10 min on Render free)
  app.use("/internal", wrapAsyncRouter(internalRouter));

  // API routes (all wrapped so async rejections hit Express error middleware instead of crashing)
  app.use("/api/auth", wrapAsyncRouter(authRouter));
  app.use("/api/oauth", wrapAsyncRouter(oauthRouter));
  app.use("/api/accounts", wrapAsyncRouter(accountsRouter));
  app.use("/api/uploads", wrapAsyncRouter(uploadsRouter));
  app.use("/api/videos", wrapAsyncRouter(videosRouter));
  app.use("/api/posts", wrapAsyncRouter(postsRouter));
  app.use("/api/calendar", wrapAsyncRouter(calendarRouter));
  app.use("/api/ai", wrapAsyncRouter(aiRouter));
  app.use("/api/library", wrapAsyncRouter(libraryRouter));
  app.use("/api/automation", wrapAsyncRouter(automationRouter));
  app.use("/api/analytics", wrapAsyncRouter(analyticsRouter));
  app.use("/api/notifications", wrapAsyncRouter(notificationsRouter));
  app.use("/api/settings", wrapAsyncRouter(settingsRouter));

  app.use("/api/*", (_req, res) => {
    res.status(404).json({ error: "API route not found." });
  });

  const publicDir = resolvePublicDir();
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(publicDir, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.send("API running. Run `npm run build` to serve the frontend bundle.");
    });
  }

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error("[http] Unhandled error:", err instanceof Error ? err.message : err);
      if (res.headersSent) return;
      res.status(500).json({ error: "Internal server error." });
    }
  );

  const server = app.listen(config.port, () => {
    console.log(`[server] Relay Studio listening on port ${config.port} (${config.appUrl})`);
  });

  startJobRunner(4000);

  // Track active background tasks so shutdown drains them cleanly
  const activeBgTasks = new Set<Promise<unknown>>();
  const trackBg = (fn: () => Promise<unknown>) => {
    const p = fn()
      .catch(() => undefined)
      .finally(() => activeBgTasks.delete(p));
    activeBgTasks.add(p);
  };

  // Periodic background timers (optional cleanup, automation, IG token refresh, daily analytics)
  const cleanupTimer = setInterval(() => trackBg(runR2Cleanup), 6 * 60 * 60 * 1000);
  const deletingRecoveryTimer = setInterval(
    () => trackBg(recoverStrandedDeletingVideos),
    30 * 60 * 1000
  );
  const automationTimer = setInterval(() => trackBg(runAutomationTick), 10 * 60 * 1000);
  const tokenRefreshTimer = setInterval(() => trackBg(refreshExpiringInstagramTokens), 12 * 60 * 60 * 1000);
  const analyticsTimer = setInterval(() => trackBg(collectDailyAnalytics), 24 * 60 * 60 * 1000);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[server] Shutting down gracefully...");
    stopJobRunner();
    clearInterval(cleanupTimer);
    clearInterval(deletingRecoveryTimer);
    clearInterval(automationTimer);
    clearInterval(tokenRefreshTimer);
    clearInterval(analyticsTimer);
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000))
    ]);
    await waitForRunnerIdle(10_000);
    await waitForInternalTicksIdle(10_000);
    if (activeBgTasks.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(activeBgTasks)),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000))
      ]);
    }
    await Promise.race([
      closePool().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000))
    ]);
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error("[startup] Fatal error:", err);
  process.exit(1);
});
