import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import { publishToInstagram } from "../src/server/providers/instagram.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import { computeTikTokChunks, publishToTikTok } from "../src/server/providers/tiktok.js";
import { ProviderError, type PostJobContext } from "../src/server/providers/types.js";

function makeCtx(overrides: Partial<PostJobContext> & { fetchFn: typeof fetch }): {
  ctx: PostJobContext;
  saved: Array<Record<string, unknown>>;
} {
  const saved: Array<Record<string, unknown>> = [];
  const ctx: PostJobContext = {
    postId: "post-1",
    videoId: "vid-1",
    storageKey: "videos/test.mp4",
    coverKey: null,
    mimeType: "video/mp4",
    sizeBytes: 1024,
    accessToken: "mock-token",
    platformAccountId: "acc-123",
    metadata: {},
    uploadSessionUrl: null,
    uploadOffset: 0,
    containerId: null,
    remoteId: null,
    status: "queued",
    saveProgress: async (patch) => {
      saved.push(patch as Record<string, unknown>);
      if (patch.uploadSessionUrl !== undefined) ctx.uploadSessionUrl = patch.uploadSessionUrl;
      if (patch.uploadOffset !== undefined) ctx.uploadOffset = patch.uploadOffset;
      if (patch.containerId !== undefined) ctx.containerId = patch.containerId;
      if (patch.remoteId !== undefined) ctx.remoteId = patch.remoteId;
      if (patch.status !== undefined) ctx.status = patch.status;
    },
    getRangeStream: async (start, end) => Readable.from([Buffer.alloc(end - start + 1, 0x41)]),
    getSignedVideoUrl: async () => "https://r2.example.com/signed-video.mp4",
    getSignedCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    ...overrides
  };
  return { ctx, saved };
}

test("YouTube resumable upload resumes from saved session offset and reads back privacy", async () => {
  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);

    // Probe existing session -> reports bytes 0-511 already received
    if (method === "PUT" && url.includes("session-uri") && (init?.headers as Record<string, string>)["Content-Range"] === "bytes */1024") {
      return new Response(null, { status: 308, headers: { Range: "bytes=0-511" } });
    }
    // Upload remaining bytes 512-1023
    if (method === "PUT" && url.includes("session-uri")) {
      assert.equal((init?.headers as Record<string, string>)["Content-Range"], "bytes 512-1023/1024");
      return new Response(JSON.stringify({ id: "yt-vid-999" }), { status: 200 });
    }
    // Read back status
    if (url.includes("youtube/v3/videos?part=status,processingDetails")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              status: { privacyStatus: "private", containsSyntheticMedia: true },
              processingDetails: { processingStatus: "processing" }
            }
          ]
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  const { ctx, saved } = makeCtx({
    uploadSessionUrl: "https://www.googleapis.com/upload/session-uri",
    uploadOffset: 0,
    metadata: {
      title: "Test Short",
      description: "Desc",
      tags: ["test"],
      categoryId: "22",
      defaultLanguage: "en",
      privacyStatus: "public",
      selfDeclaredMadeForKids: false,
      containsSyntheticMedia: true,
      hasPaidProductPlacement: true,
      license: "youtube",
      embeddable: true,
      notifySubscribers: true,
      publishAt: null
    },
    fetchFn: mockFetch
  });

  const outcome = await publishToYouTube(ctx);
  assert.equal(outcome.status, "processing");
  assert.equal(outcome.remoteId, "yt-vid-999");
  assert.equal(outcome.actualPrivacy, "private"); // Returned honestly
  assert.equal(outcome.aiLabelVerified, true);
  assert.ok(saved.some((s) => s.uploadOffset === 512));
  assert.equal(calls.length, 3);
});

test("Instagram 3-step container -> poll FINISHED -> publish with is_ai_generated", async () => {
  let mediaPayload: Record<string, unknown> = {};
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url.startsWith("https://r2.example.com")) {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-0/1024"
        }
      });
    }
    if (method === "POST" && url.endsWith("/acc-123/media")) {
      mediaPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "cont-42" }), { status: 200 });
    }
    if (method === "GET" && url.includes("/cont-42")) {
      return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
    }
    if (method === "POST" && url.endsWith("/acc-123/media_publish")) {
      return new Response(JSON.stringify({ id: "ig-media-77" }), { status: 200 });
    }
    if (method === "GET" && url.includes("/ig-media-77")) {
      return new Response(
        JSON.stringify({ permalink: "https://instagram.com/reel/abc", is_ai_generated: true }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  const { ctx } = makeCtx({
    metadata: {
      caption: "AI reel #demo",
      shareToFeed: true,
      thumbOffsetMs: 1500,
      coverUrl: null,
      collaborators: [],
      userTags: [],
      locationId: null,
      audioName: null,
      isAiGenerated: true,
      paidPromotionNote: false
    },
    fetchFn: mockFetch
  });

  const outcome = await publishToInstagram(ctx);
  assert.equal(mediaPayload.media_type, "REELS");
  assert.equal(mediaPayload.is_ai_generated, true);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.publishedUrl, "https://instagram.com/reel/abc");
  assert.equal(outcome.aiLabelVerified, true);
});

