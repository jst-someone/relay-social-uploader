import assert from "node:assert/strict";
import test from "node:test";
import { redactSecrets } from "../src/server/logger.js";
import { findNextFreeSlotUtc, zonedDateTimeToUtc } from "../src/server/scheduler.js";

test("redactSecrets masks postgres passwords, API keys, app_secret, and fb_exchange_token", () => {
  const input =
    "postgres://admin:SuperSecretPass@neon.tech:5432/db?sslmode=require&fb_exchange_token=abc123&app_secret=xyz987&key=AIzaSy1234567890123456789012";
  const clean = redactSecrets(input);
  assert.ok(!clean.includes("SuperSecretPass"));
  assert.ok(!clean.includes("abc123"));
  assert.ok(!clean.includes("xyz987"));
  assert.ok(!clean.includes("AIzaSy1234567890123456789012"));
  assert.ok(clean.includes("[REDACTED]"));
});

test("zonedDateTimeToUtc resolves America/New_York DST transition accurately (two-pass)", () => {
  // 2026-03-08 02:30 is inside spring-forward gap; 2026-03-08 03:30 EDT is 07:30 UTC (UTC-4)
  const afterSpring = zonedDateTimeToUtc(2026, 3, 8, 3, 30, "America/New_York");
  assert.equal(afterSpring.toISOString(), "2026-03-08T07:30:00.000Z");

  // 2026-03-08 01:30 EST is 06:30 UTC (UTC-5)
  const beforeSpring = zonedDateTimeToUtc(2026, 3, 8, 1, 30, "America/New_York");
  assert.equal(beforeSpring.toISOString(), "2026-03-08T06:30:00.000Z");
});

test("findNextFreeSlotUtc respects slot platform filters", () => {
  const slots = [
    { id: "yt", dayOfWeek: null, timeOfDay: "09:00", timezone: "UTC", platforms: ["youtube"], enabled: true },
    { id: "ig", dayOfWeek: null, timeOfDay: "18:00", timezone: "UTC", platforms: ["instagram"], enabled: true }
  ];
  const now = new Date("2026-12-27T08:00:00.000Z");
  const igSlot = findNextFreeSlotUtc(slots, [], now, ["instagram"]);
  assert.equal(igSlot?.toISOString(), "2026-12-27T18:00:00.000Z");
  const ytSlot = findNextFreeSlotUtc(slots, [], now, ["youtube"]);
  assert.equal(ytSlot?.toISOString(), "2026-12-27T09:00:00.000Z");
});
