import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { encryptToken, decryptToken } from "../src/server/crypto.js";
import { fetchTextWithTimeout } from "../src/server/http.js";
import { redactSecrets } from "../src/server/logger.js";
import { findNextFreeSlotUtc, isValidTimeZone, zonedDateTimeToUtc } from "../src/server/scheduler.js";
import { classifyRefreshFailure } from "../src/server/tokens.js";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import type { PostJobContext } from "../src/server/providers/types.js";

function baseCtx(overrides: Partial<PostJobContext>): PostJobContext {
  return {
    postId: "post-1",
    videoId: "vid-1",
    storageKey: "videos/2026-12-27/test.mp4",
    coverKey: null,
    mimeType: "video/mp4",
    sizeBytes: 100,
    accessToken: "token",
    platformAccountId: "acct-1",
    metadata: {},
    uploadSessionUrl: null,
    uploadOffset: 100,
    containerId: null,
    remoteId: "remote-1",
    status: "scheduled",
    saveProgress: async () => undefined,
    getRangeStream: async () => Readable.from([Buffer.alloc(100)]),
    getSignedVideoUrl: async () => "https://example.com/video.mp4",
    getSignedCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    ...overrides
  };
}

test("fetchTextWithTimeout enforces byte size cap", async () => {
  const big = "x".repeat(200);
  const mockFetch: typeof fetch = async () =>
    new Response(big, { status: 200, headers: { "Content-Type": "text/plain" } });
  await assert.rejects(
    () => fetchTextWithTimeout("https://example.com/big", {}, 5_000, mockFetch, 100),
    /exceeded maximum allowed size/i
  );
});

test("crypto supports v2 AAD and TOKEN_ENC_KEYS_OLD rotation fallback", () => {
  const oldKey = "a".repeat(64);
  const newKey = "b".repeat(64);
  const prevOldEnv = process.env.TOKEN_ENC_KEYS_OLD;
  try {
    const encryptedOld = encryptToken("secret-refresh", oldKey, "acct-123");
    assert.ok(encryptedOld.startsWith("v2:"));
    // Wrong AAD must fail
    assert.throws(() => decryptToken(encryptedOld, oldKey, "acct-other"));
    // Rotation fallback via TOKEN_ENC_KEYS_OLD decrypts cleanly
    process.env.TOKEN_ENC_KEYS_OLD = oldKey;
    assert.equal(decryptToken(encryptedOld, newKey, "acct-123"), "secret-refresh");
  } finally {
    if (prevOldEnv === undefined) delete process.env.TOKEN_ENC_KEYS_OLD;
    else process.env.TOKEN_ENC_KEYS_OLD = prevOldEnv;
  }
});

test("logger redacts JWTs and S3 signatures without over-redacting monkey=foo", () => {
  const input =
    "monkey=banana jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdef123456 X-Amz-Signature=deadbeef99 api_key=mysecret123";
  const out = redactSecrets(input);
  assert.ok(out.includes("monkey=banana"), `Expected monkey=banana preserved, got: ${out}`);
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"), `Expected JWT redacted, got: ${out}`);
  assert.ok(!out.includes("deadbeef99"), `Expected X-Amz-Signature redacted, got: ${out}`);
  assert.ok(!out.includes("mysecret123"), `Expected api_key redacted, got: ${out}`);
});

test("classifyRefreshFailure treats decrypt/config errors as reconnect", () => {
  assert.equal(classifyRefreshFailure(new Error("Invalid encrypted token format")), "reconnect");
  assert.equal(classifyRefreshFailure(new Error("Unsupported state or unable to authenticate data")), "reconnect");
  assert.equal(classifyRefreshFailure(new Error("Missing Google refresh token")), "reconnect");
  assert.equal(classifyRefreshFailure(new Error("fetch failed")), "retryable");
});

test("YouTube scheduled post stays scheduled when privacyStatus is still private (no false published)", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        items: [
          {
            status: { privacyStatus: "private", uploadStatus: "processed" },
            processingDetails: { processingStatus: "succeeded" }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  const outcome = await publishToYouTube(
    baseCtx({
      remoteId: "yt-123",
      metadata: {
        title: "Scheduled Video",
        description: "",
        tags: [],
        categoryId: "22",
        defaultLanguage: "en",
        privacyStatus: "private",
        selfDeclaredMadeForKids: false,
        containsSyntheticMedia: false,
        hasPaidProductPlacement: false,
        license: "youtube",
        embeddable: true,
        notifySubscribers: false,
        publishAt: new Date(Date.now() - 60_000).toISOString()
      },
      fetchFn: mockFetch
    })
  );
  assert.equal(outcome.status, "scheduled");
});

test("Facebook scheduled Reel stays scheduled until publishing_phase is complete", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        status: {
          video_status: "ready",
          publishing_phase: { status: "not_started" }
        },
        permalink_url: "/reel/fb-999"
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  const outcome = await publishToFacebook(
    baseCtx({
      remoteId: "fb-999",
      containerId: "finished",
      metadata: {
        title: "Scheduled Reel",
        description: "",
        videoState: "SCHEDULED",
        scheduledPublishTime: new Date(Date.now() - 60_000).toISOString(),
        place: null,
        isAiGenerated: false,
        paidPromotionNote: false
      },
      fetchFn: mockFetch
    })
  );
  assert.equal(outcome.status, "scheduled");
});

test("scheduler skips invalid timezones and enforces requireAllPlatforms", () => {
  assert.equal(isValidTimeZone("Asia/Kolkata"), true);
  assert.equal(isValidTimeZone("Not/A_Zone"), false);
  assert.throws(() => zonedDateTimeToUtc(2026, 12, 28, 10, 0, "Not/A_Zone"));

  const slot = findNextFreeSlotUtc(
    [
      {
        id: "s1",
        dayOfWeek: null,
        timeOfDay: "12:00",
        timezone: "Not/A_Zone",
        platforms: ["youtube", "instagram"],
        enabled: true
      },
      {
        id: "s2",
        dayOfWeek: null,
        timeOfDay: "14:00",
        timezone: "UTC",
        platforms: ["youtube"],
        enabled: true
      }
    ],
    [],
    new Date("2026-12-27T10:00:00Z"),
    ["youtube", "instagram"],
    { requireAllPlatforms: true }
  );
  assert.equal(slot, null);
});
