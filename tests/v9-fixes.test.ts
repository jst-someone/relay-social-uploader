import assert from "node:assert/strict";
import test from "node:test";
import { decryptToken, encryptToken } from "../src/server/crypto.js";
import { formatUtcToDatetimeLocalInTz, parseDatetimeLocalInTzToUtcMs } from "../src/shared/timezone.js";

test("timezone helpers roundtrip datetime-local values in Asia/Kolkata and America/New_York", () => {
  const iso = "2026-12-28T09:30:00.000Z";
  const istLocal = formatUtcToDatetimeLocalInTz(iso, "Asia/Kolkata");
  assert.equal(istLocal, "2026-12-28T15:00");
  assert.equal(new Date(parseDatetimeLocalInTzToUtcMs(istLocal, "Asia/Kolkata")).toISOString(), iso);

  const nyWinter = "2026-01-15T17:00:00.000Z";
  const nyLocal = formatUtcToDatetimeLocalInTz(nyWinter, "America/New_York");
  assert.equal(nyLocal, "2026-01-15T12:00");
  assert.equal(new Date(parseDatetimeLocalInTzToUtcMs(nyLocal, "America/New_York")).toISOString(), nyWinter);

  const nySummer = "2026-07-15T16:00:00.000Z";
  const nySummerLocal = formatUtcToDatetimeLocalInTz(nySummer, "America/New_York");
  assert.equal(nySummerLocal, "2026-07-15T12:00");
  assert.equal(new Date(parseDatetimeLocalInTzToUtcMs(nySummerLocal, "America/New_York")).toISOString(), nySummer);
});

test("decryptToken decrypts legacy v1 tokens when AAD is passed and enforces AAD on v2 tokens", () => {
  const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const legacyV1 = encryptToken("secret-v1-token", key);
  assert.ok(legacyV1.startsWith("v1:"));
  assert.equal(decryptToken(legacyV1, key, "youtube:UC123"), "secret-v1-token");

  const boundV2 = encryptToken("secret-v2-token", key, "youtube:UC123");
  assert.ok(boundV2.startsWith("v2:"));
  assert.equal(decryptToken(boundV2, key, "youtube:UC123"), "secret-v2-token");
  assert.throws(() => decryptToken(boundV2, key, "instagram:17841"));
});
