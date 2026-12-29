import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { RollingSpeedTracker, uploadPartsInParallel } from "../src/client/uploadPool.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("uploadPartsInParallel: concurrency never exceeds 3 and starts next part as soon as one finishes", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const startedOrder: number[] = [];

  const result = await uploadPartsInParallel({
    partCount: 8,
    concurrency: 3,
    getPartByteLength: () => 5 * 1024 * 1024,
    uploadPart: async (partNumber, _signal, onProgress) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      startedOrder.push(partNumber);
      assert.ok(inFlight <= 3, `Expected inFlight <= 3, got ${inFlight}`);
      // Vary duration so later parts finish earlier and refill workers continuously
      await delay(partNumber === 1 ? 45 : partNumber % 2 === 0 ? 10 : 25);
      onProgress(5 * 1024 * 1024);
      inFlight -= 1;
      return `"etag-${partNumber}"`;
    },
    onProgress: () => {}
  });

  assert.equal(maxInFlight, 3);
  assert.equal(startedOrder.length, 8);
  assert.equal(result.length, 8);
  assert.deepEqual(
    result.map((p) => p.partNumber),
    [1, 2, 3, 4, 5, 6, 7, 8]
  );
});

test("uploadPartsInParallel: collects out-of-order ETags and returns them sorted by partNumber", async () => {
  const completionOrder: number[] = [];
  const finishDurations: Record<number, number> = {
    1: 60,
    2: 35,
    3: 5,
    4: 20,
    5: 10
  };

  const parts = await uploadPartsInParallel({
    partCount: 5,
    concurrency: 3,
    getPartByteLength: (p) => p * 100,
    uploadPart: async (partNumber, _signal, onProgress) => {
      await delay(finishDurations[partNumber] ?? 5);
      onProgress(partNumber * 100);
      completionOrder.push(partNumber);
      return `"etag-part-${partNumber}"`;
    },
    onProgress: () => {}
  });

  assert.notDeepEqual(completionOrder, [1, 2, 3, 4, 5], "Expected out-of-order completion");
  assert.deepEqual(parts, [
    { partNumber: 1, etag: '"etag-part-1"' },
    { partNumber: 2, etag: '"etag-part-2"' },
    { partNumber: 3, etag: '"etag-part-3"' },
    { partNumber: 4, etag: '"etag-part-4"' },
    { partNumber: 5, etag: '"etag-part-5"' }
  ]);
});

test("uploadPartsInParallel: retry progress resets only the retried part (no double-counting)", async () => {
  const partSize = 1000;
  const maxSeenTotal: { value: number } = { value: 0 };
  const progressSnapshots: number[] = [];

  await uploadPartsInParallel({
    partCount: 3,
    concurrency: 3,
    getPartByteLength: () => partSize,
    uploadPart: async (partNumber, _signal, onProgress) => {
      if (partNumber === 1) {
        onProgress(1000);
        return '"e1"';
      }
      if (partNumber === 2) {
        // Attempt 1 uploads 700 bytes, fails transiently, resets to 0, then uploads full 1000
        onProgress(700);
        await delay(5);
        onProgress(0);
        await delay(5);
        onProgress(1000);
        return '"e2"';
      }
      onProgress(1000);
      return '"e3"';
    },
    onProgress: ({ loadedBytes }) => {
      progressSnapshots.push(loadedBytes);
      maxSeenTotal.value = Math.max(maxSeenTotal.value, loadedBytes);
    }
  });

  // Never exceeds 3 * 1000 even after part 2 retried
  assert.equal(maxSeenTotal.value, 3000);
  // Final reported total equals exact file size
  assert.equal(progressSnapshots[progressSnapshots.length - 1], 3000);
});

test("uploadPartsInParallel: failure stops starting new parts and aborts all in-flight parts", async () => {
  const started: number[] = [];
  const aborted: number[] = [];

  await assert.rejects(
    () =>
      uploadPartsInParallel({
        partCount: 6,
        concurrency: 3,
        getPartByteLength: () => 1000,
        uploadPart: async (partNumber, signal) => {
          started.push(partNumber);
          if (partNumber === 2) {
            await delay(10);
            throw new Error("Simulated network failure on part 2");
          }
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 500);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                aborted.push(partNumber);
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true }
            );
          });
          return `"e-${partNumber}"`;
        },
        onProgress: () => {}
      }),
    /Simulated network failure on part 2/
  );

  // Only initial 3 workers started; parts 4, 5, 6 never started
  assert.deepEqual(started.sort((a, b) => a - b), [1, 2, 3]);
  // In-flight siblings 1 and 3 were aborted
  assert.deepEqual(aborted.sort((a, b) => a - b), [1, 3]);
});

test("uploadPartsInParallel: external cancel aborts all in-flight parts", async () => {
  const controller = new AbortController();
  const started: number[] = [];
  const aborted: number[] = [];

  const uploadPromise = uploadPartsInParallel({
    partCount: 6,
    concurrency: 3,
    signal: controller.signal,
    getPartByteLength: () => 1000,
    uploadPart: async (partNumber, signal) => {
      started.push(partNumber);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            aborted.push(partNumber);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      });
      return `"e-${partNumber}"`;
    },
    onProgress: () => {}
  });

  await delay(15);
  controller.abort(new DOMException("User cancelled", "AbortError"));

  await assert.rejects(() => uploadPromise);
  assert.deepEqual(started.sort((a, b) => a - b), [1, 2, 3]);
  assert.deepEqual(aborted.sort((a, b) => a - b), [1, 2, 3]);
});

