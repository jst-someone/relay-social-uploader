import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { resolveDbSslConfig } from "../src/server/db.js";
import { redactSecrets, sanitizeObject } from "../src/server/logger.js";
import { BodySizeExceededError, fetchTextWithTimeout } from "../src/server/http.js";
import { isValidAppUrl } from "../src/server/config.js";
import { refreshInstagramLongLivedToken } from "../src/server/providers/instagram.js";
import { publishToFacebook } from "../src/server/providers/facebook.js";
import { publishToTikTok } from "../src/server/providers/tiktok.js";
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
    status: "processing",
    saveProgress: async () => undefined,
    getRangeStream: async () => Readable.from([Buffer.alloc(100)]),
    getSignedVideoUrl: async () => "https://example.com/video.mp4",
    getSignedCoverUrl: async () => null,
    getCoverBuffer: async () => null,
    ...overrides
  };
}

test("resolveDbSslConfig preserves cert params, respects sslmode=disable, and strips only sslmode for escape hatch", () => {
  const disabled = resolveDbSslConfig("postgres://u:p@db.neon.tech/app?sslmode=disable", {});
  assert.equal(disabled.ssl, undefined);

  const certs = resolveDbSslConfig(
    "postgres://u:p@db.example.com/app?sslmode=verify-full&sslrootcert=/tmp/ca.pem",
    {}
  );
  assert.equal(certs.ssl, undefined);
  assert.ok(certs.connectionString.includes("sslrootcert=/tmp/ca.pem"));

  const escape = resolveDbSslConfig(
    "postgres://u:p@db.neon.tech/app?sslmode=require&sslrootcert=/tmp/ca.pem",
    { DB_SSL_REJECT_UNAUTHORIZED: "false" }
  );
  assert.deepEqual(escape.ssl, { rejectUnauthorized: false });
  const escapeUrl = new URL(escape.connectionString);
  assert.equal(escapeUrl.searchParams.get("sslmode"), null);
  assert.equal(escapeUrl.searchParams.get("sslrootcert"), "/tmp/ca.pem");
});

test("logger redacts camelCase JSON and colon apiKey without over-redacting monkey=banana", () => {
  const out = redactSecrets('monkey=banana {"apiKey":"secretABC"} accessToken: tokXYZ');
  assert.ok(out.includes("monkey=banana"), `Got: ${out}`);
  assert.ok(!out.includes("secretABC"), `Got: ${out}`);
  assert.ok(!out.includes("tokXYZ"), `Got: ${out}`);

  const san = sanitizeObject({ apiKey: "secret123", note: "ok" });
  assert.equal(san.apiKey, "[REDACTED]");
  assert.equal(san.note, "ok");
});

test("fetchTextWithTimeout cancels body stream on content-length overflow and throws BodySizeExceededError", async () => {
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
    }
  });
  const mockFetch: typeof fetch = async () =>
    new Response(stream, {
      status: 200,
      headers: { "content-length": "9999" }
    });
  await assert.rejects(
    () => fetchTextWithTimeout("https://example.com/huge", {}, 5_000, mockFetch, 100),
    (err) => err instanceof BodySizeExceededError
  );
  assert.equal(canceled, true);
});

test("isValidAppUrl checks https, localhost, and trailing paths when requireHttps=true", () => {
  assert.equal(isValidAppUrl("https://relay.example.com", true), true);
  assert.equal(isValidAppUrl("http://relay.example.com", true), false);
  assert.equal(isValidAppUrl("https://localhost:3000", true), false);
  assert.equal(isValidAppUrl("https://relay.example.com/subpath", true), false);
});

test("refreshInstagramLongLivedToken uses documented GET query parameters", async () => {
  let calledUrl = "";
  const mockFetch: typeof fetch = async (input) => {
    calledUrl = String(input);
    return new Response(JSON.stringify({ access_token: "IG_NEW_TOKEN", expires_in: 5184000 }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  const out = await refreshInstagramLongLivedToken("IG_OLD_TOKEN", mockFetch);
  assert.equal(out.accessToken, "IG_NEW_TOKEN");
  assert.ok(calledUrl.includes("grant_type=ig_refresh_token"));
  assert.ok(calledUrl.includes("access_token=IG_OLD_TOKEN"));
});

test("Facebook processing Reel stays processing even if publishing_phase is complete", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        status: {
          video_status: "processing",
          publishing_phase: { status: "complete" }
        }
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  const outcome = await publishToFacebook(
    baseCtx({
      remoteId: "fb-1",
      containerId: "finished",
      metadata: { videoState: "PUBLISHED" },
      fetchFn: mockFetch
    })
  );
  assert.equal(outcome.status, "processing");
});

test("Facebook aborted lock signal during finish throws LOCK_LOST instead of FB_FINISH_TIMEOUT", async () => {
  const ac = new AbortController();
  ac.abort(new Error("lock lost"));
  const mockFetch: typeof fetch = async () => {
    throw new DOMException("Aborted", "AbortError");
  };
  await assert.rejects(
    () =>
      publishToFacebook(
        baseCtx({
          remoteId: "fb-2",
          containerId: null,
          signal: ac.signal,
          metadata: { videoState: "PUBLISHED" },
          fetchFn: mockFetch
        })
      ),
    (err: { code?: string }) => err.code === "LOCK_LOST"
  );
});

test("TikTok malformed init JSON throws needsCheck and access_token_invalid throws needsReconnect", async () => {
  const badJsonFetch: typeof fetch = async () => new Response("{bad", { status: 200 });
  await assert.rejects(
    () =>
      publishToTikTok(
        baseCtx({
          remoteId: null,
          uploadOffset: 0,
          metadata: { mode: "draft" },
          fetchFn: badJsonFetch
        })
      ),
    (err: { needsCheck?: boolean }) => err.needsCheck === true
  );

  const authErrFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({ error: { code: "access_token_invalid", message: "Token expired" } }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  await assert.rejects(
    () =>
      publishToTikTok(
        baseCtx({
          remoteId: null,
          uploadOffset: 0,
          metadata: { mode: "draft" },
          fetchFn: authErrFetch
        })
      ),
    (err: { needsReconnect?: boolean }) => err.needsReconnect === true
  );
});
