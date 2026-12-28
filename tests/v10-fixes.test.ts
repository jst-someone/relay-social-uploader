import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { config } from "../src/server/config.js";
import { decryptToken, encryptToken } from "../src/server/crypto.js";
import { redactSecrets } from "../src/server/logger.js";
import { fetchInstagramAccounts } from "../src/server/providers/instagram.js";
import { ProviderError } from "../src/server/providers/types.js";

test("redactSecrets fully scrubs Meta Bearer appId|appSecret headers", () => {
  const scrubbed = redactSecrets("Authorization: Bearer 9876543210|superSecretMetaAppKey");
  assert.ok(!scrubbed.includes("9876543210"), `leaked appId: ${scrubbed}`);
  assert.ok(!scrubbed.includes("superSecretMetaAppKey"), `leaked appSecret: ${scrubbed}`);
});

test("tokens.ts fast path passes platform:platform_account_id AAD when decrypting v2 tokens", () => {
  // Guard against regression of the critical v2 AAD fast-path omission in getValidToken
  const src = fs.readFileSync(path.resolve("src/server/tokens.ts"), "utf8");
  const fastPathMatch = src.match(/if \(!shouldRefresh\) \{([\s\S]*?)\n  \}/);
  assert.ok(fastPathMatch, "Could not locate !shouldRefresh fast path in tokens.ts");
  assert.ok(
    fastPathMatch[1].includes("decryptToken(initialAccount.access_token_enc, config.tokenEncKey, initialAad)"),
    "Fast path must pass initialAad (${platform}:${platform_account_id}) to decryptToken"
  );

  // Confirm v2 token roundtrips with matching AAD and rejects wrong AAD
  const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const aad = "instagram:17841000";
  const enc = encryptToken("SUAT_LIVE_TOKEN", key, aad);
  assert.equal(decryptToken(enc, key, aad), "SUAT_LIVE_TOKEN");
  assert.throws(() => decryptToken(enc, key));
});

test("fetchInstagramAccounts warns on transient debug_token 500 when accounts found, fails closed on definitive 403 or missing scopes", async () => {
  const prevFb = { ...config.facebook };
  const prevIg = { ...config.instagram };
  config.facebook.appId = "meta-app-123";
  config.facebook.appSecret = "meta-secret-xyz";
  config.facebook.graphVersion = "v26.0";
  config.instagram.configId = "1234567890123456";
  config.instagram.graphVersion = "v26.0";
  try {
    // B14: transient 500 on debug_token warns instead of blocking when accounts were already returned
    const accountsOn500 = await fetchInstagramAccounts("SUAT_DBG_500", async (input) => {
      const url = String(input);
      if (url.includes("/debug_token")) {
        return new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 });
      }
      return new Response(
        JSON.stringify({ data: [{ id: "1001", username: "studio", name: "Studio" }] }),
        { status: 200 }
      );
    });
    assert.equal(accountsOn500.length, 1);
    assert.equal(accountsOn500[0].id, "1001");

    // Definitive 403 on debug_token still fails closed
    await assert.rejects(
      () =>
        fetchInstagramAccounts("SUAT_DBG_403", async (input) => {
          const url = String(input);
          if (url.includes("/debug_token")) {
            return new Response(JSON.stringify({ error: { message: "forbidden" } }), { status: 403 });
          }
          return new Response(
            JSON.stringify({ data: [{ id: "1001", username: "studio", name: "Studio" }] }),
            { status: 200 }
          );
        }),
      (err: unknown) => err instanceof ProviderError && err.code === "IG_SCOPE_VERIFY_FAILED"
    );

    // HTTP 200 with no scopes array still fails closed
    await assert.rejects(
      () =>
        fetchInstagramAccounts("SUAT_NO_SCOPES_ARRAY", async (input) => {
          const url = String(input);
          if (url.includes("/debug_token")) {
            return new Response(JSON.stringify({ data: { is_valid: true } }), { status: 200 });
          }
          return new Response(
            JSON.stringify({ data: [{ id: "1001", username: "studio", name: "Studio" }] }),
            { status: 200 }
          );
        }),
      (err: unknown) => err instanceof ProviderError && err.code === "IG_SCOPE_VERIFY_FAILED"
    );
  } finally {
    config.facebook = prevFb;
    config.instagram = prevIg;
  }
});
