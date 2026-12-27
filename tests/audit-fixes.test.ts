import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {
  isB2EndpointRegionConsistent,
  normalizeB2Endpoint,
  parseCleanupDays,
  validateRequiredConfig,
  type AppConfig
} from "../src/server/config.js";
import { coverMimeTypeFromKey, safeJsonParse, wrapAsyncRouter } from "../src/server/http.js";
import { classifyHttpError, ProviderError } from "../src/server/providers/types.js";
import { classifyRefreshFailure, NeedsReconnectError } from "../src/server/tokens.js";
import { validateVideoForPlatforms } from "../src/shared/validation.js";

test("classifyHttpError treats Meta Graph code 190 (HTTP 400) as needsReconnect", () => {
  const err = classifyHttpError(
    400,
    JSON.stringify({
      error: { message: "Error validating access token: Session has expired.", code: 190, error_subcode: 463 }
    })
  );
  assert.equal(err.needsReconnect, true);
  assert.equal(err.retryable, false);
  assert.equal(err.code, "190/463");
});

test("classifyRefreshFailure keeps 429/5xx/network retryable and marks auth permanent", () => {
  assert.equal(
    classifyRefreshFailure(new ProviderError({ message: "rate limited", retryable: true, httpStatus: 429 })),
    "retryable"
  );
  assert.equal(
    classifyRefreshFailure(new ProviderError({ message: "server error", retryable: true, httpStatus: 503 })),
    "retryable"
  );
  assert.equal(
    classifyRefreshFailure(new Error("Request timed out after 60000ms")),
    "retryable"
  );
  assert.equal(
    classifyRefreshFailure(new ProviderError({ message: "invalid grant", needsReconnect: true, httpStatus: 400 })),
    "reconnect"
  );
  assert.equal(
    classifyRefreshFailure(new NeedsReconnectError("youtube", "Missing refresh token")),
    "reconnect"
  );
});

test("wrapAsyncRouter forwards rejected promises to Express error middleware", async () => {
  const app = express();
  const router = express.Router();
  router.get("/boom", async () => {
    throw new Error("async kaboom");
  });
  app.use(wrapAsyncRouter(router));
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err instanceof Error ? err.message : "err" });
    }
  );

  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/boom`);
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "async kaboom");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("safeJsonParse throws ProviderError with needsCheck on malformed 2xx publish body", () => {
  assert.throws(
    () => safeJsonParse("<html>502</html>", { code: "IG_PUBLISH_BAD_JSON", needsCheck: true }),
    (err: unknown) =>
      err instanceof ProviderError && err.code === "IG_PUBLISH_BAD_JSON" && err.needsCheck === true
  );
});

test("config hardening: https B2 endpoint, region consistency, NaN cleanup days, placeholders", () => {
  assert.equal(
    normalizeB2Endpoint("http://s3.us-west-004.backblazeb2.com/"),
    "https://s3.us-west-004.backblazeb2.com"
  );
  assert.equal(isB2EndpointRegionConsistent("https://s3.us-west-004.backblazeb2.com", "us-west-004"), true);
  assert.equal(isB2EndpointRegionConsistent("https://s3.us-west-004.backblazeb2.com", "eu-central-003"), false);
  assert.equal(parseCleanupDays("abc", 7), 7);
  assert.equal(parseCleanupDays("-5", 7), 7);
  assert.equal(parseCleanupDays("14", 7), 14);

  const prodPlaceholderCfg = {
    isProduction: true,
    databaseUrl: "postgres://user:password@host:5432/db",
    tokenEncKey: "replace-with-64-hex-chars",
    sessionSecret: "replace-with-64-hex-chars",
    adminEmail: "you@example.com",
    adminPasswordHash: "$argon2id$..."
  } as AppConfig;
  const missing = validateRequiredConfig(prodPlaceholderCfg);
  assert.ok(missing.includes("DATABASE_URL"));
  assert.ok(missing.includes("TOKEN_ENC_KEY"));
  assert.ok(missing.includes("SESSION_SECRET"));
  assert.ok(missing.includes("ADMIN_PASSWORD_HASH"));
});

test("validateVideoForPlatforms blocks all platforms when probeError is present", () => {
  const res = validateVideoForPlatforms(
    {
      durationSec: null,
      width: null,
      height: null,
      fps: null,
      videoCodec: null,
      audioCodec: null,
      sizeBytes: 1024,
      mimeType: "video/mp4"
    },
    "File does not appear to contain a valid video stream."
  );
  for (const p of ["youtube", "instagram", "facebook", "tiktok"] as const) {
    assert.equal(res[p].compatible, false);
    assert.ok(res[p].blockers.length > 0);
  }
});

test("coverMimeTypeFromKey maps png/webp/jpg accurately", () => {
  assert.equal(coverMimeTypeFromKey("covers/abc.png"), "image/png");
  assert.equal(coverMimeTypeFromKey("covers/abc.webp"), "image/webp");
  assert.equal(coverMimeTypeFromKey("covers/abc.jpg"), "image/jpeg");
});