test("uploadPartsInParallel: single-part file uploads cleanly with 1 worker", async () => {
  const progressValues: number[] = [];
  const parts = await uploadPartsInParallel({
    partCount: 1,
    concurrency: 3,
    getPartByteLength: () => 2048,
    uploadPart: async (partNumber, _signal, onProgress) => {
      assert.equal(partNumber, 1);
      onProgress(1024);
      onProgress(2048);
      return '"single-etag"';
    },
    onProgress: ({ loadedBytes, activeParts }) => {
      assert.ok(activeParts.length <= 1);
      progressValues.push(loadedBytes);
    }
  });

  assert.deepEqual(parts, [{ partNumber: 1, etag: '"single-etag"' }]);
  assert.equal(progressValues[progressValues.length - 1], 2048);
});

test("RollingSpeedTracker: smooths ~3s rolling window, drops to 0 when stalled >3s, and computes ETA", () => {
  const tracker = new RollingSpeedTracker(3_000, 0.35);

  // Initial baseline sample at t = 0
  assert.equal(tracker.record(0, 0), 0);
  // 1 MB/s steady for 3 seconds
  const s1 = tracker.record(1_000_000, 1_000);
  assert.ok(Math.abs(s1 - 1_000_000) < 1, `Expected ~1MB/s, got ${s1}`);
  const s2 = tracker.record(2_000_000, 2_000);
  assert.ok(Math.abs(s2 - 1_000_000) < 1, `Expected ~1MB/s, got ${s2}`);
  // ETA for 10 MB remaining at 1 MB/s = 10s
  assert.equal(tracker.getEtaSec(10_000_000, 2_000), 10);

  // Sudden burst to 5 MB in next 1s should be smoothed (not jump straight to raw 2 MB/s window rate)
  const s3 = tracker.record(7_000_000, 3_000);
  const rawWindowRate = 7_000_000 / 3;
  assert.ok(s3 > 1_000_000 && s3 < rawWindowRate, `Expected smoothed speed between 1MB/s and ${rawWindowRate}, got ${s3}`);

  // Still inside 3s stall grace period at t = 5_900 -> speed remains non-zero
  assert.ok(tracker.getSpeedBps(5_900) > 0);
  // Stalled > 3s (t = 6_100, last advance was t = 3_000) -> speed drops to 0, ETA is null
  assert.equal(tracker.getSpeedBps(6_100), 0);
  assert.equal(tracker.getEtaSec(5_000_000, 6_100), null);
  assert.equal(tracker.getEtaSec(0, 6_100), 0);
});

test("Structural guards: 5 MB part size, pre-upload SHA-256, parallel uploads, and Library download/rename", () => {
  const root = process.cwd();
  const storageModule = fs.readFileSync(path.join(root, "src/server/storage.ts"), "utf8");
  const uploadsRoute = fs.readFileSync(path.join(root, "src/server/routes/uploads.ts"), "utf8");
  const composePage = fs.readFileSync(path.join(root, "src/client/pages/ComposePage.tsx"), "utf8");
  const libraryPage = fs.readFileSync(path.join(root, "src/client/pages/LibraryPage.tsx"), "utf8");
  const bulkQueue = fs.readFileSync(path.join(root, "src/client/bulkUploadQueue.ts"), "utf8");
  const libraryRoute = fs.readFileSync(path.join(root, "src/server/routes/library.ts"), "utf8");

  // Keep 5 MB part size untouched
  assert.match(storageModule, /DEFAULT_PART_SIZE_BYTES\s*=\s*5\s*\*\s*1024\s*\*\s*1024/);
  assert.match(uploadsRoute, /const partSize = DEFAULT_PART_SIZE_BYTES/);

  // SHA-256 hash stays sequential before initUpload in ComposePage
  const hashIdx = composePage.indexOf("await computeFileSha256(file)");
  const initIdx = composePage.indexOf("await api.initUpload(");
  assert.ok(hashIdx > 0 && initIdx > hashIdx, "computeFileSha256 must run before api.initUpload");

  // Both ComposePage and bulkUploadQueue (used by LibraryPage) use concurrency: 3 and RollingSpeedTracker
  assert.match(composePage, /uploadPartsInParallel\(/);
  assert.match(composePage, /concurrency:\s*3/);
  assert.match(composePage, /new RollingSpeedTracker\(3_000\)/);
  assert.match(bulkQueue, /uploadPartsInParallel\(/);
  assert.match(bulkQueue, /concurrency:\s*3/);
  assert.match(bulkQueue, /new RollingSpeedTracker\(3_000\)/);
  assert.match(libraryPage, /from "\.\.\/bulkUploadQueue"/);

  // Library download route & rename/download UI exist
  assert.match(libraryRoute, /libraryRouter\.get\("\/videos\/:id\/download"/);
  assert.match(libraryPage, /handleDownloadVideo/);
  assert.match(libraryPage, /handleSaveRename/);
  assert.match(libraryPage, /getVideoDownloadUrl/);
});
