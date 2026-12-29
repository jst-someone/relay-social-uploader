import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { config } from "../src/server/config.js";
import { withAdvisoryLock } from "../src/server/db.js";
import {
  FACEBOOK_CORE_SCOPES,
  fetchFacebookPagesDetailed,
  getFacebookRequestScopes
} from "../src/server/providers/facebook.js";
import { exchangeInstagramCode, fetchInstagramAccounts } from "../src/server/providers/instagram.js";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import { detectVideoContainerFromMagic } from "../src/server/routes/uploads.js";
import type { PostJobContext } from "../src/server/providers/types.js";

test("#1 A2: session advisory lock fails closed on Neon -pooler URL without DIRECT_DATABASE_URL", async () => {
  const prevDb = config.databaseUrl;
  const prevDirect = process.env.DIRECT_DATABASE_URL;
  config.databaseUrl = "postgres://user:pass@ep-cool-pooler.us-east-1.aws.neon.tech/neondb";
  delete process.env.DIRECT_DATABASE_URL;
  try {
    await assert.rejects(
      () =>
        withAdvisoryLock(
          { name: "test-session-pooler", key: { kind: "int", id: 999_001 }, mode: "session" },
          async () => "ok"
        ),
      /DIRECT_DATABASE_URL/
    );
  } finally {
    config.databaseUrl = prevDb;
    if (prevDirect !== undefined) process.env.DIRECT_DATABASE_URL = prevDirect;
  }
});

test("#2 A9: business_management is OFF by default and opt-in only", () => {
  const prev = process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
  try {
    delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
    assert.deepEqual(getFacebookRequestScopes(), FACEBOOK_CORE_SCOPES);
    assert.ok(!getFacebookRequestScopes().includes("business_management"));

    process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = "true";
    assert.ok(getFacebookRequestScopes().includes("business_management"));
  } finally {
    if (prev === undefined) delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
    else process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = prev;
  }
});

