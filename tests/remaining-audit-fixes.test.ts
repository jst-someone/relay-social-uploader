import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("Remaining P2/P3 audit invariants are wired correctly", () => {
  const root = process.cwd();
  const compose = fs.readFileSync(path.join(root, "src/client/pages/ComposePage.tsx"), "utf8");
  const tokens = fs.readFileSync(path.join(root, "src/server/tokens.ts"), "utf8");
  const internal = fs.readFileSync(path.join(root, "src/server/routes/internal.ts"), "utf8");
  const calendarRoute = fs.readFileSync(path.join(root, "src/server/routes/calendar.ts"), "utf8");
  const calendarPage = fs.readFileSync(path.join(root, "src/client/pages/CalendarPage.tsx"), "utf8");
  const accountsRoute = fs.readFileSync(path.join(root, "src/server/routes/accounts.ts"), "utf8");

  // #11: Compose guards state writes after completeUpload and getVideo check
  const completeCheckIdx = compose.indexOf("const check = await api.getVideo(init.videoId)");
  assert.ok(completeCheckIdx > 0);
  const afterGetVideo = compose.slice(completeCheckIdx, completeCheckIdx + 200);
  assert.match(afterGetVideo, /if \(controller\.signal\.aborted \|\| probeGenRef\.current !== activeGen\) return;/);

  const setProbeCompleteIdx = compose.indexOf("setProbe(complete.probe);");
  assert.ok(setProbeCompleteIdx > 0);
  const beforeSetProbe = compose.slice(setProbeCompleteIdx - 120, setProbeCompleteIdx);
  assert.match(beforeSetProbe, /if \(controller\.signal\.aborted \|\| probeGenRef\.current !== activeGen\) return;/);

  // #12: Token refresh Phase 3 checks refresh_token_enc IS NOT DISTINCT FROM so slow refresh cannot overwrite reconnect
  const matches = tokens.match(/refresh_token_enc IS NOT DISTINCT FROM/g) ?? [];
  assert.equal(matches.length, 2, "Expected IS NOT DISTINCT FROM guard for both YouTube and TikTok Phase 3 writes");
  assert.match(tokens, /keptNewer/);

  // #13: Disconnect route checks active/busy and history confirm BEFORE remote revocation
  const preCheckIdx = accountsRoute.indexOf("Attempt remote revocation BEFORE deleting local credentials");
  const needsConfirmIdx = accountsRoute.indexOf('code: "CONFIRM_HISTORY_DELETE"');
  assert.ok(needsConfirmIdx > 0 && preCheckIdx > needsConfirmIdx);

  // #14: Cron overlap guard recovers after stale timeout instead of permanently blocking future ticks
  assert.match(internal, /CRON_STALE_TICK_MS = 5 \* 60_000/);
  assert.match(internal, /tickStartedAtMs/);
  assert.match(internal, /allowing recovery tick/);

  // #19: Calendar PATCH validates updated metadata per platform before saving
  assert.match(calendarRoute, /validateYouTubeMetadata/);
  assert.match(calendarRoute, /validateInstagramMetadata/);
  assert.match(calendarRoute, /validateFacebookMetadata/);
  assert.match(calendarRoute, /validateTikTokMetadata/);

  // #20: Drafts endpoint uses LIMIT 201 and returns hasMore; CalendarPage surfaces errors and truncation
  assert.match(calendarRoute, /LIMIT 201/);
  assert.match(calendarRoute, /res\.json\(\{ drafts, hasMore \}\)/);
  assert.match(calendarPage, /draftsLoadError/);
  assert.match(calendarPage, /draftsHasMore/);
  assert.match(calendarPage, /Could not load drafts:/);
});
