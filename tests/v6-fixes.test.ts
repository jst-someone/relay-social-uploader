import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { validateRequiredConfig, type AppConfig } from "../src/server/config.js";
import { resolveDbSslConfig } from "../src/server/db.js";
import { resolveScheduledTimeMs } from "../src/server/jobs/runner.js";
import { redactSecrets, sanitizeObject } from "../src/server/logger.js";
import { exchangeFacebookCode, fetchFacebookPages } from "../src/server/providers/facebook.js";
import { fetchInstagramProfile } from "../src/server/providers/instagram.js";
import { exchangeTikTokCode } from "../src/server/providers/tiktok.js";
import { ProviderError, type PostJobContext } from "../src/server/providers/types.js";
import { exchangeGoogleCode, publishToYouTube } from "../src/server/providers/youtube.js";
import { classifyRefreshFailure } from "../src/server/tokens.js";

function makeYtCtx(overrides: Partial<PostJobContext>): PostJobContext {
  return {
    postId: "p-1",
    videoId: "v-1",
    storageKey: "videos/2026-12-27/test.mp4",
    coverKey: null,
    mimeType: "video/mp4",
    sizeBytes: 100,
    accessToken: "token",
    platformAccountId: "acct-1",
    metadata: {
      title: "Demo",
      description: "Desc",
      tags: [],
      categoryId: "22",
      defaultLanguage: "en",
      privacyStatus: "public",
      selfDeclaredMadeForKids: false,
      containsSyntheticMedia: false,
      hasPaidProductPlacement: false,
      license: "youtube",
      embeddable: true,
      notifySubscribers: true,
      publishAt: null
    },
    uploadSessionUrl: null,
    uploadOffset: 100,
    containerId: null,
    remoteId: "yt-123",
    status: "processing",
    saveProgress: async () => undefined,
    getRangeStream: async () => Readable.from([Buffer.alloc(100)]),
    getSignedVideoUrl: async () => "https://example.com/v.mp4",
    getSignedCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    ...overrides
  };
}

test("resolveScheduledTimeMs extracts metadata publishAt/scheduledPublishTime or NaN", () => {
  const iso = "2027-01-02T12:00:00.000Z";
  assert.equal(resolveScheduledTimeMs(new Date(iso), {}), Date.parse(iso));
  assert.equal(resolveScheduledTimeMs(null, { publishAt: iso }), Date.parse(iso));
  assert.equal(resolveScheduledTimeMs(null, { scheduledPublishTime: iso }), Date.parse(iso));
  assert.ok(Number.isNaN(resolveScheduledTimeMs(null, {})));
});

test("classifyRefreshFailure keeps bad JSON retryable and marks invalid shape as reconnect", () => {
  assert.equal(
    classifyRefreshFailure(new ProviderError({ code: "GOOGLE_REFRESH_BAD_JSON", message: "bad", retryable: true })),
    "retryable"
  );
  assert.equal(
    classifyRefreshFailure(new ProviderError({ code: "TIKTOK_REFRESH_INVALID_SHAPE", message: "bad", retryable: false })),
    "reconnect"
  );
  assert.equal(
    classifyRefreshFailure(new ProviderError({ code: "GOOGLE_REFRESH_INVALID_SHAPE", message: "bad", retryable: false })),
    "reconnect"
  );
});

test("resolveDbSslConfig preserves verify-ca semantics without collapsing to verify-full", () => {
  const verifyCa = resolveDbSslConfig("postgres://u:p@db.example.com/app?sslmode=verify-ca", {});
  assert.equal(verifyCa.ssl?.rejectUnauthorized, true);
  assert.equal(typeof verifyCa.ssl?.checkServerIdentity, "function");
  assert.equal(verifyCa.ssl?.checkServerIdentity?.(), undefined);

  const verifyFull = resolveDbSslConfig("postgres://u:p@db.example.com/app?sslmode=verify-full", {});
  assert.equal(verifyFull.ssl?.rejectUnauthorized, true);
  assert.equal(verifyFull.ssl?.checkServerIdentity, undefined);
});

