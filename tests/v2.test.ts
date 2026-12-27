import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { isTransientNetworkError } from "../src/server/jobs/runner.js";
import { redactSecrets, sanitizeObject } from "../src/server/logger.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import { publishToInstagram } from "../src/server/providers/instagram.js";
import { ProviderError, type PostJobContext } from "../src/server/providers/types.js";
import { buildAiPrompt } from "../src/server/providers/llm.js";
import { findNextFreeSlotUtc } from "../src/server/scheduler.js";

function baseCtx(overrides: Partial<PostJobContext> & { fetchFn: typeof fetch }): PostJobContext {
  return {
    postId: "p1",
    videoId: "v1",
    storageKey: "videos/a.mp4",
    coverKey: null,
    mimeType: "video/mp4",
    sizeBytes: 1000,
    accessToken: "tok",
    platformAccountId: "acc",
    metadata: {},
    uploadSessionUrl: null,
    uploadOffset: 0,
    containerId: null,
    remoteId: null,
    status: "queued",
    saveProgress: async () => undefined,
    getRangeStream: async (s, e) => Readable.from([Buffer.alloc(e - s + 1)]),
    getSignedVideoUrl: async () => "https://r2.example.com/a.mp4",
    getSignedCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    ...overrides
  };
}

test("Audit fix: Instagram PUBLISHED container with missing remoteId throws needsCheck (no duplicate publish)", async () => {
  let calledPublish = false;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("cont-pub")) {
      return new Response(JSON.stringify({ status_code: "PUBLISHED" }), { status: 200 });
    }
    if (init?.method === "POST" && url.includes("media_publish")) {
      calledPublish = true;
    }
    throw new Error(`Unexpected: ${url}`);
  };
  await assert.rejects(
    () => publishToInstagram(baseCtx({ containerId: "cont-pub", remoteId: null, fetchFn: mockFetch })),
    (err: unknown) => err instanceof ProviderError && err.needsCheck === true
  );
  assert.equal(calledPublish, false);
});

test("Audit fix: Facebook upload_complete keeps polling until publishing phase finishes", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/fb-vid")) {
      return new Response(
        JSON.stringify({ status: { video_status: "upload_complete", publishing_phase: { status: "in_progress" } } }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected: ${url}`);
  };
  const out = await publishToFacebook(
    baseCtx({
      remoteId: "fb-vid",
      uploadSessionUrl: "https://rupload.facebook.com/x",
      uploadOffset: 1000,
      containerId: "finished",
      fetchFn: mockFetch
    })
  );
  assert.equal(out.status, "processing");
});

test("Audit fix: isTransientNetworkError detects reset/timeout/fetch errors", () => {
  assert.equal(isTransientNetworkError(new Error("fetch failed")), true);
  assert.equal(isTransientNetworkError(new Error("read ECONNRESET")), true);
  assert.equal(isTransientNetworkError(new Error("Invalid video codec")), false);
});

test("Logger redacts OAuth tokens and sensitive object keys", () => {
  const raw = "Authorization: Bearer ya29.a0AfH6SMB_super_secret_token_12345 failed with access_token=abc123";
  const clean = redactSecrets(raw);
  assert.ok(!clean.includes("ya29."));
  assert.ok(!clean.includes("abc123"));
  assert.ok(clean.includes("[REDACTED]"));

  const obj = sanitizeObject({ postId: "123", accessToken: "secret", nested: { client_secret: "xyz" } });
  assert.equal(obj.postId, "123");
  assert.equal(obj.accessToken, "[REDACTED]");
  assert.equal((obj.nested as Record<string, unknown>).client_secret, "[REDACTED]");
});

test("Scheduler findNextFreeSlotUtc skips occupied slots and computes future UTC time", () => {
  const now = new Date("2026-12-27T08:00:00Z"); // 13:30 IST
  const slots = [
    { id: "s1", dayOfWeek: null, timeOfDay: "14:00", timezone: "Asia/Kolkata", enabled: true }, // 08:30 UTC
    { id: "s2", dayOfWeek: null, timeOfDay: "18:00", timezone: "Asia/Kolkata", enabled: true } // 12:30 UTC
  ];
  const first = findNextFreeSlotUtc(slots, [], now);
  assert.ok(first);
  assert.equal(first.toISOString(), "2026-12-27T08:30:00.000Z");

  // With 08:30 UTC occupied, pick 12:30 UTC
  const second = findNextFreeSlotUtc(slots, ["2026-12-27T08:30:00.000Z"], now);
  assert.ok(second);
  assert.equal(second.toISOString(), "2026-12-27T12:30:00.000Z");
});

test("LLM prompt builder enforces platform limits", () => {
  const p = buildAiPrompt({ task: "caption", platform: "instagram", topic: "Camera lighting" });
  assert.ok(p.system.includes("2200"));
  assert.ok(p.system.includes("5"));
  assert.ok(p.user.includes("Camera lighting"));
});
