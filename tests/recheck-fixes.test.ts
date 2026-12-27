import assert from "node:assert/strict";
import test from "node:test";
import { validateRequiredConfig, type AppConfig } from "../src/server/config.js";
import { fetchTextWithTimeout } from "../src/server/http.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import type { PostJobContext } from "../src/server/providers/types.js";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import { classifyRefreshFailure } from "../src/server/tokens.js";

test("classifyRefreshFailure keeps unknown runtime errors retryable", () => {
  assert.equal(classifyRefreshFailure(new Error("weird socket hiccup")), "retryable");
  assert.equal(classifyRefreshFailure("non-error throw"), "retryable");
});

test("validateRequiredConfig does not falsely reject strong secrets containing '...'", () => {
  const cfg = {
    isProduction: true,
    databaseUrl: "postgres://realuser:realpass@neon.tech:5432/prod?sslmode=require",
    tokenEncKey: "a".repeat(64),
    sessionSecret: "secret...with...dots...in...middle",
    adminEmail: "owner@domain.com",
    adminPasswordHash: "$argon2id$v=19$m=65536,t=3,p=4$realhashvalue"
  } as AppConfig;
  assert.deepEqual(validateRequiredConfig(cfg), []);
});

test("fetchTextWithTimeout aborts stalled body read", async () => {
  const mockFetch: typeof fetch = async (_url, init) => {
    return {
      ok: true,
      status: 200,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("body aborted")));
        })
    } as Response;
  };
  await assert.rejects(
    () => fetchTextWithTimeout("https://example.com", {}, 30, mockFetch),
    /aborted/i
  );
});

test("YouTube native-scheduled video transitions to published after publishAt without re-uploading cover", async () => {
  let thumbCalled = false;
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const mockFetch: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes("thumbnails/set")) {
      thumbCalled = true;
      return new Response("{}", { status: 200 });
    }
    if (u.includes("/youtube/v3/videos?")) {
      return new Response(
        JSON.stringify({
          items: [{ status: { privacyStatus: "public", uploadStatus: "processed" } }]
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const ctx: PostJobContext = {
    postId: "p1",
    videoId: "v1",
    storageKey: "videos/a.mp4",
    coverKey: "covers/a.jpg",
    mimeType: "video/mp4",
    sizeBytes: 1024,
    accessToken: "tok",
    platformAccountId: "yt1",
    metadata: {
      title: "Test",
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
      publishAt: pastIso
    },
    uploadSessionUrl: null,
    uploadOffset: 1024,
    containerId: null,
    remoteId: "vid123",
    status: "scheduled",
    saveProgress: async () => undefined,
    getRangeStream: async () => {
      throw new Error("should not stream");
    },
    getSignedVideoUrl: async () => "https://example.com/v.mp4",
    getSignedCoverUrl: async () => "https://example.com/c.jpg",
    getCoverBuffer: async () => Buffer.from("img"),
    fetchFn: mockFetch
  };

  const outcome = await publishToYouTube(ctx);
  assert.equal(outcome.status, "published");
  assert.equal(thumbCalled, false);
});

test("Facebook native-scheduled Reel transitions to published after scheduledPublishTime without re-uploading cover", async () => {
  let thumbCalled = false;
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const mockFetch: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes("/thumbnails")) {
      thumbCalled = true;
      return new Response("{}", { status: 200 });
    }
    return new Response(
      JSON.stringify({
        permalink_url: "/reel/fb123",
        status: { video_status: "ready", publishing_phase: { status: "complete" } }
      }),
      { status: 200 }
    );
  };

  const ctx: PostJobContext = {
    postId: "p2",
    videoId: "v2",
    storageKey: "videos/b.mp4",
    coverKey: "covers/b.jpg",
    mimeType: "video/mp4",
    sizeBytes: 1024,
    accessToken: "tok",
    platformAccountId: "fbpage1",
    metadata: {
      title: "Test FB",
      description: "Desc",
      videoState: "SCHEDULED",
      scheduledPublishTime: pastIso,
      place: null,
      isAiGenerated: false,
      paidPromotionNote: false
    },
    uploadSessionUrl: "https://rupload.facebook.com/x",
    uploadOffset: 1024,
    containerId: "finished",
    remoteId: "fb123",
    status: "scheduled",
    saveProgress: async () => undefined,
    getRangeStream: async () => {
      throw new Error("should not stream");
    },
    getSignedVideoUrl: async () => "https://example.com/v.mp4",
    getSignedCoverUrl: async () => "https://example.com/c.jpg",
    getCoverBuffer: async () => Buffer.from("img"),
    fetchFn: mockFetch
  };

  const outcome = await publishToFacebook(ctx);
  assert.equal(outcome.status, "published");
  assert.equal(thumbCalled, false);
});
