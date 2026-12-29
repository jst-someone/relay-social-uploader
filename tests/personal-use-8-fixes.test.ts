import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { readPausedStreamToBuffer } from "../src/server/storage.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import { ProviderError } from "../src/server/providers/types.js";
import { releaseCronTick, tryAcquireCronTick } from "../src/server/routes/internal.js";

test("#1 readPausedStreamToBuffer resumes a paused Readable and collects all chunks", async () => {
  const paused = new Readable({ read() {} });
  paused.push(Buffer.from("hello "));
  paused.push(Buffer.from("thumbnail"));
  paused.push(null);
  // Explicitly pause just like getObjectStream() does after attaching its idle listener
  paused.pause();

  const buf = await readPausedStreamToBuffer(paused, 2_000);
  assert.equal(buf.toString("utf8"), "hello thumbnail");
});

test("#1 readPausedStreamToBuffer rejects promptly when aborted", async () => {
  const stalled = new Readable({ read() {} });
  stalled.pause();
  const ac = new AbortController();
  const promise = readPausedStreamToBuffer(stalled, 5_000, ac.signal);
  setTimeout(() => ac.abort(new Error("cancelled")), 15);
  await assert.rejects(promise, /cancelled/);
});

test("#3 publishToFacebook throws FB_REMOTE_NOT_PUBLISHED (needsCheck) instead of false published when alreadyFinished Reel is not complete", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        permalink_url: "/reel/fb-123",
        status: {
          video_status: "ready",
          processing_phase: { status: "complete" },
          publishing_phase: { status: "not_started" }
        }
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  await assert.rejects(
    () =>
      publishToFacebook({
        postId: "post-1",
        videoId: "vid-1",
        platform: "facebook",
        platformAccountId: "page-1",
        accessToken: "tok",
        metadata: { videoState: "PUBLISHED", description: "test" },
        storageKey: "videos/1.mp4",
        coverKey: null,
        mimeType: "video/mp4",
        sizeBytes: 1000,
        remoteId: "fb-123",
        containerId: "finished",
        uploadSessionUrl: null,
        uploadOffset: 1000,
        getRangeStream: async () => Readable.from([]),
        getCoverBuffer: async () => null,
        getSignedVideoUrl: async () => "https://example.com/v.mp4",
        saveProgress: async () => {},
        fetchFn: mockFetch
      }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, "FB_REMOTE_NOT_PUBLISHED");
      assert.equal(err.needsCheck, true);
      return true;
    }
  );
});

test("#7 tryAcquireCronTick / releaseCronTick enforces atomic admission and stale runId ownership", () => {
  const t0 = 1_700_000_000_000;
  const first = tryAcquireCronTick(t0);
  assert.equal(first.acquired, true);
  assert.ok(first.runId);

  // Overlapping call within 5 min is rejected
  const overlap = tryAcquireCronTick(t0 + 10_000);
  assert.equal(overlap.acquired, false);

  // After 5 min stale threshold, recovery acquires a new runId
  const recovery = tryAcquireCronTick(t0 + 6 * 60_000);
  assert.equal(recovery.acquired, true);
  assert.equal(recovery.recoveredStale, true);
  assert.notEqual(recovery.runId, first.runId);

  // Late finish of hung first tick must NOT release the recovery tick
  assert.equal(releaseCronTick(first.runId!), false);
  const stillLocked = tryAcquireCronTick(t0 + 6 * 60_000 + 5_000);
  assert.equal(stillLocked.acquired, false);

  // Releasing recovery tick unlocks cleanly
  assert.equal(releaseCronTick(recovery.runId!), true);
});

test("#8 publishToYouTube rejects short chunk before sending PUT to YouTube", async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    calls.push({ method: (init?.method ?? "GET").toUpperCase(), url: String(input) });
    return new Response("{}", { status: 308 });
  };

  await assert.rejects(
    () =>
      publishToYouTube({
        postId: "post-yt",
        videoId: "vid-yt",
        platform: "youtube",
        platformAccountId: "ch-1",
        accessToken: "tok",
        metadata: { title: "Test", description: "Desc", privacyStatus: "public", tags: [] },
        storageKey: "videos/1.mp4",
        coverKey: null,
        mimeType: "video/mp4",
        sizeBytes: 100,
        remoteId: null,
        containerId: null,
        uploadSessionUrl: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc",
        uploadOffset: 0,
        // Intentionally return only 10 bytes when 100 bytes are expected
        getRangeStream: async () => Readable.from([Buffer.alloc(10, 1)]),
        getCoverBuffer: async () => null,
        getSignedVideoUrl: async () => "https://example.com/v.mp4",
        saveProgress: async () => {},
        fetchFn: mockFetch
      }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, "YOUTUBE_CHUNK_LENGTH_MISMATCH");
      assert.equal(err.retryable, true);
      return true;
    }
  );
  // Zero chunk PUT requests carrying body sent to YouTube (at most the empty Range probe)
  assert.ok(calls.length <= 1, `Expected at most 1 empty probe call, got ${calls.length}`);
});

test("#2, #4, #5, #6 invariants are present in runtime handlers", () => {
  const root = process.cwd();
  const uploads = fs.readFileSync(path.join(root, "src/server/routes/uploads.ts"), "utf8");
  const library = fs.readFileSync(path.join(root, "src/server/routes/library.ts"), "utf8");
  const tokens = fs.readFileSync(path.join(root, "src/server/tokens.ts"), "utf8");
  const oauth = fs.readFileSync(path.join(root, "src/server/routes/oauth.ts"), "utf8");
  const compose = fs.readFileSync(path.join(root, "src/client/pages/ComposePage.tsx"), "utf8");
  const runner = fs.readFileSync(path.join(root, "src/server/jobs/runner.ts"), "utf8");

  assert.match(uploads, /UPDATE videos SET updated_at = NOW\(\) WHERE id = \$1 AND upload_status = 'uploading'/);
  assert.match(library, /AS is_stale/);
  assert.match(library, /!fresh\.is_stale/);
  assert.match(tokens, /AND access_token_enc IS NOT DISTINCT FROM \$4/);
  assert.match(oauth, /WHEN EXCLUDED\.platform IN \('facebook', 'instagram'\) THEN NULL/);
  assert.match(compose, /Selected schedule time is too soon — saving draft without a schedule time\./);
  assert.match(compose, /Your edits were kept on screen/);
  assert.match(runner, /async function failIneligibleQueuedPosts/);
  assert.match(runner, /await failIneligibleQueuedPosts\(\);/);
});
