import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { config } from "../src/server/config.js";
import { PoolerLockConfigError, runMigrations, withSharedSessionLockClient } from "../src/server/db.js";
import { attachStreamIdleTimeout } from "../src/server/storage.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import type { PostJobContext } from "../src/server/providers/types.js";

test("P0 attachStreamIdleTimeout keeps stream paused and preserves every byte for async consumer", async () => {
  const payload = Buffer.from("0123456789abcdef-FULL-CHUNK-INTEGRITY-CHECK", "utf8");
  const stream = new Readable({ read() {} });
  stream.push(payload.subarray(0, 16));
  stream.push(payload.subarray(16));
  stream.push(null);

  const cleanup = attachStreamIdleTimeout(stream, 5_000);
  // Wait a full tick BEFORE attaching the consumer — previously flowing mode dropped chunks here!
  await new Promise((resolve) => setTimeout(resolve, 25));

  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  cleanup();

  const received = Buffer.concat(chunks);
  assert.deepEqual(received, payload, "Expected zero dropped bytes when consumer reads after a delay");
});

test("P0 attachStreamIdleTimeout destroys stream if truly idle past timeout", async () => {
  const stream = new Readable({ read() {} });
  const cleanup = attachStreamIdleTimeout(stream, 40);
  // attachStreamIdleTimeout unrefs its timer so it won't pin server shutdown; hold a short ref in this isolated test.
  const keepAlive = setTimeout(() => {}, 250);
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of stream) {
          // never receives data
        }
      },
      /stream idle/i
    );
  } finally {
    clearTimeout(keepAlive);
    cleanup();
  }
});

test("#7 pooler check fails closed in withSharedSessionLockClient and runMigrations", async () => {
  const prevDb = config.databaseUrl;
  const prevDirect = process.env.DIRECT_DATABASE_URL;
  config.databaseUrl = "postgres://user:pass@ep-cool-pooler.us-east-1.aws.neon.tech/neondb";
  delete process.env.DIRECT_DATABASE_URL;
  try {
    await assert.rejects(
      () => withSharedSessionLockClient(async () => "ok"),
      (err: unknown) => err instanceof PoolerLockConfigError && err.statusCode === 503
    );
    await assert.rejects(
      () => runMigrations(),
      (err: unknown) => err instanceof PoolerLockConfigError && err.statusCode === 503
    );
  } finally {
    config.databaseUrl = prevDb;
    if (prevDirect !== undefined) process.env.DIRECT_DATABASE_URL = prevDirect;
  }
});

test("#27 publishToFacebook succeeds if getCoverBuffer throws during optional thumbnail upload", async () => {
  const ctx: PostJobContext = {
    postId: "fb-post-1",
    videoId: "vid-fb-1",
    storageKey: "videos/fb.mp4",
    coverKey: "covers/fb.jpg",
    mimeType: "video/mp4",
    sizeBytes: 100,
    accessToken: "tok",
    platformAccountId: "page-1",
    metadata: {
      title: "FB Reel",
      description: "Desc",
      videoState: "PUBLISHED",
      scheduledPublishTime: null,
      place: null,
      isAiGenerated: false,
      paidPromotionNote: false
    },
    uploadSessionUrl: "https://rupload.facebook.com/video-upload/v21.0/fb-vid-1",
    uploadOffset: 100,
    containerId: null,
    remoteId: "fb-vid-1",
    status: "uploading",
    saveProgress: async () => {},
    getRangeStream: async () => Readable.from([Buffer.alloc(100)]),
    getSignedVideoUrl: async () => "https://example.com/v.mp4",
    getSignedCoverUrl: async () => "https://example.com/c.jpg",
    getCoverBuffer: async () => {
      throw new Error("Simulated B2 cover timeout");
    },
    fetchFn: (async (input) => {
      const url = String(input);
      if (url.includes("video_reels") && url.includes("upload_phase=finish")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.includes("fields=status")) {
        return new Response(
          JSON.stringify({
            status: {
              video_status: "ready",
              publishing_phase: { status: "complete" }
            },
            permalink_url: "/reel/fb-vid-1"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as typeof fetch
  };

  const outcome = await publishToFacebook(ctx);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.remoteId, "fb-vid-1");
});

test("P1 guards verified: cleanup stale/lock, draft delete remote_id, CAS PATCH, YT privacy preserve, restore needs_probe", () => {
  const root = process.cwd();
  const librarySrc = fs.readFileSync(path.join(root, "src/server/routes/library.ts"), "utf8");
  const calendarSrc = fs.readFileSync(path.join(root, "src/server/routes/calendar.ts"), "utf8");
  const videosSrc = fs.readFileSync(path.join(root, "src/server/routes/videos.ts"), "utf8");
  const cleanupSrc = fs.readFileSync(path.join(root, "src/server/jobs/cleanup.ts"), "utf8");

  // #1 Cleanup requires stale uploading (>30m) or failed + upload lock + cover delete
  assert.match(librarySrc, /upload_status = 'failed' OR updated_at < NOW\(\) - interval '30 minutes'/);
  assert.match(librarySrc, /withUploadVideoLock\(row\.id/);
  assert.match(librarySrc, /deleteObject\(fresh\.cover_key/);

  // #2 Delete draft blocks remote_id / container_id
  assert.match(calendarSrc, /AND remote_id IS NULL\s*\n\s*AND container_id IS NULL/);

  // #3 CAS guard on PATCH
  assert.match(calendarSrc, /AND status IN \('queued', 'scheduled', 'paused'\)/);

  // #4 publish-now only flips YouTube to public when publishAt is non-empty; converts FB DRAFT
  assert.match(calendarSrc, /COALESCE\(metadata_json->>'publishAt', ''\) <> ''/);
  assert.match(calendarSrc, /videoState' IN \('SCHEDULED', 'DRAFT'\)/);

  // #5 saveAsDraft updates un-uploaded paused draft in place
  assert.match(videosSrc, /parsed\.data\.saveAsDraft &&\s*\n\s*prior\.status === "paused"/);

  // #6 / #17 eligibility & past-schedule checks on publish-now/resume
  assert.match(calendarSrc, /checkPostPublishEligibility/);
  assert.match(calendarSrc, /scheduled time is in the past/);

  // #8 restore and stranded recovery preserve needs_probe
  assert.match(videosSrc, /const targetStatus = hasCompleteProbe \? "uploaded" : "needs_probe"/);
  assert.match(cleanupSrc, /const targetStatus = hasCompleteProbe \? "uploaded" : "needs_probe"/);
});
