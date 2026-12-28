import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { config, isProviderConfigured } from "../src/server/config.js";
import {
  buildInstagramAuthUrl,
  exchangeInstagramCode,
  fetchInstagramAccounts,
  publishToInstagram
} from "../src/server/providers/instagram.js";
import type { PostJobContext } from "../src/server/providers/types.js";
import { REFRESH_BUFFER_MS, refreshExpiringInstagramTokens } from "../src/server/tokens.js";

function withMetaTestConfig(fn: () => Promise<void> | void) {
  const prevFb = { ...config.facebook };
  const prevIg = { ...config.instagram };
  const prevUrl = config.appUrl;
  config.appUrl = "https://relay-studio.onrender.com";
  config.facebook.appId = "meta-app-123";
  config.facebook.appSecret = "meta-secret-xyz";
  config.facebook.graphVersion = "v26.0";
  config.instagram.configId = "1234567890123456";
  config.instagram.graphVersion = "v26.0";
  const restore = () => {
    config.facebook = prevFb;
    config.instagram = prevIg;
    config.appUrl = prevUrl;
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test("Instagram is configured via META_APP_ID + META_APP_SECRET + INSTAGRAM_CONFIG_ID", () =>
  withMetaTestConfig(() => {
    assert.equal(isProviderConfigured("instagram"), true);
    config.instagram.configId = "";
    assert.equal(isProviderConfigured("instagram"), false);
  }));

test("buildInstagramAuthUrl uses Facebook Login for Business dialog with config_id and NO scope", () =>
  withMetaTestConfig(() => {
    const raw = buildInstagramAuthUrl("csrf-state-abc");
    const u = new URL(raw);
    assert.equal(u.origin, "https://www.facebook.com");
    assert.equal(u.pathname, "/v26.0/dialog/oauth");
    assert.equal(u.searchParams.get("client_id"), "meta-app-123");
    assert.equal(u.searchParams.get("config_id"), "1234567890123456");
    assert.equal(u.searchParams.get("redirect_uri"), "https://relay-studio.onrender.com/api/oauth/instagram/callback");
    assert.equal(u.searchParams.get("response_type"), "code");
    assert.equal(u.searchParams.get("state"), "csrf-state-abc");
    assert.equal(u.searchParams.get("scope"), null);
  }));

test("exchangeInstagramCode calls POST graph.facebook.com oauth/access_token without secrets in URL and returns null expiry for SUAT", () =>
  withMetaTestConfig(async () => {
    let calledUrl = "";
    let calledMethod = "";
    let calledBody = "";
    const out = await exchangeInstagramCode("code-123", async (input, init) => {
      calledUrl = String(input);
      calledMethod = init?.method ?? "GET";
      calledBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ access_token: "SUAT_TOKEN", token_type: "bearer" }), {
        status: 200
      });
    });
    assert.equal(calledMethod, "POST");
    const u = new URL(calledUrl);
    assert.equal(u.origin, "https://graph.facebook.com");
    assert.equal(u.pathname, "/v26.0/oauth/access_token");
    assert.equal(u.searchParams.get("client_secret"), null);
    assert.equal(u.searchParams.get("code"), null);
    const params = new URLSearchParams(calledBody);
    assert.equal(params.get("client_id"), "meta-app-123");
    assert.equal(params.get("client_secret"), "meta-secret-xyz");
    assert.equal(params.get("code"), "code-123");
    assert.equal(out.accessToken, "SUAT_TOKEN");
    assert.equal(out.expiresIn, null);

    await assert.rejects(
      () => exchangeInstagramCode("bad", async () => new Response("null", { status: 200 })),
      /missing access_token/i
    );
  }));

test("fetchInstagramAccounts uses assigned_instagram_accounts, checks debug_token scope, and falls back to target_ids", () =>
  withMetaTestConfig(async () => {
    const primary = await fetchInstagramAccounts("SUAT_1", async (input) => {
      const url = String(input);
      if (url.includes("/me/assigned_instagram_accounts")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "17841", username: "studio", name: "Studio IG", profile_picture_url: "https://pic" }]
          }),
          { status: 200 }
        );
      }
      if (url.includes("/debug_token")) {
        return new Response(
          JSON.stringify({
            data: { is_valid: true, scopes: ["instagram_basic", "instagram_content_publish"] }
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    assert.equal(primary.length, 1);
    assert.equal(primary[0].id, "17841");
    assert.equal(primary[0].username, "@studio");

    const seen: string[] = [];
    const fallback = await fetchInstagramAccounts("SUAT_2", async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("/me/assigned_instagram_accounts")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes("/debug_token")) {
        return new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              granular_scopes: [
                { scope: "instagram_content_publish", target_ids: ["17842"] }
              ]
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/17842?")) {
        return new Response(
          JSON.stringify({ id: "17842", username: "fallback_ig", name: "Fallback IG" }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].id, "17842");
    assert.equal(fallback[0].username, "@fallback_ig");
    assert.ok(seen.some((u) => u.includes("/debug_token")));
  }));

test("publishToInstagram sends all requests to graph.facebook.com (never graph.instagram.com)", () =>
  withMetaTestConfig(async () => {
    const hosts: string[] = [];
    const ctx: PostJobContext = {
      postId: "p-1",
      videoId: "v-1",
      storageKey: "videos/test.mp4",
      coverKey: null,
      mimeType: "video/mp4",
      sizeBytes: 100,
      accessToken: "SUAT_TOKEN",
      platformAccountId: "17841000",
      metadata: { caption: "Hello", shareToFeed: true, isAiGenerated: false },
      uploadSessionUrl: null,
      uploadOffset: 0,
      containerId: null,
      remoteId: null,
      status: "queued",
      saveProgress: async () => undefined,
      getRangeStream: async () => Readable.from([]),
      getSignedVideoUrl: async () => "https://b2.example.com/v.mp4",
      getSignedCoverUrl: async () => null,
      getCoverBuffer: async () => null,
      fetchFn: async (input, init) => {
        const u = new URL(String(input));
        if (u.origin === "https://b2.example.com") {
          const headers = new Headers(init?.headers);
          assert.equal(init?.method ?? "GET", "GET");
          assert.equal(headers.get("range"), "bytes=0-0");
          return new Response(new Uint8Array([0]), {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": "bytes 0-0/100"
            }
          });
        }
        hosts.push(u.origin);
        if (u.pathname.endsWith("/media")) {
          return new Response(JSON.stringify({ id: "cont-1" }), { status: 200 });
        }
        if (u.pathname.endsWith("/cont-1")) {
          return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
        }
        if (u.pathname.endsWith("/media_publish")) {
          return new Response(JSON.stringify({ id: "media-9" }), { status: 200 });
        }
        if (u.pathname.endsWith("/media-9")) {
          return new Response(JSON.stringify({ permalink: "https://instagram.com/reel/9" }), { status: 200 });
        }
        throw new Error(`Unexpected: ${u.toString()}`);
      }
    };
    const out = await publishToInstagram(ctx);
    assert.equal(out.status, "published");
    assert.ok(hosts.length >= 4);
    assert.ok(hosts.every((h) => h === "https://graph.facebook.com"));
  }));

test("Unified Login Instagram tokens are excluded from token refresh", async () => {
  assert.equal(REFRESH_BUFFER_MS.instagram, 0);
  assert.equal(await refreshExpiringInstagramTokens(), 0);
});
