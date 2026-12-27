import test from "node:test";
import assert from "node:assert/strict";
import { buildPrivacyDocument, buildTermsDocument } from "../src/shared/legal.js";
import { renderLegalHtml } from "../src/server/routes/legal.js";

test("Privacy Policy covers Google Limited Use, Meta deletion, TikTok, and Backblaze B2", () => {
  const html = renderLegalHtml(buildPrivacyDocument());
  assert.ok(html.includes("<title>Privacy Policy — Relay Studio</title>"));
  assert.ok(html.includes("Google API Services User Data Policy"));
  assert.ok(html.includes("Limited Use"));
  assert.ok(html.includes("Meta (Instagram &amp; Facebook) Data &amp; Deletion"));
  assert.ok(html.includes("TikTok Content Posting API"));
  assert.ok(html.includes("Backblaze B2"));
  assert.ok(html.includes('href="/terms"'));
});

test("Terms of Service covers platform terms, AI disclosures, and liability", () => {
  const html = renderLegalHtml(buildTermsDocument());
  assert.ok(html.includes("<title>Terms of Service — Relay Studio</title>"));
  assert.ok(html.includes("YouTube Terms of Service"));
  assert.ok(html.includes("Meta Platform Terms"));
  assert.ok(html.includes("TikTok Terms of Service"));
  assert.ok(html.includes("AI Features"));
  assert.ok(html.includes('href="/privacy"'));
});

test("renderLegalHtml escapes untrusted contact email values", () => {
  const html = renderLegalHtml(buildPrivacyDocument('<script>alert("x")</script>@example.com'));
  assert.ok(!html.includes('<script>alert("x")</script>'));
  assert.ok(html.includes("&lt;script&gt;"));
});
