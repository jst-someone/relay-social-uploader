import assert from "node:assert/strict";
import test from "node:test";
import { computeBackoffMs } from "../src/server/jobs/runner.js";
import { classifyHttpError } from "../src/server/providers/types.js";

test("computeBackoffMs increases exponentially and stays capped", () => {
  const b1 = computeBackoffMs(1);
  const b2 = computeBackoffMs(2);
  const b3 = computeBackoffMs(3);
  const b10 = computeBackoffMs(10);

  assert.ok(b1 >= 15_000 && b1 < 20_000);
  assert.ok(b2 >= 30_000 && b2 < 35_000);
  assert.ok(b3 >= 60_000 && b3 < 65_000);
  assert.ok(b10 <= 10 * 60_000 + 3_000);
});

test("classifyHttpError distinguishes retryable, auth, and permanent errors", () => {
  const rate = classifyHttpError(429, JSON.stringify({ error: { code: 429, message: "Too many" } }));
  assert.equal(rate.retryable, true);
  assert.equal(rate.needsReconnect, false);

  const serverErr = classifyHttpError(503, "Service Unavailable");
  assert.equal(serverErr.retryable, true);

  const authErr = classifyHttpError(401, JSON.stringify({ error: { code: 190, message: "Expired token" } }));
  assert.equal(authErr.needsReconnect, true);
  assert.equal(authErr.retryable, false);

  const badReq = classifyHttpError(400, JSON.stringify({ error: { code: 100, error_subcode: 2207026, message: "Bad video" } }));
  assert.equal(badReq.retryable, false);
  assert.equal(badReq.code, "100/2207026");
});
