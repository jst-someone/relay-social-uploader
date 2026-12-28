import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import {
  formatAccountCompactLabel,
  formatAccountDisplay,
  formatAccountHandle,
  formatAccountShortChip
} from "../src/shared/validation.js";
import { preflightMediaUrl } from "../src/server/http.js";
import { ProviderError } from "../src/server/providers/types.js";
import { buildGoogleAuthUrl, publishToYouTube } from "../src/server/providers/youtube.js";
import type { YouTubeMetadata } from "../src/shared/types.js";

test("formatAccountHandle and formatAccountDisplay distinguish multiple same-platform accounts and avoid @ on Facebook categories", () => {
  // YouTube / Instagram / TikTok normalize leading "@"
  assert.equal(formatAccountHandle("studio_one", "youtube"), "@studio_one");
  assert.equal(formatAccountHandle("@studio_one", "instagram"), "@studio_one");
  assert.equal(formatAccountHandle("creator_tt", "tiktok"), "@creator_tt");
  assert.equal(formatAccountHandle("   ", "instagram"), null);

  // Distinct name appears as secondary
  assert.deepEqual(
    formatAccountDisplay({ platform: "youtube", name: "Studio One Official", username: "studio_one" }),
    { primary: "@studio_one", secondary: "Studio One Official", handle: "@studio_one" }
  );
  assert.equal(
    formatAccountCompactLabel({ platform: "youtube", name: "Studio One Official", username: "studio_one" }),
    "@studio_one (Studio One Official)"
  );
  assert.equal(
    formatAccountShortChip({ platform: "youtube", name: "Studio One Official", username: "studio_one" }),
    "@studio_one"
  );

  // Identical handle & name are deduplicated
  assert.deepEqual(
    formatAccountDisplay({ platform: "instagram", name: "MyBrand", username: "@mybrand" }),
    { primary: "@mybrand", secondary: null, handle: "@mybrand" }
  );
  assert.equal(
    formatAccountCompactLabel({ platform: "instagram", name: "MyBrand", username: "@mybrand" }),
    "@mybrand"
  );

  // Facebook Page `username` stores category — never prefix with "@"
  assert.equal(formatAccountHandle("Digital creator", "facebook"), null);
  assert.deepEqual(
    formatAccountDisplay({ platform: "facebook", name: "Relay Brand Page", username: "Digital creator" }),
    { primary: "Relay Brand Page", secondary: "Digital creator", handle: null }
  );
  assert.equal(
    formatAccountCompactLabel({ platform: "facebook", name: "Relay Brand Page", username: "Digital creator" }),
    "Relay Brand Page (Digital creator)"
  );

  // Missing username falls back to name, then platform label
  assert.deepEqual(
    formatAccountDisplay({ platform: "tiktok", name: "Backup Account", username: null }),
    { primary: "Backup Account", secondary: null, handle: null }
  );
  assert.equal(formatAccountCompactLabel({ platform: "youtube", name: "", username: "" }), "YouTube");
});

test("buildGoogleAuthUrl includes select_account consent prompt so multiple YouTube channels can be linked", () => {
  const urlStr = buildGoogleAuthUrl("csrf-state-123");
  const url = new URL(urlStr);
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("prompt"), "select_account consent");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("state"), "csrf-state-123");
});

test("preflightMediaUrl classifies transient B2 errors as retryable and permanent mismatches as non-retryable", async () => {
  const expectPreflightError = async (
    fetchImpl: typeof fetch,
    expectedRetryable: boolean,
    label: string
  ) => {
    await assert.rejects(
      () => preflightMediaUrl("https://b2.example.com/v.mp4", 1024, fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError, `${label}: expected ProviderError`);
        assert.equal(err.retryable, expectedRetryable, `${label}: retryable mismatch`);
        return true;
      }
    );
  };

  // Transient: network error, 503, 429
  await expectPreflightError(
    (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
    true,
    "network error"
  );
  await expectPreflightError(
    (async () => new Response("slow down", { status: 503 })) as typeof fetch,
    true,
    "HTTP 503"
  );
  await expectPreflightError(
    (async () => new Response("rate limit", { status: 429 })) as typeof fetch,
    true,
    "HTTP 429"
  );

  // Permanent: 404, 403, wrong content type, size mismatch
  await expectPreflightError(
    (async () => new Response("not found", { status: 404 })) as typeof fetch,
    false,
    "HTTP 404"
  );
  await expectPreflightError(
    (async () => new Response("forbidden", { status: 403 })) as typeof fetch,
    false,
    "HTTP 403"
  );
  await expectPreflightError(
    (async () =>
      new Response("<html>", {
        status: 206,
        headers: { "content-type": "text/html", "content-range": "bytes 0-0/1024" }
      })) as typeof fetch,
    false,
    "wrong content-type"
  );
  await expectPreflightError(
    (async () =>
      new Response("x", {
        status: 206,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/2048" }
      })) as typeof fetch,
    false,
    "size mismatch"
  );
});

test("publishToYouTube resets uploadOffset to 0 when 308 resume probe omits Range header", async () => {
  const payload = Buffer.from("0123456789abcdef");
  const seenContentRanges: string[] = [];
  const savedProgress: Array<{ uploadOffset?: number }> = [];

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const range = headers.get("Content-Range") ?? "";
    seenContentRanges.push(range);

    // First request is the resume probe `bytes */16` -> respond 308 WITHOUT Range header
    if (range === `bytes */${payload.length}`) {
      return new Response("", { status: 308 });
    }
    // Second request should restart from byte 0
    if (range === `bytes 0-${payload.length - 1}/${payload.length}`) {
      return new Response(JSON.stringify({ id: "yt-resumed-0" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    // Read-back verification GET
    return new Response(
      JSON.stringify({
        items: [
          {
            id: "yt-resumed-0",
            status: { uploadStatus: "processed", privacyStatus: "public" },
            processingDetails: { processingStatus: "succeeded" }
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const meta: YouTubeMetadata = {
    title: "Resume Test",
    description: "Testing 308 without Range",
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
    publishAt: null,
    uploadMode: "short"
  };

  const outcome = await publishToYouTube({
    postId: "post-1",
    videoId: "vid-1",
    storageKey: "videos/test.mp4",
    coverKey: null,
    mimeType: "video/mp4",
    sizeBytes: payload.length,
    accessToken: "fake-token",
    platformAccountId: "UC123",
    metadata: meta as unknown as Record<string, unknown>,
    uploadSessionUrl: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc",
    uploadOffset: 8,
    containerId: null,
    remoteId: null,
    status: "uploading",
    saveProgress: async (patch) => {
      savedProgress.push({ uploadOffset: patch.uploadOffset });
    },
    getMediaUrl: async () => "https://b2.example.com/videos/test.mp4",
    getCoverUrl: async () => null,
    getRangeStream: async (start, end) => Readable.from(payload.subarray(start, end + 1)),
    getObjectBuffer: async () => null,
    fetchFn: mockFetch
  });

  assert.equal(outcome.status, "published");
  assert.equal(outcome.remoteId, "yt-resumed-0");
  assert.equal(seenContentRanges[0], `bytes */${payload.length}`);
  assert.equal(seenContentRanges[1], `bytes 0-${payload.length - 1}/${payload.length}`);
  assert.ok(savedProgress.some((p) => p.uploadOffset === 0));
});
