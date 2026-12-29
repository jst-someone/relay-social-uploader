import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { fetchTextWithTimeout } from "../src/server/http.js";
import { formatErrorWithCause, isTransientNetworkError } from "../src/server/jobs/runner.js";
import { publishToYouTube } from "../src/server/providers/youtube.js";
import type { PostJobContext } from "../src/server/providers/types.js";

test("isTransientNetworkError detects undici terminated and nested cause socket errors", () => {
  assert.equal(isTransientNetworkError(new TypeError("terminated")), true);
  assert.equal(isTransientNetworkError(new Error("premature close")), true);
  assert.equal(isTransientNetworkError(new Error("write EPIPE")), true);

  const wrapped = new Error("YouTube chunk PUT (0-10/100): failed");
  (wrapped as { cause?: unknown }).cause = Object.assign(new Error("other side closed"), {
    code: "UND_ERR_SOCKET"
  });
  assert.equal(isTransientNetworkError(wrapped), true);

  assert.equal(isTransientNetworkError(new Error("Invalid video metadata")), false);
});

test("formatErrorWithCause preserves nested error code and cause message", () => {
  const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  const err = new Error("terminated");
  (err as { cause?: unknown }).cause = cause;
  const formatted = formatErrorWithCause(err);
  assert.match(formatted, /terminated/);
  assert.match(formatted, /UND_ERR_SOCKET: other side closed/);
});

test("fetchTextWithTimeout skips reading body on HTTP 308 (prevents undici terminated on Resume Incomplete)", async () => {
  let cancelled = false;
  let readAttempted = false;
  const mockFetch: typeof fetch = async () =>
    ({
      status: 308,
      ok: false,
      headers: new Headers({ range: "bytes=0-8388607" }),
      body: {
        getReader() {
          readAttempted = true;
          throw new TypeError("terminated");
        },
        async cancel() {
          cancelled = true;
        }
      }
    }) as unknown as Response;

  const { res, text } = await fetchTextWithTimeout("https://example.com/upload", {}, 5000, mockFetch);
  assert.equal(res.status, 308);
  assert.equal(res.headers.get("range"), "bytes=0-8388607");
  assert.equal(text, "");
  assert.equal(readAttempted, false);
  assert.equal(cancelled, true);
});

test("publishToYouTube succeeds if optional thumbnails/set throws terminated", async () => {
  const savedPatches: Array<Record<string, unknown>> = [];
  const ctx: PostJobContext = {
    postId: "post-1",
    videoId: "vid-1",
    storageKey: "videos/a.mp4",
    coverKey: "covers/a.jpg",
    mimeType: "video/mp4",
    sizeBytes: 100,
    accessToken: "tok",
    platformAccountId: "ch-1",
    metadata: {
      title: "Test Short",
      description: "Desc #shorts",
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
    },
    uploadSessionUrl: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc",
    uploadOffset: 0,
    containerId: null,
    remoteId: null,
    status: "queued",
    saveProgress: async (patch) => {
      savedPatches.push(patch as Record<string, unknown>);
    },
    getRangeStream: async () => Readable.from([Buffer.alloc(100, 1)]),
    getSignedVideoUrl: async () => "https://example.com/v.mp4",
    getSignedCoverUrl: async () => "https://example.com/c.jpg",
    getCoverBuffer: async () => Buffer.from([0xff, 0xd8, 0xff, 0x00]),
    fetchFn: (async (input, init) => {
      const url = String(input);
      if (url.includes("thumbnails/set")) {
        throw new TypeError("terminated");
      }
      if (url.includes("upload_id=abc") && init?.headers) {
        const cr = (init.headers as Record<string, string>)["Content-Range"];
        if (cr?.startsWith("bytes */")) {
          return new Response(null, { status: 308 });
        }
        return new Response(JSON.stringify({ id: "yt-999" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.includes("youtube/v3/videos?part=status")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                status: { privacyStatus: "public", uploadStatus: "processed" },
                processingDetails: { processingStatus: "succeeded" }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch
  };

  const outcome = await publishToYouTube(ctx);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.remoteId, "yt-999");
  assert.ok(savedPatches.some((p) => p.remoteId === "yt-999"));
});

test("publishToYouTube adds step label and preserves cause when chunk PUT throws terminated", async () => {
  const ctx: PostJobContext = {
    postId: "post-2",
    videoId: "vid-2",
    storageKey: "videos/b.mp4",
    coverKey: null,
    mimeType: "video/mp4",
    sizeBytes: 100,
    accessToken: "tok",
    platformAccountId: "ch-1",
    metadata: {
      title: "Test",
      description: "",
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
    },
    uploadSessionUrl: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=xyz",
    uploadOffset: 0,
    containerId: null,
    remoteId: null,
    status: "queued",
    saveProgress: async () => {},
    getRangeStream: async () => Readable.from([Buffer.alloc(100, 1)]),
    getSignedVideoUrl: async () => "https://example.com/v.mp4",
    getSignedCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    fetchFn: (async (_input, init) => {
      const cr = (init?.headers as Record<string, string>)["Content-Range"];
      if (cr?.startsWith("bytes */")) {
        return new Response(null, { status: 308 });
      }
      const err = new TypeError("terminated");
      (err as { cause?: unknown }).cause = Object.assign(new Error("other side closed"), {
        code: "UND_ERR_SOCKET"
      });
      throw err;
    }) as typeof fetch
  };

  await assert.rejects(
    () => publishToYouTube(ctx),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /YouTube chunk PUT \(0-99\/100\): terminated/);
      assert.equal(isTransientNetworkError(err), true);
      assert.match(formatErrorWithCause(err), /UND_ERR_SOCKET: other side closed/);
      return true;
    }
  );
});
