import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  deriveCleanVideoTitle,
  inferVideoMime,
  isNumericOnlyFilename
} from "../src/client/videoThumb.js";

test("isNumericOnlyFilename identifies Android/phone numeric IDs without flagging normal names", () => {
  assert.equal(isNumericOnlyFilename("1000012345.mp4"), true);
  assert.equal(isNumericOnlyFilename("1766987654321.mov"), true);
  assert.equal(isNumericOnlyFilename("20261229.mp4"), false);
  assert.equal(isNumericOnlyFilename("1234.webm"), false);
  assert.equal(isNumericOnlyFilename("summer_trip_2026.mp4"), false);
  assert.equal(isNumericOnlyFilename("ep12.mp4"), false);
  assert.equal(isNumericOnlyFilename("video12345.mp4"), false);
  assert.equal(isNumericOnlyFilename("12.mp4"), false);
});

test("deriveCleanVideoTitle cleans underscores, hyphens, extension, and caps length", () => {
  assert.equal(deriveCleanVideoTitle("my_cool-video__final.mp4"), "my cool video final");
  assert.equal(deriveCleanVideoTitle("  hello---world.mov "), "hello world");
  assert.equal(deriveCleanVideoTitle(`${"a".repeat(120)}.mp4`).length, 95);
});

test("inferVideoMime supports blank mobile MIME types via extension fallback", () => {
  assert.equal(inferVideoMime({ name: "clip.mp4", type: "" }), "video/mp4");
  assert.equal(inferVideoMime({ name: "clip.MOV", type: "" }), "video/quicktime");
  assert.equal(inferVideoMime({ name: "clip.webm", type: "" }), "video/webm");
  assert.equal(inferVideoMime({ name: "clip.bin", type: "video/mp4" }), "video/mp4");
  assert.equal(inferVideoMime({ name: "notes.txt", type: "text/plain" }), null);
});

test("Library FIFO queue, Compose active-upload guard, and thumbnail preview wiring", () => {
  const root = process.cwd();
  const libraryPage = fs.readFileSync(path.join(root, "src/client/pages/LibraryPage.tsx"), "utf8");
  const bulkQueue = fs.readFileSync(path.join(root, "src/client/bulkUploadQueue.ts"), "utf8");
  const composePage = fs.readFileSync(path.join(root, "src/client/pages/ComposePage.tsx"), "utf8");
  const videosRoute = fs.readFileSync(path.join(root, "src/server/routes/videos.ts"), "utf8");

  // Library bulk upload appends to a persistent module-level FIFO queue keyed by item.id
  assert.match(bulkQueue, /let workerRunning = false/);
  assert.match(bulkQueue, /const newItems: BulkQueueItem\[\] = \[\]/);
  assert.match(bulkQueue, /items = \[\.\.\.items, \.\.\.newItems\]/);
  assert.match(libraryPage, /subscribeBulkQueue/);
  assert.match(libraryPage, /key=\{item\.id\}/);
  assert.match(libraryPage, /updateBulkQueueTitle/);
  assert.match(libraryPage, /clearFinishedBulkQueueItems/);

  // Library renders coverUrl img OR muted video frame fallback from downloadUrl
  assert.match(libraryPage, /src=\{v\.coverUrl\}/);
  assert.match(libraryPage, /src=\{`\$\{v\.downloadUrl\}#t=0\.5`\}/);
  assert.match(videosRoute, /includeDownloadUrl \|\| !row\.cover_key/);

  // Compose guards replacing an active upload, prevents stale abort clearing UI, and uploads auto-thumb
  assert.match(composePage, /if \(upload\.phase === "uploading"\)/);
  assert.match(composePage, /abortRef\.current\?\.abort\(\)/);
  assert.match(composePage, /if \(probeGenRef\.current !== activeGen\) return;/);
  assert.match(composePage, /uploadVideoThumbnailBlob\(init\.videoId, autoThumbBlob/);
});
