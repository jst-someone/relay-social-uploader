import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { isValidAppUrl, validateRequiredConfig, type AppConfig } from "../src/server/config.js";
import { redactSecrets } from "../src/server/logger.js";
import { ProviderError, type PostJobContext } from "../src/server/providers/types.js";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import { detectImageMimeFromMagic, isValidCoverKeyForVideo } from "../src/server/routes/uploads.js";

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

test("isValidCoverKeyForVideo enforces strict UUID suffix and detectImageMimeFromMagic validates image bytes", () => {
  const vid = "11111111-2222-3333-4444-555555555555";
  const goodKey = `covers/${vid}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg`;
  assert.equal(isValidCoverKeyForVideo(vid, goodKey), true);
  assert.equal(isValidCoverKeyForVideo(vid, `covers/${vid}.jpg`), false);
  assert.equal(isValidCoverKeyForVideo(vid, `covers/${vid}-extra-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg`), false);

  assert.equal(detectImageMimeFromMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(detectImageMimeFromMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(detectImageMimeFromMagic(Buffer.from("RIFF1234WEBP")), "image/webp");
  assert.equal(detectImageMimeFromMagic(Buffer.from("<svg></svg>")), null);
});

test("publishToYouTube fails closed on null/failed/terminated/deleted and keeps scheduled public+processing scheduled", async () => {
  await assert.rejects(
    () =>
      publishToYouTube(
        makeYtCtx({
          fetchFn: async () =>
            new Response(JSON.stringify({ items: [{ status: { uploadStatus: "deleted" } }] }), { status: 200 })
        })
      ),
    (e: unknown) => e instanceof ProviderError && e.code === "YOUTUBE_UPLOAD_DELETED"
  );

  await assert.rejects(
    () =>
      publishToYouTube(
        makeYtCtx({
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                items: [{ status: { privacyStatus: "public" }, processingDetails: { processingStatus: "terminated" } }]
              }),
              { status: 200 }
            )
        })
      ),
    (e: unknown) => e instanceof ProviderError && e.code === "YOUTUBE_PROCESSING_TERMINATED" && e.needsCheck === true
  );

  await assert.rejects(
    () =>
      publishToYouTube(
        makeYtCtx({
          fetchFn: async () =>
            new Response(JSON.stringify({ items: [{ status: {}, processingDetails: {} }] }), { status: 200 })
        })
      ),
    (e: unknown) => e instanceof ProviderError && e.code === "YOUTUBE_READBACK_UNVERIFIED" && e.needsCheck === true
  );

  const scheduledStillProcessing = await publishToYouTube(
    makeYtCtx({
      metadata: {
        title: "Scheduled",
        description: "Desc",
        tags: [],
        categoryId: "22",
        defaultLanguage: "en",
        privacyStatus: "private",
        selfDeclaredMadeForKids: false,
        containsSyntheticMedia: false,
        hasPaidProductPlacement: false,
        license: "youtube",
        embeddable: true,
        notifySubscribers: true,
        publishAt: "2026-12-27T00:00:00.000Z"
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [{ status: { privacyStatus: "public" }, processingDetails: { processingStatus: "processing" } }]
          }),
          { status: 200 }
        )
    })
  );
  assert.equal(scheduledStillProcessing.status, "scheduled");
});

test("isValidAppUrl rejects query, hash, and userinfo; validateRequiredConfig rejects $argon2garbage and change-me", () => {
  assert.equal(isValidAppUrl("https://relay.mydomain.com?x=1", true), false);
  assert.equal(isValidAppUrl("https://relay.mydomain.com#frag", true), false);
  assert.equal(isValidAppUrl("https://user:pass@relay.mydomain.com", true), false);
  assert.equal(isValidAppUrl("https://relay.mydomain.com", true), true);

  const missing = validateRequiredConfig({
    isProduction: true,
    databaseUrl: "postgres://u:p@db.neon.tech/app",
    tokenEncKey: "x".repeat(48),
    sessionSecret: "short",
    adminEmail: "owner@domain.com",
    adminPasswordHash: "$argon2garbage",
    cronSecret: "change-me-soon",
    appUrl: "https://relay.mydomain.com"
  } as AppConfig);
  assert.ok(missing.includes("SESSION_SECRET"));
  assert.ok(missing.includes("ADMIN_PASSWORD_HASH"));
  assert.ok(missing.includes("CRON_SECRET"));
});

test("logger redacts password=, secret=, private_key, and session-id", () => {
  const out = redactSecrets("password=p1 secret=s2 private_key=k3 session-id=sid4");
  assert.ok(!out.includes("p1"), out);
  assert.ok(!out.includes("s2"), out);
  assert.ok(!out.includes("k3"), out);
  assert.ok(!out.includes("sid4"), out);
});