test("Instagram publish timeout marks needsCheck instead of blind retry", async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/cont-99")) {
      return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
    }
    if (init?.method === "POST" && url.endsWith("/media_publish")) {
      throw new Error("socket hang up");
    }
    throw new Error(`Unexpected call: ${url}`);
  };

  const { ctx } = makeCtx({ containerId: "cont-99", fetchFn: mockFetch });
  await assert.rejects(
    () => publishToInstagram(ctx),
    (err: unknown) => err instanceof ProviderError && err.needsCheck === true
  );
});

test("Facebook Page Reels 3-phase upload skips duplicate finish on retry", async () => {
  const calledPhases: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://r2.example.com")) {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-0/1024"
        }
      });
    }
    if (init?.method === "POST" && url.endsWith("/video_reels")) {
      const body = JSON.parse(String(init.body));
      calledPhases.push(body.upload_phase);
      if (body.upload_phase === "start") {
        return new Response(
          JSON.stringify({ video_id: "fb-vid-1", upload_url: "https://rupload.facebook.com/v1" }),
          { status: 200 }
        );
      }
      if (body.upload_phase === "finish") {
        assert.equal(body.is_ai_generated, true);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
    }
    if (url.startsWith("https://rupload.facebook.com")) {
      calledPhases.push("rupload");
      assert.ok((init?.headers as Record<string, string>).file_url.startsWith("https://r2.example.com"));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.includes("/fb-vid-1")) {
      calledPhases.push("poll");
      return new Response(
        JSON.stringify({
          permalink_url: "/page/videos/fb-vid-1",
          status: { video_status: "ready", publishing_phase: { status: "complete" } }
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected call: ${url}`);
  };

  const { ctx } = makeCtx({
    metadata: {
      title: "FB Reel",
      description: "Caption",
      videoState: "PUBLISHED",
      scheduledPublishTime: null,
      place: null,
      isAiGenerated: true,
      paidPromotionNote: false
    },
    fetchFn: mockFetch
  });

  const outcome = await publishToFacebook(ctx);
  assert.deepEqual(calledPhases, ["start", "rupload", "finish", "poll"]);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.publishedUrl, "https://www.facebook.com/page/videos/fb-vid-1");

  // Retry when already finished: should ONLY poll (no duplicate finish!)
  calledPhases.length = 0;
  const retryOutcome = await publishToFacebook(ctx);
  assert.deepEqual(calledPhases, ["poll"]);
  assert.equal(retryOutcome.status, "published");
});

test("TikTok chunk math and inbox draft flow", async () => {
  assert.deepEqual(computeTikTokChunks(20 * 1024 * 1024), {
    chunkSize: 20 * 1024 * 1024,
    totalChunkCount: 1
  });
  assert.equal(computeTikTokChunks(125 * 1024 * 1024).totalChunkCount, 12);

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/inbox/video/init/")) {
      return new Response(
        JSON.stringify({
          data: { publish_id: "tt-pub-1", upload_url: "https://upload.tiktok.example/part" },
          error: { code: "ok" }
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://upload.tiktok.example")) {
      assert.equal(init?.method, "PUT");
      return new Response(null, { status: 201 });
    }
    if (url.endsWith("/status/fetch/")) {
      return new Response(
        JSON.stringify({
          data: { status: "SEND_TO_USER_INBOX" },
          error: { code: "ok" }
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected call: ${url}`);
  };

  const { ctx } = makeCtx({
    metadata: { mode: "draft", caption: "Copy me later" },
    fetchFn: mockFetch
  });

  const outcome = await publishToTikTok(ctx);
  assert.equal(outcome.status, "draft_sent");
  assert.equal(outcome.remoteId, "tt-pub-1");
});
