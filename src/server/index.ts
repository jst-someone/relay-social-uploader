import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { config, validateRequiredConfig } from "./config.js";
import { closePool, getDedicatedDatabaseUrl, isPoolerUrl, runMigrations } from "./db.js";
import { collectDailyAnalytics } from "./analytics.js";
import { runAutomationTick } from "./automation.js";
import { wrapAsyncRouter } from "./http.js";
import { startJobRunner, stopJobRunner, waitForRunnerIdle } from "./jobs/runner.js";
import { recoverStrandedDeletingVideos, runR2Cleanup } from "./jobs/cleanup.js";
import { refreshExpiringInstagramTokens } from "./tokens.js";
import { getReadinessState, healthRouter, setReadinessState } from "./routes/health.js";
import { authRouter } from "./routes/auth.js";
import { accountsRouter } from "./routes/accounts.js";
import { oauthRouter } from "./routes/oauth.js";
import { uploadsRouter } from "./routes/uploads.js";
import { videosRouter } from "./routes/videos.js";
import { postsRouter } from "./routes/posts.js";
import { internalRouter, setInProcessTimerCount, waitForInternalTicksIdle } from "./routes/internal.js";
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
  console.log("[startup] config ok");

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

  // Start in "starting" state so the port binds immediately for Render health checks
  // while migrations and startup recovery run asynchronously.
  setReadinessState("starting");

  const app = express();
  app.set("trust proxy", config.isProduction ? 1 : false);

  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: "4mb" }));

  // Public health check (reports 503 starting/failed until migrations finish)
  app.use(wrapAsyncRouter(healthRouter));

  // Public legal pages (/privacy and /terms) served as semantic HTML for OAuth reviewers & browsers
  app.use(legalRouter);

  // Gate API and internal cron routes until startup migrations/recovery complete
  const requireReady: express.RequestHandler = (req, res, next) => {
    const state = getReadinessState();
    if (state === "ready") {
      next();
      return;
    }
    if (state === "starting" && /^\/oauth\/[^/]+\/callback$/i.test(req.path)) {
      void (async () => {
        const deadline = Date.now() + 15_000;
        while (getReadinessState() === "starting" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (getReadinessState() === "ready") {
          next();
          return;
        }
        res.setHeader("Retry-After", "5");
        res.status(503).type("html").send(
          `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Starting Relay Studio…</title></head>` +
            `<body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;">` +
            `<h2>Relay Studio is finishing startup</h2>` +
            `<p>This page will retry completing your account connection in 5 seconds.</p>` +
            `<p><button onclick="location.reload()">Retry now</button></p>` +
            `</body></html>`
        );
      })();
      return;
    }
    if (state === "starting") {
      res.setHeader("Retry-After", "5");
    }
    res.status(503).json({
      error:
        state === "failed"
          ? "Server startup failed. Check server logs."
          : "Server is starting up. Please retry in a few seconds.",
      status: state
    });
  };

  // Secret-protected internal cron endpoint (call every 10 min on Render free)
  app.use("/internal", requireReady, wrapAsyncRouter(internalRouter));
  app.use("/internal/*", (_req, res) => {
    res.status(404).json({ error: "Internal route not found." });
  });

  // API routes (all wrapped so async rejections hit Express error middleware instead of crashing)
  app.use("/api", requireReady);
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
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const msg = err instanceof Error ? err.message : String(err);
      const errCode = (err as { code?: string; statusCode?: number })?.code;
      const statusCode = (err as { statusCode?: number })?.statusCode;
      console.error(`[http] Unhandled error on ${req.method} ${req.originalUrl}:`, msg);
      if (res.headersSent) return;
      if (errCode === "POOLER_LOCK_CONFIG" || statusCode === 503) {
        res.status(503).json({ error: msg });
        return;
      }
      res.status(500).json({ error: "Internal server error." });
    }
  );

  // Bind HTTP port BEFORE running migrations so Render detects an open port immediately
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const s = app.listen(config.port, () => {
      console.log(`[startup] listening on port ${config.port} (${config.appUrl})`);
      resolve(s);
    });
    s.once("error", reject);
  });

  // Track active background tasks and timers so shutdown drains them cleanly
  const activeBgTasks = new Set<Promise<unknown>>();
  const trackBg = (fn: () => Promise<unknown>) => {
    const p = fn()
      .catch(() => undefined)
      .finally(() => activeBgTasks.delete(p));
    activeBgTasks.add(p);
  };

  let timers: NodeJS.Timeout[] = [];
  let shuttingDown = false;

  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[server] Shutting down gracefully...");
    stopJobRunner();
    for (const t of timers) clearInterval(t);
    timers = [];
    // Stop accepting new HTTP requests first (3s max)
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000))
    ]);
    // Drain runner, internal ticks, and background jobs concurrently within 20s
    await Promise.race([
      Promise.allSettled([
        waitForRunnerIdle(20_000),
        waitForInternalTicksIdle(20_000),
        ...Array.from(activeBgTasks)
      ]),
      new Promise<void>((resolve) => setTimeout(resolve, 20_000))
    ]);
    // Close DB pool within 4s (worst-case total ~27s < 30s Render grace)
    await Promise.race([
      closePool().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 4_000))
    ]);
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  try {
    if (isPoolerUrl(getDedicatedDatabaseUrl())) {
      console.warn(
        "[startup] WARNING: DATABASE_URL uses a pooled (-pooler.) endpoint without DIRECT_DATABASE_URL. Session advisory locks (upload completion, abort, automation, OAuth selection) will return HTTP 503 until DIRECT_DATABASE_URL is set to the non-pooled Neon connection string."
      );
    }
    console.log("[startup] running migrations");
    const applied = await runMigrations();
    console.log(
      `[db] migrations done (${applied.length > 0 ? `applied: ${applied.join(", ")}` : "up to date"})`
    );

    if (shuttingDown) return;

    console.log("[startup] recovering stranded deleting videos");
    await recoverStrandedDeletingVideos();

    if (shuttingDown) return;

    setReadinessState("ready");
    console.log("[startup] ready");

    startJobRunner(4000);
    timers = [
      setInterval(() => trackBg(runR2Cleanup), 6 * 60 * 60 * 1000),
      setInterval(() => trackBg(recoverStrandedDeletingVideos), 30 * 60 * 1000),
      setInterval(() => trackBg(runAutomationTick), 10 * 60 * 1000),
      setInterval(() => trackBg(refreshExpiringInstagramTokens), 12 * 60 * 60 * 1000),
      setInterval(() => trackBg(collectDailyAnalytics), 24 * 60 * 60 * 1000)
    ];
    setInProcessTimerCount(timers.length);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setReadinessState("failed", msg);
    console.error(`[startup] Fatal startup error: ${msg}`);
    await shutdown(1);
  }
}

main().catch((err) => {
  console.error("[startup] Fatal error:", err);
  process.exit(1);
});
