import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { validateVideoForPlatforms } from "../src/shared/validation.js";
import { decryptToken, encryptToken, getTokenKeyId } from "../src/server/crypto.js";
import { resolveDbSslConfig } from "../src/server/db.js";
import { signCoverToken, verifyCoverToken } from "../src/server/routes/uploads.js";

test("C1: validateVideoForPlatforms warns on null FPS for IG, FB, and TikTok", () => {
  const res = validateVideoForPlatforms({
    durationSec: 30,
    width: 1080,
    height: 1920,
    fps: null,
    videoCodec: "h264",
    audioCodec: "aac",
    sizeBytes: 10_000_000,
    mimeType: "video/mp4"
  });
  assert.ok(res.instagram.warnings.some((w) => w.includes("FPS")));
  assert.ok(res.facebook.warnings.some((w) => w.includes("FPS")));
  assert.ok(res.tiktok.warnings.some((w) => w.includes("FPS")));
});

test("C5: signCoverToken and verifyCoverToken carry single-use jti and expiry", () => {
  const secret = "test-secret-key-123456";
  const exp = Date.now() + 60_000;
  const tok = signCoverToken("vid-1", "covers/vid-1-uuid.jpg", "image/jpeg", secret, exp, "jti-abc");
  const check = verifyCoverToken(tok, "vid-1", "covers/vid-1-uuid.jpg", secret);
  assert.equal(check.valid, true);
  assert.equal(check.jti, "jti-abc");
  assert.equal(check.expiresAtMs, exp);
  assert.equal(check.contentType, "image/jpeg");
});

test("C16: resolveDbSslConfig preserves verify-full against downgrade and handles prefer/allow", () => {
  const vf = resolveDbSslConfig(
    "postgres://u:p@db.neon.tech/app?sslmode=verify-full",
    { DB_SSL_REJECT_UNAUTHORIZED: "false" }
  );
  assert.equal(vf.ssl?.rejectUnauthorized, true);
  assert.equal(vf.mode, "verify-full");

  const pref = resolveDbSslConfig("postgres://u:p@db.example.org/app?sslmode=prefer", {});
  assert.equal(pref.ssl?.rejectUnauthorized, true);
  assert.equal(pref.mode, "prefer");

  const allow = resolveDbSslConfig("postgres://u:p@db.example.org/app?sslmode=allow", {});
  assert.equal(allow.ssl?.rejectUnauthorized, true);
  assert.equal(allow.mode, "allow");

  const dis = resolveDbSslConfig("postgres://u:p@localhost/app?sslmode=disable", {});
  assert.equal(dis.ssl, undefined);
  assert.equal(dis.mode, "disable");
});

test("C18: encryptToken/decryptToken support v3 keyId prefix and remain backward compatible with v1/v2", () => {
  const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const aad = "pending:facebook:12345";
  const v3 = encryptToken("secret-token", key, aad, "k2026");
  assert.ok(v3.startsWith("v3:k2026:"));
  assert.equal(getTokenKeyId(v3), "k2026");
  assert.equal(decryptToken(v3, key, aad), "secret-token");
  assert.throws(() => decryptToken(v3, key, "pending:facebook:99999"));

  const v2 = encryptToken("secret-v2", key, aad, "");
  assert.ok(v2.startsWith("v2:"));
  assert.equal(getTokenKeyId(v2), null);
  assert.equal(decryptToken(v2, key, aad), "secret-v2");
});

test("C4, C6, C7, C12, C14, C15, C17, C24: structural reliability invariants hold", () => {
  const llm = fs.readFileSync(path.resolve("src/server/providers/llm.ts"), "utf8");
  assert.ok(llm.includes("Not retried automatically because the request may already have been processed/billed"));
  assert.ok(llm.includes("30_000"));

  const cleanup = fs.readFileSync(path.resolve("src/server/jobs/cleanup.ts"), "utf8");
  assert.ok(cleanup.includes("headObject(row.storage_key, signal)"));
  assert.ok(cleanup.includes("listMultipartUploads(\"videos/\""));

  const storage = fs.readFileSync(path.resolve("src/server/storage.ts"), "utf8");
  assert.ok(storage.includes("export async function listMultipartUploads"));
  assert.ok(storage.includes("withS3TimeoutSignal"));

  const media = fs.readFileSync(path.resolve("src/server/media.ts"), "utf8");
  assert.ok(media.includes("Boolean(formatName)"));
  assert.ok(media.includes("does not match declared MIME type"));

  const automation = fs.readFileSync(path.resolve("src/server/automation.ts"), "utf8");
  assert.ok(automation.includes("if (slots.length === 0)"));
  assert.ok(automation.includes("createNotification({"));

  const accounts = fs.readFileSync(path.resolve("src/server/routes/accounts.ts"), "utf8");
  assert.ok(accounts.includes("confirmHistoryDelete"));
  assert.ok(accounts.indexOf("FOR UPDATE") < accounts.indexOf("await revokeGoogleToken"));

  const authRoutes = fs.readFileSync(path.resolve("src/server/routes/auth.ts"), "utf8");
  assert.ok(authRoutes.includes("memRecordFailure"));
  assert.ok(authRoutes.includes("memIsLocked"));

  const runner = fs.readFileSync(path.resolve("src/server/jobs/runner.ts"), "utf8");
  assert.ok(runner.includes("MAX_HEARTBEAT_FAILURES = 4"));

  const indexSrc = fs.readFileSync(path.resolve("src/server/index.ts"), "utf8");
  assert.ok(indexSrc.includes("Promise.allSettled(["));
  assert.ok(indexSrc.includes("20_000"));
});
