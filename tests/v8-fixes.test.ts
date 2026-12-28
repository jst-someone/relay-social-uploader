import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../src/server/config.js";
import { redactSecrets } from "../src/server/logger.js";
import { fetchInstagramAccounts } from "../src/server/providers/instagram.js";
import { ProviderError } from "../src/server/providers/types.js";
import { signCoverToken, verifyCoverToken } from "../src/server/routes/uploads.js";

function withMetaTestConfig(fn: () => Promise<void> | void) {
  const prevFb = { ...config.facebook };
  const prevIg = { ...config.instagram };
  config.facebook.appId = "meta-app-123";
  config.facebook.appSecret = "meta-secret-xyz";
  config.facebook.graphVersion = "v26.0";
  config.instagram.configId = "1234567890123456";
  config.instagram.graphVersion = "v26.0";
  const restore = () => {
    config.facebook = prevFb;
    config.instagram = prevIg;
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

test("redactSecrets masks OAuth code= and debug_token input_token= values", () => {
  const raw =
    "GET https://graph.facebook.com/v26.0/debug_token?input_token=EAABsupersecretSUAT&redirect=ok " +
    "callback?code=AUTH_CODE_SECRET_123&state=xyz " +
    '{"inputToken":"CAMEL_SECRET_999"}';
  const scrubbed = redactSecrets(raw);
  assert.ok(!scrubbed.includes("EAABsupersecretSUAT"), `leaked input_token: ${scrubbed}`);
  assert.ok(!scrubbed.includes("AUTH_CODE_SECRET_123"), `leaked code: ${scrubbed}`);
  assert.ok(!scrubbed.includes("CAMEL_SECRET_999"), `leaked inputToken: ${scrubbed}`);
});

test("signCoverToken and verifyCoverToken validate binding, tampering, and expiry", () => {
  const secret = "test-session-secret-0123456789abcdef";
  const vid = "11111111-1111-1111-1111-111111111111";
  const key = `covers/${vid}-22222222-2222-2222-2222-222222222222.jpg`;
  const now = 1_700_000_000_000;
  const tok = signCoverToken(vid, key, "image/jpeg", secret, now + 60_000);

  const ok = verifyCoverToken(tok, vid, key, secret, now);
  assert.equal(ok.valid, true);
  assert.equal(ok.contentType, "image/jpeg");

  const expired = verifyCoverToken(tok, vid, key, secret, now + 60_001);
  assert.equal(expired.valid, false);

  const wrongVid = verifyCoverToken(tok, "99999999-9999-9999-9999-999999999999", key, secret, now);
  assert.equal(wrongVid.valid, false);

  const wrongKey = verifyCoverToken(
    tok,
    vid,
    `covers/${vid}-33333333-3333-3333-3333-333333333333.jpg`,
    secret,
    now
  );
  assert.equal(wrongKey.valid, false);

  const tampered = tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A");
  assert.equal(verifyCoverToken(tampered, vid, key, secret, now).valid, false);
});

test("fetchInstagramAccounts follows paging.next without leaking access_token in query", () =>
  withMetaTestConfig(async () => {
    const requestedUrls: string[] = [];
    const accounts = await fetchInstagramAccounts("SUAT_PAGED", async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/debug_token")) {
        return new Response(
          JSON.stringify({
            data: { is_valid: true, scopes: ["instagram_basic", "instagram_content_publish"] }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/me/assigned_instagram_accounts") && !url.includes("after=p2")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "1001", username: "first_ig", name: "First IG" }],
            paging: {
              next: "https://graph.facebook.com/v26.0/me/assigned_instagram_accounts?after=p2&access_token=SHOULD_STRIP"
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes("after=p2")) {
        assert.ok(!url.includes("SHOULD_STRIP"), `paging.next token leaked: ${url}`);
        return new Response(
          JSON.stringify({
            data: [{ id: "1002", username: "@second_ig", name: "Second IG" }]
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    assert.deepEqual(
      accounts.map((a) => ({ id: a.id, username: a.username })),
      [
        { id: "1001", username: "@first_ig" },
        { id: "1002", username: "@second_ig" }
      ]
    );
    assert.ok(requestedUrls.some((u) => u.includes("after=p2")));
  }));

test("fetchInstagramAccounts surfaces invalid token, missing publish scope, and discovery failures distinctly", () =>
  withMetaTestConfig(async () => {
    await assert.rejects(
      () =>
        fetchInstagramAccounts("SUAT_INVALID", async (input) => {
          const url = String(input);
          if (url.includes("/debug_token")) {
            return new Response(JSON.stringify({ data: { is_valid: false } }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }),
      (err: unknown) => err instanceof ProviderError && err.code === "IG_TOKEN_INVALID" && err.needsReconnect === true
    );

    await assert.rejects(
      () =>
        fetchInstagramAccounts("SUAT_NO_SCOPE", async (input) => {
          const url = String(input);
          if (url.includes("/debug_token")) {
            return new Response(
              JSON.stringify({ data: { is_valid: true, scopes: ["instagram_basic"] } }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ data: [{ id: "1001", username: "studio", name: "Studio" }] }),
            { status: 200 }
          );
        }),
      (err: unknown) => err instanceof ProviderError && err.code === "IG_MISSING_PUBLISH_SCOPE"
    );

    await assert.rejects(
      () =>
        fetchInstagramAccounts("SUAT_ERR", async (input) => {
          const url = String(input);
          if (url.includes("/debug_token")) {
            return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
          }
          return new Response(JSON.stringify({ error: { message: "forbidden", code: 200 } }), { status: 403 });
        }),
      (err: unknown) => err instanceof ProviderError && err.code === "IG_ACCOUNT_DISCOVERY_FAILED"
    );
  }));
