import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("Drafts workflow: backend saveAsDraft, drafts list/delete, Compose button, and Calendar editor", () => {
  const root = process.cwd();
  const videosRoute = fs.readFileSync(path.join(root, "src/server/routes/videos.ts"), "utf8");
  const calendarRoute = fs.readFileSync(path.join(root, "src/server/routes/calendar.ts"), "utf8");
  const composePage = fs.readFileSync(path.join(root, "src/client/pages/ComposePage.tsx"), "utf8");
  const calendarPage = fs.readFileSync(path.join(root, "src/client/pages/CalendarPage.tsx"), "utf8");
  const apiClient = fs.readFileSync(path.join(root, "src/client/api.ts"), "utf8");

  // Backend saveAsDraft saves paused rows and skips IG quota preflight
  assert.match(videosRoute, /saveAsDraft:\s*z\.boolean\(\)\.optional\(\)/);
  assert.match(videosRoute, /if \(parsed\.data\.saveAsDraft\) break;/);
  assert.match(videosRoute, /parsed\.data\.saveAsDraft\s*\?\s*"paused"/);

  // Backend drafts list & delete endpoints
  assert.match(calendarRoute, /calendarRouter\.get\("\/drafts"/);
  assert.match(calendarRoute, /WHERE pp\.status = 'paused'/);
  assert.match(calendarRoute, /calendarRouter\.delete\("\/posts\/:id"/);
  assert.match(calendarRoute, /AND status = 'paused'/);

  // API helpers
  assert.match(apiClient, /saveAsDraft\?:\s*boolean/);
  assert.match(apiClient, /listDrafts:/);
  assert.match(apiClient, /updateCalendarPost:/);
  assert.match(apiClient, /deleteDraft:/);

  // Compose Save as draft button
  assert.match(composePage, /handleSaveDraft/);
  assert.match(composePage, /saveAsDraft:\s*true/);
  assert.match(composePage, /Save as draft \(/);

  // Calendar Drafts view & modal actions (edit, save, post now, schedule now, delete draft)
  assert.match(calendarPage, /Drafts \(\{drafts\.length\}\)/);
  assert.match(calendarPage, /Saved drafts/);
  assert.match(calendarPage, /Save changes/);
  assert.match(calendarPage, /Schedule now/);
  assert.match(calendarPage, /Post now/);
  assert.match(calendarPage, /Delete draft/);
  assert.match(calendarPage, /handlePublishDraftNow/);
  assert.match(calendarPage, /max-h-\[90dvh\] overflow-y-auto/);
});
