import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  decryptToken,
  encryptToken,
  pkceChallenge,
  timingSafeEqualStr
} from "../src/server/crypto.js";

const TEST_KEY = crypto.randomBytes(32).toString("hex");

test("AES-256-GCM encrypt/decrypt round-trip", () => {
  const secret = "ya29.a0AfH6SMB_example_oauth_token_123456";
  const enc = encryptToken(secret, TEST_KEY);
  assert.ok(enc.startsWith("v1:"));
  assert.notEqual(enc, secret);
  assert.equal(decryptToken(enc, TEST_KEY), secret);
});

test("AES-256-GCM uses unique random IV per call", () => {
  const a = encryptToken("same-value", TEST_KEY);
  const b = encryptToken("same-value", TEST_KEY);
  assert.notEqual(a, b);
});

test("AES-256-GCM rejects tampered ciphertext", () => {
  const enc = encryptToken("sensitive-refresh-token", TEST_KEY);
  const parts = enc.split(":");
  const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}ff`;
  assert.throws(() => decryptToken(tampered, TEST_KEY));
});

test("pkceChallenge produces URL-safe SHA-256 digest", () => {
  const ch = pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
  assert.equal(ch, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("timingSafeEqualStr compares values accurately", () => {
  assert.equal(timingSafeEqualStr("owner@example.com", "owner@example.com"), true);
  assert.equal(timingSafeEqualStr("owner@example.com", "other@example.com"), false);
});
