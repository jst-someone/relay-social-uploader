import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getAccountReadiness } from "../src/shared/validation.js";
import { verifyAccountConnection } from "../src/server/routes/accounts.js";

test("1c: getAccountReadiness is consistent for connected, expired, and needs_reconnect accounts", () => {
  const now = Date.parse("2026-12-30T12:00:00.000Z");

  // YouTube with expired access token but valid refresh token -> ready (auto-refreshes)
  const ytReady = getAccountReadiness(
    {
      platform: "youtube",
      status: "connected",
      expiresAt: "2026-12-30T11:00:00.000Z",
      refreshExpiresAt: null,
      hasRefreshToken: true
    },
    now
  );
  assert.equal(ytReady.ready, true);
  assert.equal(ytReady.reason, null);

  // YouTube flagged needs_reconnect -> not ready with exact reason
  const ytFlagged = getAccountReadiness(
    {
      platform: "youtube",
      status: "needs_reconnect",
      expiresAt: null,
      refreshExpiresAt: null,
      lastError: "Token revoked by user"
    },
    now
  );
  assert.equal(ytFlagged.ready, false);
  assert.equal(ytFlagged.reason, "Token revoked by user");

  // Facebook with expired access token -> not ready
  const fbExpired = getAccountReadiness(
    {
      platform: "facebook",
      status: "connected",
      expiresAt: "2026-12-30T11:00:00.000Z",
      refreshExpiresAt: null
    },
    now
  );
  assert.equal(fbExpired.ready, false);
  assert.equal(fbExpired.expired, true);
  assert.match(fbExpired.reason ?? "", /expired/i);
});

test("1d: verifyAccountConnection performs real API check and surfaces YouTube channel + quota note or auth error", async () => {
  const ytOk = await verifyAccountConnection(
    { platform: "youtube", platform_account_id: "UC123" },
    "ya29.test",
    async () =>
      new Response(JSON.stringify({ items: [{ snippet: { title: "Curiouscatmaybe" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
  );
  assert.equal(ytOk.ok, true);
  assert.match(ytOk.detail ?? "", /Curiouscatmaybe/);
  assert.match(ytOk.quotaNote ?? "", /does not expose remaining daily quota/i);

  const ytFail = await verifyAccountConnection(
    { platform: "youtube", platform_account_id: "UC123" },
    "bad-tok",
    async () => new Response("Unauthorized", { status: 401 })
  );
  assert.equal(ytFail.ok, false);
  assert.equal(ytFail.needsReconnect, true);
  assert.match(ytFail.error ?? "", /HTTP 401/);

  const igOk = await verifyAccountConnection(
    { platform: "instagram", platform_account_id: "1784" },
    "ig-tok",
    async () =>
      new Response(JSON.stringify({ id: "1784", username: "curious_cat_maybe" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
  );
  assert.equal(igOk.ok, true);
  assert.match(igOk.detail ?? "", /@curious_cat_maybe/);
});

test("Group 1, 2, and 3 UI/server wiring invariants", () => {
  const root = process.cwd();
  const previewCard = fs.readFileSync(path.join(root, "src/client/components/PlatformPreviewCard.tsx"), "utf8");
  const compose = fs.readFileSync(path.join(root, "src/client/pages/ComposePage.tsx"), "utf8");
  const connections = fs.readFileSync(path.join(root, "src/client/pages/ConnectionsPage.tsx"), "utf8");
  const history = fs.readFileSync(path.join(root, "src/client/pages/HistoryPage.tsx"), "utf8");
  const videoStatus = fs.readFileSync(path.join(root, "src/client/pages/VideoStatusPage.tsx"), "utf8");
  const calendar = fs.readFileSync(path.join(root, "src/client/pages/CalendarPage.tsx"), "utf8");
  const library = fs.readFileSync(path.join(root, "src/client/pages/LibraryPage.tsx"), "utf8");
  const settings = fs.readFileSync(path.join(root, "src/client/pages/SettingsPage.tsx"), "utf8");
  const videosRoute = fs.readFileSync(path.join(root, "src/server/routes/videos.ts"), "utf8");
  const calendarRoute = fs.readFileSync(path.join(root, "src/server/routes/calendar.ts"), "utf8");

  // 1a/1b: Preview tabs never show 'check issues', show platform name + issue list, Compose asks skip confirmation
  assert.ok(!previewCard.includes("check issues"), "Preview tab must not say 'check issues'");
  assert.match(previewCard, /platformIssues/);
  assert.match(compose, /blockedSelectedTargets/);
  assert.match(compose, /confirmSkipBlocked/);

  // 2a/2b/2c: Duplicate publish advisory locks + cross-video hash/title check + History/Status post ID & View post link
  assert.match(videosRoute, /pg_advisory_xact_lock/);
  assert.match(videosRoute, /duplicate_published/);
  assert.match(history, /View post/);
  assert.match(history, /displayPostId/);
  assert.match(videoStatus, /Post ID:/);
  assert.match(videoStatus, /View post/);

  // 3a: Library and Settings cleanup copy agree
  assert.match(library, /lastCleanupAt/);
  assert.match(settings, /Published-video auto-cleanup/);
  assert.match(settings, /Last cleanup:/);

  // 3b: Connections hides Connect link when !configured
  assert.match(connections, /\{configured \? \(/);
  assert.match(connections, /Test connection/);
  assert.match(connections, /Last verified:/);

  // 3c: History filter tabs wrap on mobile (no overflow clipping)
  assert.match(history, /className="flex flex-wrap gap-1 rounded-lg/);

  // 3d: Scheduled edit dialog has distinct Post now + confirmation + Delete scheduled post
  assert.match(calendar, /Publish this scheduled post immediately/);
  assert.match(calendar, /Delete scheduled post/);
  assert.match(videoStatus, /Publish this scheduled post immediately/);
  assert.match(videoStatus, /Delete scheduled post/);
  assert.match(calendarRoute, /status IN \('paused', 'scheduled', 'queued'\)/);

  // 3e: Compose AI checkbox initializes from selected account defaults + explains per-platform disclosure
  assert.match(compose, /selected\.some\(\(acc\) => acc\.defaultAiGenerated\)/);
  assert.match(compose, /Sets AI disclosure per platform/);
});