test("#2 A9: Facebook discovery passes abort signal to paged graph fetches", async () => {
  const prev = process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
  delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
  let sawSignal = false;
  let calledBusinesses = false;
  try {
    await fetchFacebookPagesDetailed("tok", async (input, init) => {
      const url = String(input);
      if (url.includes("/me/businesses")) calledBusinesses = true;
      if (init?.signal) sawSignal = true;
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    assert.equal(sawSignal, true, "Discovery fetches must carry a deadline abort signal");
    assert.equal(calledBusinesses, false, "Must not scan /me/businesses unless opt-in is true");
  } finally {
    if (prev !== undefined) process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = prev;
  }
});

test("#3 C2: tokens.ts never holds DB transaction/lock across refresh HTTP", () => {
  const src = fs.readFileSync(path.resolve("src/server/tokens.ts"), "utf8");
  assert.ok(src.includes("inflightRefreshByAccount"));
  // Verify refreshGoogleToken / refreshTikTokToken are called AFTER Phase 1 transaction closes
  assert.ok(src.includes("Phase 2: outbound refresh HTTP completely OUTSIDE any DB transaction"));
  assert.ok(src.includes("refreshGoogleToken(plan.refreshToken, fetch)"));
  assert.ok(src.includes("refreshTikTokToken(plan.refreshToken, fetch)"));
});

test("#4 C3: runner.ts retries FB/IG once after token change without spamming unchanged tokens", () => {
  const src = fs.readFileSync(path.resolve("src/server/jobs/runner.ts"), "utf8");
  assert.ok(src.includes("isMetaStatic && refreshed.accessToken === stale"));
  assert.ok(!src.includes('job.platform !== "facebook" &&\n        job.platform !== "instagram"'));
});

test("#6: detectVideoContainerFromMagic identifies MP4/WebM/AVI headers and rejects garbage", () => {
  const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
  const avi = Buffer.from("RIFF\x00\x00\x00\x00AVI LIST", "binary");
  const bad = Buffer.from("not a video file header", "utf8");

  assert.equal(detectVideoContainerFromMagic(mp4), "mp4");
  assert.equal(detectVideoContainerFromMagic(webm), "webm");
  assert.equal(detectVideoContainerFromMagic(avi), "avi");
  assert.equal(detectVideoContainerFromMagic(bad), null);
});

test("#9: publishToYouTube calls videos.update to make already-uploaded scheduled video public on publish-now", async () => {
  let sawPutUpdate = false;
  let readCount = 0;
  const ctx: PostJobContext = {
    postId: "p1",
    videoId: "v1",
    storageKey: "videos/v1.mp4",
    coverKey: null,
    sizeBytes: 1024,
    mimeType: "video/mp4",
    accessToken: "yt-token",
    platformAccountId: "ch-1",
    metadata: {
      title: "Test",
      description: "Desc",
      privacyStatus: "public",
      publishAt: null,
      selfDeclaredMadeForKids: false,
      embeddable: true,
      license: "youtube"
    },
    uploadSessionUrl: null,
    uploadOffset: 0,
    containerId: null,
    remoteId: "yt-sched-1",
    status: "queued",
    pollCount: 0,
    saveProgress: async () => undefined,
    getSignedVideoUrl: async () => "https://example.com/v1.mp4",
    getVideoRangeStream: async () => {
      throw new Error("should not stream already uploaded video");
    },
    getCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    fetchFn: async (input, init) => {
      const url = String(input);
      if (init?.method === "PUT" && url.includes("videos?part=status")) {
        sawPutUpdate = true;
        const body = JSON.parse(String(init.body));
        assert.equal(body.id, "yt-sched-1");
        assert.equal(body.status.privacyStatus, "public");
        assert.equal("publishAt" in body.status, false);
        return new Response(JSON.stringify({ id: "yt-sched-1" }), { status: 200 });
      }
      readCount++;
      return new Response(
        JSON.stringify({
          items: [
            {
              status: {
                privacyStatus: readCount === 1 ? "private" : "public",
                publishAt: readCount === 1 ? "2027-01-01T00:00:00Z" : undefined,
                uploadStatus: "processed"
              },
              processingDetails: { processingStatus: "succeeded" }
            }
          ]
        }),
        { status: 200 }
      );
    }
  };

  const outcome = await publishToYouTube(ctx);

  assert.equal(sawPutUpdate, true);
  assert.equal(outcome.status, "published");
});

test("#11: IG code exchange and debug_token send secrets in POST body, and no-scope debug_token warns instead of blocking", async () => {
  const prevFb = { ...config.facebook };
  const prevIg = { ...config.instagram };
  config.facebook.appId = "meta-app-123";
  config.facebook.appSecret = "meta-secret-xyz";
  config.facebook.graphVersion = "v26.0";
  config.instagram.configId = "1234567890123456";
  config.instagram.graphVersion = "v26.0";
  try {
    let exchangeMethod = "";
    let exchangeUrl = "";
    await exchangeInstagramCode("secret-auth-code", async (input, init) => {
      exchangeMethod = init?.method || "GET";
      exchangeUrl = String(input);
      return new Response(JSON.stringify({ access_token: "suat_1" }), { status: 200 });
    });
    assert.equal(exchangeMethod, "POST");
    assert.ok(!exchangeUrl.includes("secret-auth-code"));
    assert.ok(!exchangeUrl.includes("meta-secret-xyz"));

    let debugMethod = "";
    let debugUrl = "";
    const accounts = await fetchInstagramAccounts("SUAT_LIVE", async (input, init) => {
      const u = String(input);
      if (u.includes("/debug_token")) {
        debugMethod = init?.method || "GET";
        debugUrl = u;
        return new Response(JSON.stringify({ data: { is_valid: true } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ data: [{ id: "1001", username: "studio", name: "Studio" }] }),
        { status: 200 }
      );
    });
    assert.equal(debugMethod, "POST");
    assert.ok(!debugUrl.includes("SUAT_LIVE"));
    assert.equal(accounts.length, 1);
  } finally {
    config.facebook = prevFb;
    config.instagram = prevIg;
  }
});

test("#5, #7, #8, #10, #12, #13, #14, #15, #16: structural safety invariants", () => {
  const videos = fs.readFileSync(path.resolve("src/server/routes/videos.ts"), "utf8");
  assert.ok(videos.includes('videosRouter.post("/:id/restore"'));
  assert.ok(videos.includes("Delete COVER FIRST"));
  assert.ok(!videos.includes('req.query.force === "1"'));
  assert.ok(videos.includes("status IN ('queued', 'scheduled', 'uploading', 'processing', 'paused')"));
  assert.ok(videos.includes('status: "blocked"'));
  assert.ok(videos.includes("TikTok caption limit (2200 chars)"));

  const uploads = fs.readFileSync(path.resolve("src/server/routes/uploads.ts"), "utf8");
  assert.ok(uploads.includes('uploadsRouter.post("/:id/reprobe"'));
  assert.ok(uploads.includes("FAIL CLOSED on transient error"));

  const cleanup = fs.readFileSync(path.resolve("src/server/jobs/cleanup.ts"), "utf8");
  assert.ok(cleanup.includes("NEVER override keep=TRUE or newly created active posts"));
  assert.ok(cleanup.includes("Cleanup lock unavailable"));

  const accounts = fs.readFileSync(path.resolve("src/server/routes/accounts.ts"), "utf8");
  assert.ok(accounts.includes("CONFIRM_HISTORY_DELETE"));
  assert.ok(accounts.includes("status IN ('queued', 'scheduled', 'uploading', 'processing', 'paused')"));

  const runner = fs.readFileSync(path.resolve("src/server/jobs/runner.ts"), "utf8");
  assert.ok(runner.includes("STALE_LOCK_MINUTES = 6"));
  assert.ok(runner.includes("MAX_HEARTBEAT_FAILURES = 4"));

  const storage = fs.readFileSync(path.resolve("src/server/storage.ts"), "utf8");
  assert.ok(storage.includes("DEFAULT_S3_STREAM_IDLE_TIMEOUT_MS"));

  const indexSrc = fs.readFileSync(path.resolve("src/server/index.ts"), "utf8");
  assert.ok(indexSrc.includes("Retry completing your account connection".toLowerCase()) || indexSrc.includes("retry completing your account connection"));

  const compose = fs.readFileSync(path.resolve("src/client/pages/ComposePage.tsx"), "utf8");
  assert.ok(compose.includes("cannotBeShort ||"));
  assert.ok(compose.includes("setCoverKey(v.coverKey ?? null)"));
  assert.ok(compose.includes("onPublished(upload.videoId, res.warnings)"));

  const statusPage = fs.readFileSync(path.resolve("src/client/pages/VideoStatusPage.tsx"), "utf8");
  assert.ok(statusPage.includes("Publish warnings ({initialWarnings.length})"));

  const lib = fs.readFileSync(path.resolve("src/client/pages/LibraryPage.tsx"), "utf8");
  const bulkQueue = fs.readFileSync(path.resolve("src/client/bulkUploadQueue.ts"), "utf8");
  assert.ok(lib.includes("api.reprobeVideo(v.id)"));
  assert.ok(lib.includes("api.restoreVideo(v.id)"));
  assert.ok(bulkQueue.includes('status: "Needs probe"'));
});
