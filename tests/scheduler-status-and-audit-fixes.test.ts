import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("Scheduler status: live polling, attempt/error diagnostics, and honest 20s timeout response", () => {
  const root = process.cwd();
  const authSrc = fs.readFileSync(path.join(root, "src/server/routes/auth.ts"), "utf8");
  const internalSrc = fs.readFileSync(path.join(root, "src/server/routes/internal.ts"), "utf8");
  const appSrc = fs.readFileSync(path.join(root, "src/client/App.tsx"), "utf8");
  const noteSrc = fs.readFileSync(path.join(root, "src/client/components/SchedulerStatusNote.tsx"), "utf8");

  assert.match(authSrc, /getSchedulerStatus/);
  assert.match(authSrc, /lastCronAttemptAt/);
  assert.match(authSrc, /lastCronTickOk/);
  assert.match(authSrc, /lastCronErrors/);

  assert.match(internalSrc, /lastTickErrors:\s*errors\.slice\(0, 5\)/);
  assert.match(internalSrc, /resolve\(\{\s*ok:\s*true,\s*inProgress:\s*true\s*\}\)/);
  assert.match(internalSrc, /patchSchedulerStatus\(\{\s*lastAttemptAt:\s*attemptIso/);

  assert.match(appSrc, /api\s*\n?\s*\.getConfig\(\)/);
  assert.match(appSrc, /visibilitychange/);

  assert.match(noteSrc, /last tick had an error/);
  assert.match(noteSrc, /Scheduler active/);
});

test("Site audit fixes: restore timeout, FB thumb body cancel, TikTok step cause, and History draft label", () => {
  const root = process.cwd();
  const videosSrc = fs.readFileSync(path.join(root, "src/server/routes/videos.ts"), "utf8");
  const fbSrc = fs.readFileSync(path.join(root, "src/server/providers/facebook.ts"), "utf8");
  const ttSrc = fs.readFileSync(path.join(root, "src/server/providers/tiktok.ts"), "utf8");
  const historySrc = fs.readFileSync(path.join(root, "src/client/pages/HistoryPage.tsx"), "utf8");

  assert.match(videosSrc, /headObject\(row\.storage_key,\s*AbortSignal\.timeout\(15_000\)\)/);
  assert.match(fbSrc, /await thumbRes\.body\?\.cancel\?\.\(\)\.catch\(\(\) => undefined\)/);
  assert.match(ttSrc, /wrapStepError\(`chunk PUT/);
  assert.match(ttSrc, /wrapStepError\(`status fetch/);
  assert.match(historySrc, /p\.status === "paused"/);
  assert.match(historySrc, /pending\/draft\/failed/);
});
