import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  cancelBulkQueueItem,
  clearFinishedBulkQueueItems,
  enqueueBulkFiles,
  getBulkQueueSnapshot,
  registerBulkQueueCallbacks,
  removeBulkQueueItem
} from "../src/client/bulkUploadQueue.js";
import {
  acquireUploadWakeLock,
  isAppBackgroundedOrOffline,
  waitForForegroundAndOnline
} from "../src/client/api.js";
import { isTransientNetworkError } from "../src/server/jobs/runner.js";

test("waitForForegroundAndOnline resolves immediately in Node/foreground and acquireUploadWakeLock is safe without navigator.wakeLock", async () => {
  assert.equal(isAppBackgroundedOrOffline(), false);
  await waitForForegroundAndOnline();
  const release = await acquireUploadWakeLock();
  assert.equal(typeof release, "function");
  release();
});

test("bulkUploadQueue: deduplicates files by name:size:lastModified and rejects unsupported files", async () => {
  const notices: Array<{ msg: string; kind: string }> = [];
  registerBulkQueueCallbacks((msg, kind) => {
    notices.push({ msg, kind });
  }, null);

  // Clear any prior items
  for (const it of getBulkQueueSnapshot()) {
    removeBulkQueueItem(it.id);
  }

  const badFile = new File(["hello"], "notes.txt", { type: "text/plain", lastModified: 100 });
  enqueueBulkFiles([badFile], null);
  assert.equal(getBulkQueueSnapshot().length, 0);
  assert.ok(notices.some((n) => n.kind === "error" && /No supported video files/.test(n.msg)));

  // Enqueue two identical videos and one unique video in the same batch;
  // pause worker immediately by cancelling queued items right after checking snapshot.
  const f1 = new File([new Uint8Array(10)], "dup_test.mp4", { type: "video/mp4", lastModified: 123456 });
  const f1Clone = new File([new Uint8Array(10)], "dup_test.mp4", { type: "video/mp4", lastModified: 123456 });
  const f2 = new File([new Uint8Array(20)], "other_test.mp4", { type: "video/mp4", lastModified: 123457 });

  enqueueBulkFiles([f1, f1Clone, f2], null);
  const snap = getBulkQueueSnapshot();
  assert.equal(snap.length, 2, "Duplicate file in same batch should be skipped");
  assert.ok(
    notices.some((n) => /already in the upload queue/i.test(n.msg)),
    "Expected duplicate skip notification"
  );

  // Cancel queued second item immediately and verify it is removed
  const queued = snap.find((it) => it.name === "other_test.mp4");
  assert.ok(queued);
  assert.equal(queued.state, "queued");
  cancelBulkQueueItem(queued.id);
  assert.equal(
    getBulkQueueSnapshot().some((it) => it.id === queued.id),
    false,
    "Cancelled queued item should be removed immediately"
  );

  // Cancel active item, wait for its abort cleanup to settle, then remove it
  for (const it of getBulkQueueSnapshot()) {
    cancelBulkQueueItem(it.id);
  }
  await new Promise((r) => setTimeout(r, 30));
  for (const it of getBulkQueueSnapshot()) {
    removeBulkQueueItem(it.id);
  }
  clearFinishedBulkQueueItems();
  assert.equal(getBulkQueueSnapshot().length, 0);
});

test("isTransientNetworkError classifies B2 stream idle and stalled errors as transient", () => {
  assert.equal(
    isTransientNetworkError(new Error("Backblaze B2 stream idle for 60000ms (no progress).")),
    true
  );
  assert.equal(
    isTransientNetworkError(new Error("Backblaze B2 buffer read idle timeout.")),
    true
  );
  assert.equal(
    isTransientNetworkError(new Error("Upload stream stalled during read.")),
    true
  );
  assert.equal(
    isTransientNetworkError(new Error("Instagram caption exceeds 2200 characters.")),
    false
  );
});

test("Client timeouts and Library queue UX wiring", () => {
  const root = process.cwd();
  const apiSrc = fs.readFileSync(path.join(root, "src/client/api.ts"), "utf8");
  const thumbSrc = fs.readFileSync(path.join(root, "src/client/videoThumb.ts"), "utf8");
  const librarySrc = fs.readFileSync(path.join(root, "src/client/pages/LibraryPage.tsx"), "utf8");

  assert.match(apiSrc, /DEFAULT_API_TIMEOUT_MS\s*=\s*45_000/);
  assert.match(apiSrc, /AbortController/);
  assert.match(thumbSrc, /20_000/);
  assert.match(librarySrc, /setFailedThumbIds\(\{\}\)/);
  assert.match(librarySrc, /cancelBulkQueueItem/);
  assert.match(librarySrc, /retryBulkQueueItem/);
  assert.match(librarySrc, /removeBulkQueueItem/);
});
