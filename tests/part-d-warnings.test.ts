import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("D1–D4, D11: ComposePage surfaces all platform video warnings, Shorts reality notice, duplicate-check failure, persistent publish warnings, and folder retry", () => {
  const compose = fs.readFileSync(path.resolve("src/client/pages/ComposePage.tsx"), "utf8");

  // D1: videoWarnings passed for all 4 platforms
  for (const p of ["youtube", "instagram", "facebook", "tiktok"]) {
    assert.ok(
      compose.includes(`videoWarnings={validation?.${p}.warnings}`),
      `Missing videoWarnings for ${p}`
    );
  }
  assert.ok(compose.includes("videoWarnings?: string[]"));

  // D2: Shorts reality notice
  assert.ok(compose.includes("will publish as a regular YouTube video, not a Short."));
  assert.ok(compose.includes("Video (auto)"));

  // D3: Duplicate check failure warning
  assert.ok(compose.includes("Duplicate check failed — verify manually before publishing."));
  assert.ok(!compose.includes("api.checkDuplicates(hash).then((r) => setDuplicateMatches(r.matches)).catch(() => undefined)"));

  // D4: Persistent dismissible publish warnings banner
  assert.ok(compose.includes("setPublishWarnings(res.warnings)"));
  assert.ok(compose.includes("Publish warnings ({publishWarnings.length})"));
  assert.ok(compose.includes('aria-label="Dismiss warnings"'));

  // D11: Folders error state with Retry
  assert.ok(compose.includes("Could not load folders:"));
  assert.ok(compose.includes("Retry folders"));
});

test("D5–D10, D12: History, Automation, Preview, Scheduler, App, and AI drawer surface warnings inline without tooltip-only hiding", () => {
  // D5: History inline wrapped error text
  const history = fs.readFileSync(path.resolve("src/client/pages/HistoryPage.tsx"), "utf8");
  assert.ok(history.includes("break-words"));

  // D6: Automation disabled-account reconnect text inline
  const automation = fs.readFileSync(path.resolve("src/client/pages/AutomationPage.tsx"), "utf8");
  assert.ok(automation.includes("Reconnect in Connections to automate"));

  // D7: Preview surfaces platform issues inline when tab is selected (keeping platform name on tab)
  const preview = fs.readFileSync(path.resolve("src/client/components/PlatformPreviewCard.tsx"), "utf8");
  assert.ok(preview.includes("platformIssues"));
  assert.ok(preview.includes("issues:"));

  // D8: Scheduler status note refreshes & shows cron hint inline
  const scheduler = fs.readFileSync(path.resolve("src/client/components/SchedulerStatusNote.tsx"), "utf8");
  assert.ok(scheduler.includes("60_000"));

  // D9 & D10: App notifications load failure toast + settings load fallback warning + C23 seen sync
  const app = fs.readFileSync(path.resolve("src/client/App.tsx"), "utf8");
  assert.ok(app.includes("Could not load notifications — alerts may be out of date."));
  assert.ok(app.includes("Could not load saved settings — using temporary defaults until refreshed."));

  // D12: AI templates load failure with Retry
  const aiDrawer = fs.readFileSync(path.resolve("src/client/components/AiAssistantDrawer.tsx"), "utf8");
  assert.ok(aiDrawer.includes("Could not load templates:"));
  assert.ok(aiDrawer.includes("onClick={loadTemplates}"));
});
