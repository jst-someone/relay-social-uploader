import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { findNextFreeSlotUtc, type SlotDefinition } from "../src/server/scheduler.js";

test("findNextFreeSlotUtc does not skip Sunday across DST spring-forward when called late Saturday", () => {
  const slots: SlotDefinition[] = [
    {
      id: "slot-sun",
      dayOfWeek: 0, // Sunday
      timeOfDay: "09:00",
      timezone: "America/New_York",
      enabled: true
    }
  ];
  // 2026-03-07 23:30 EST (Sat night before US spring-forward on Sun 2026-03-08)
  const now = new Date("2026-03-08T04:30:00.000Z");
  const next = findNextFreeSlotUtc(slots, [], now);
  assert.ok(next, "Expected a Sunday slot");
  // Sun 2026-03-08 09:00 EDT = 2026-03-08T13:00:00.000Z
  assert.equal(next.toISOString(), "2026-03-08T13:00:00.000Z");
});

test("findNextFreeSlotUtc resolves daily slot cleanly across DST fall-back", () => {
  const slots: SlotDefinition[] = [
    {
      id: "slot-sun-fall",
      dayOfWeek: 0, // Sunday
      timeOfDay: "09:00",
      timezone: "America/New_York",
      enabled: true
    }
  ];
  // 2026-10-31 23:30 EDT (Sat night before US fall-back on Sun 2026-11-01)
  const now = new Date("2026-11-01T03:30:00.000Z");
  const next = findNextFreeSlotUtc(slots, [], now);
  assert.ok(next, "Expected a Sunday slot");
  // Sun 2026-11-01 09:00 EST = 2026-11-01T14:00:00.000Z
  assert.equal(next.toISOString(), "2026-11-01T14:00:00.000Z");
});

test("internal cron tick guards overlaps, stamps lastCleanupAt after success, supports GET/POST, and returns compact JSON", () => {
  const root = process.cwd();
  const internalSrc = fs.readFileSync(path.join(root, "src/server/routes/internal.ts"), "utf8");
  const indexSrc = fs.readFileSync(path.join(root, "src/server/index.ts"), "utf8");

  assert.match(internalSrc, /internalRouter\.all\("\/tick"/);
  assert.match(internalSrc, /if \(tickInFlight\)/);
  assert.match(internalSrc, /skippedOverlap:\s*true/);
  assert.match(internalSrc, /releaseCronTick\(runId\)/);
  assert.match(indexSrc, /app\.use\("\/internal\/\*"/);

  const runCleanupIdx = internalSrc.indexOf("cleaned = await runR2Cleanup();");
  const stampIdx = internalSrc.indexOf("await patchSchedulerStatus({ lastCleanupAt: new Date().toISOString() });");
  assert.ok(
    runCleanupIdx > 0 && stampIdx > runCleanupIdx,
    "lastCleanupAt must only be stamped after runR2Cleanup() succeeds"
  );
  assert.match(internalSrc, /\[internal\] Token refresh error:/);
  assert.match(internalSrc, /\.\.\.\(hadError \? \{ errorCount: errors\.length \} : \{\}\)/);
  assert.match(internalSrc, /const CRON_RESPONSE_WAIT_MS = 8_000;/);
  assert.doesNotMatch(internalSrc, /return \{\s*ok: !hadError,[\s\S]*tokensRefreshed/);
});

test("calendar routes use STALE_LOCK_MINUTES and block rescheduling already-uploaded native posts", () => {
  const root = process.cwd();
  const calendarSrc = fs.readFileSync(path.join(root, "src/server/routes/calendar.ts"), "utf8");

  assert.match(calendarSrc, /import \{ runJobTick, STALE_LOCK_MINUTES \} from "\.\.\/jobs\/runner\.js"/);
  assert.ok(!calendarSrc.includes("interval '5 minutes'"), "Should not hardcode 5-minute stale lock window");
  assert.ok(!calendarSrc.includes("5 * 60_000"), "Should not hardcode 5-minute JS lock window");
  assert.match(calendarSrc, /isNativeScheduledRemote/);
  assert.match(calendarSrc, /already uploaded and natively scheduled/);
});
