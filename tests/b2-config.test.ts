import assert from "node:assert/strict";
import test from "node:test";
import { deriveB2Region, normalizeB2Endpoint } from "../src/server/config.js";

test("normalizeB2Endpoint prepends https:// and trims trailing slashes", () => {
  assert.equal(
    normalizeB2Endpoint("s3.us-west-004.backblazeb2.com/"),
    "https://s3.us-west-004.backblazeb2.com"
  );
  assert.equal(
    normalizeB2Endpoint("https://s3.eu-central-003.backblazeb2.com///"),
    "https://s3.eu-central-003.backblazeb2.com"
  );
  assert.equal(normalizeB2Endpoint("   "), "");
});

test("deriveB2Region prefers explicit region and falls back to endpoint parsing", () => {
  assert.equal(
    deriveB2Region("https://s3.us-west-004.backblazeb2.com", "us-east-005"),
    "us-east-005"
  );
  assert.equal(
    deriveB2Region("https://s3.eu-central-003.backblazeb2.com", ""),
    "eu-central-003"
  );
  assert.equal(deriveB2Region("https://custom.example.com", ""), "");
});