test("logger redacts single-quoted JSON, password/secret colon forms, privateKey, and sessionId", () => {
  const out = redactSecrets("{'apiKey':'sk123'} password: mypass secret: mysec privateKey=pk9 sessionId=sid8");
  assert.ok(!out.includes("sk123"), out);
  assert.ok(!out.includes("mypass"), out);
  assert.ok(!out.includes("mysec"), out);
  assert.ok(!out.includes("pk9"), out);
  assert.ok(!out.includes("sid8"), out);

  const san = sanitizeObject({ privateKey: "abc", sessionId: "xyz", ok: true });
  assert.equal(san.privateKey, "[REDACTED]");
  assert.equal(san.sessionId, "[REDACTED]");
  assert.equal(san.ok, true);
});

test("provider profile and token exchange helpers validate shapes and numeric expires_in", async () => {
  await assert.rejects(
    () =>
      fetchInstagramProfile(
        "tok",
        "",
        async () => new Response(JSON.stringify({ username: "no_id" }), { status: 200 })
      ),
    /IG_PROFILE_INVALID_SHAPE|missing id/i
  );

  await assert.rejects(
    () =>
      exchangeGoogleCode(
        "code",
        async () => new Response(JSON.stringify({ token_type: "Bearer" }), { status: 200 })
      ),
    /missing access_token/i
  );

  const googleOk = await exchangeGoogleCode(
    "code",
    async () => new Response(JSON.stringify({ access_token: "g-tok", expires_in: "not-a-num" }), { status: 200 })
  );
  assert.equal(googleOk.expiresIn, 3600);

  await assert.rejects(
    () =>
      exchangeFacebookCode(
        "code",
        async () => new Response(JSON.stringify({}), { status: 200 })
      ),
    /missing access_token/i
  );

  const fbPages = await fetchFacebookPages(
    "tok",
    async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "bad-no-token", name: "Skip" },
            { id: "123", name: "Good Page", access_token: "p-tok" }
          ]
        }),
        { status: 200 }
      )
  );
  assert.equal(fbPages.length, 1);
  assert.equal(fbPages[0].id, "123");

  const ttOk = await exchangeTikTokCode(
    "code",
    null,
    async () =>
      new Response(
        JSON.stringify({
          access_token: "tt-a",
          refresh_token: "tt-r",
          open_id: "open-1",
          expires_in: "bad",
          refresh_expires_in: null
        }),
        { status: 200 }
      )
  );
  assert.equal(ttOk.expiresIn, 86_400);
  assert.equal(ttOk.refreshExpiresIn, 365 * 86_400);
});

test("publishToYouTube verifies immediate publishes instead of blindly marking published (#31)", async () => {
  await assert.rejects(
    () =>
      publishToYouTube(
        makeYtCtx({
          fetchFn: async () => new Response("server error", { status: 500 })
        })
      ),
    (err: unknown) =>
      err instanceof ProviderError && err.code === "YOUTUBE_READBACK_UNVERIFIED" && err.needsCheck === true
  );

  await assert.rejects(
    () =>
      publishToYouTube(
        makeYtCtx({
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                items: [
                  {
                    status: { privacyStatus: "private" },
                    processingDetails: { processingStatus: "succeeded" }
                  }
                ]
              }),
              { status: 200 }
            )
        })
      ),
    (err: unknown) =>
      err instanceof ProviderError && err.code === "YOUTUBE_PRIVACY_MISMATCH" && err.needsCheck === true
  );
});

test("validateRequiredConfig checks key/hash formats, placeholders, and HTTPS APP_URL in production", () => {
  const cfg = {
    isProduction: true,
    databaseUrl: "postgres://u:p@db.neon.tech/app?sslmode=require",
    tokenEncKey: "short",
    sessionSecret: "valid-secret-value-1234567890",
    adminEmail: "owner@domain.com",
    adminPasswordHash: "plaintext-not-argon",
    cronSecret: "changeme",
    appUrl: "http://relay.mydomain.com"
  } as AppConfig;
  const missing = validateRequiredConfig(cfg);
  assert.ok(missing.includes("TOKEN_ENC_KEY"));
  assert.ok(missing.includes("ADMIN_PASSWORD_HASH"));
  assert.ok(missing.includes("CRON_SECRET"));
  assert.ok(missing.includes("APP_URL"));
});
