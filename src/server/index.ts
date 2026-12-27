import path from "node:path";
import fs from "node:fs";
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { config, validateRequiredConfig } from "./config.js";
import { closePool, runMigrations } from "./db.js";
import { startJobRunner, stopJobRunner } from "./jobs/runner.js";
import { runR2Cleanup } from "./jobs/cleanup.js";
import { healthRouter } from "./routes/health.js";
import { authRouter } from "./routes/auth.js";
import { accountsRouter } from "./routes/accounts.js";
import { oauthRouter } from "./routes/oauth.js";
import { uploadsRouter } from "./routes/uploads.js";
import { videosRouter } from "./routes/videos.js";
import { postsRouter } from "./routes/posts.js";
import { internalRouter } from "./routes/internal.js";

async function main() {
  const missing = validateRequiredConfig(config);
  if (missing.length > 0) {
    console.error(
      `[startup] Missing required environment variables: ${missing.join(", ")}. See .env.example.`
    );
    process.exit(1);
  }

  // Apply pending SQL migrations on boot
  const applied = await runMigrations();
  if (applied.length > 0) {
    console.log(`[db] Applied migrations: ${applied.join(", ")}`);
  }

  const app = express();
  app.set("trust proxy", 1);

  app.use(
    helmet({
      contentSecurityPolicy: false // Vite builds inline/external assets cleanly; allow R2 media previews
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: "2mb" }));

  // Public health check
  app.use(healthRouter);

  // Secret-protected internal cron endpoint
  app.use("/internal", internalRouter);

  // API routes
  app.use("/api/auth", authRouter);
  app.use("/api/oauth", oauthRouter);
  app.use("/api/accounts", accountsRouter);
  app.use("/api/uploads", uploadsRouter);
  app.use("/api/videos", videosRouter);
  app.use("/api/posts", postsRouter);

  // Unknown API routes return JSON 404
  app.use("/api/*", (_req, res) => {
    res.status(404).json({ error: "API route not found." });
  });

  // Serve built React frontend in the same service
  const publicDir = path.resolve(process.cwd(), "dist/public");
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

  // Global error handler
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error("[http] Unhandled error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Internal server error." });
    }
  );

  const server = app.listen(config.port, () => {
    console.log(`[server] Relay Studio listening on port ${config.port} (${config.appUrl})`);
  });

  // Start in-process single-concurrency job runner (resumes interrupted jobs immediately)
  startJobRunner(4000);

  // Run R2 cleanup once at boot and every 6 hours
  void runR2Cleanup().catch(() => undefined);
  const cleanupTimer = setInterval(() => {
    void runR2Cleanup().catch(() => undefined);
  }, 6 * 60 * 60 * 1000);

  const shutdown = async () => {
    console.log("[server] Shutting down gracefully...");
    stopJobRunner();
    clearInterval(cleanupTimer);
    server.close();
    await closePool();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("[startup] Fatal error:", err);
  process.exit(1);
});
