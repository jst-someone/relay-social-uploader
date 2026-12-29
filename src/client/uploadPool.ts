export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface SpeedSample {
  t: number;
  bytes: number;
}

/**
 * Computes a smoothed rolling upload speed over the last ~3 seconds of progress
 * samples, returning 0 when stalled for longer than windowMs.
 */
export class RollingSpeedTracker {
  private readonly windowMs: number;
  private readonly alpha: number;
  private samples: SpeedSample[] = [];
  private smoothedBps = 0;
  private lastAdvanceMs: number | null = null;
  private lastBytes = 0;

  constructor(windowMs = 3_000, alpha = 0.35) {
    this.windowMs = windowMs;
    this.alpha = alpha;
  }

  record(totalBytesLoaded: number, nowMs = Date.now()): number {
    if (totalBytesLoaded > this.lastBytes) {
      this.lastAdvanceMs = nowMs;
    }
    this.lastBytes = totalBytesLoaded;

    const last = this.samples[this.samples.length - 1];
    if (last && nowMs <= last.t) {
      last.bytes = totalBytesLoaded;
    } else {
      this.samples.push({ t: nowMs, bytes: totalBytesLoaded });
    }

    const cutoff = nowMs - this.windowMs;
    while (this.samples.length > 2 && this.samples[1].t <= cutoff) {
      this.samples.shift();
    }

    if (this.samples.length < 2) {
      return this.smoothedBps;
    }

    const first = this.samples[0];
    const newest = this.samples[this.samples.length - 1];
    const dtSec = (newest.t - first.t) / 1000;
    const dBytes = newest.bytes - first.bytes;

    if (dtSec <= 0.05 || dBytes <= 0) {
      if (this.lastAdvanceMs === null || nowMs - this.lastAdvanceMs > this.windowMs) {
        this.smoothedBps = 0;
      }
      return this.smoothedBps;
    }

    const rawBps = dBytes / dtSec;
    this.smoothedBps =
      this.smoothedBps > 0
        ? this.alpha * rawBps + (1 - this.alpha) * this.smoothedBps
        : rawBps;
    return this.smoothedBps;
  }

  getSpeedBps(nowMs = Date.now()): number {
    if (this.lastAdvanceMs === null) return 0;
    if (nowMs - this.lastAdvanceMs > this.windowMs) {
      this.smoothedBps = 0;
      return 0;
    }
    return this.smoothedBps;
  }

  getEtaSec(remainingBytes: number, nowMs = Date.now()): number | null {
    if (remainingBytes <= 0) return 0;
    const bps = this.getSpeedBps(nowMs);
    if (bps <= 0) return null;
    return Math.max(0, Math.round(remainingBytes / bps));
  }
}

export interface ParallelUploadOptions {
  partCount: number;
  concurrency?: number;
  signal?: AbortSignal;
  getPartByteLength: (partNumber: number) => number;
  uploadPart: (
    partNumber: number,
    signal: AbortSignal,
    onPartProgress: (loadedBytesForPart: number) => void
  ) => Promise<string>;
  onProgress: (info: {
    loadedBytes: number;
    completedCount: number;
    partCount: number;
    activeParts: number[];
    speedBps: number;
  }) => void;
  speedTracker?: RollingSpeedTracker;
  now?: () => number;
}

/**
 * Uploads multipart chunks using a bounded worker pool (default concurrency = 3).
 * - Per-part progress is tracked independently so retries reset only that part (no double-counting).
 * - On any part failure or external cancel, no new parts start and all in-flight parts are aborted.
 * - Returns ETags sorted ascending by partNumber only when every part succeeded.
 */
export async function uploadPartsInParallel(
  options: ParallelUploadOptions
): Promise<CompletedPart[]> {
  const {
    partCount,
    concurrency = 3,
    signal: parentSignal,
    getPartByteLength,
    uploadPart,
    onProgress
  } = options;
  const nowFn = options.now ?? (() => Date.now());
  const speedTracker = options.speedTracker ?? new RollingSpeedTracker();

  if (partCount <= 0) return [];

  const internalController = new AbortController();
  const onParentAbort = () => {
    internalController.abort(
      parentSignal?.reason ?? new DOMException("Upload aborted", "AbortError")
    );
  };
  if (parentSignal?.aborted) {
    onParentAbort();
    throw internalController.signal.reason ?? new DOMException("Upload aborted", "AbortError");
  }
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  const partLoaded = new Map<number, number>();
  const completed = new Map<number, string>();
  const activeParts = new Set<number>();

  let nextPart = 1;
  let firstError: unknown = null;
  let hasError = false;

  const computeLoaded = (): number => {
    let sum = 0;
    for (const v of partLoaded.values()) sum += v;
    return sum;
  };

  const emitProgress = () => {
    const loadedBytes = computeLoaded();
    const speedBps = speedTracker.record(loadedBytes, nowFn());
    onProgress({
      loadedBytes,
      completedCount: completed.size,
      partCount,
      activeParts: Array.from(activeParts).sort((a, b) => a - b),
      speedBps
    });
  };

  const workerCount = Math.max(1, Math.min(concurrency, partCount));

  const runWorker = async () => {
    while (!hasError && !internalController.signal.aborted) {
      const partNumber = nextPart++;
      if (partNumber > partCount) return;

      activeParts.add(partNumber);
      partLoaded.set(partNumber, 0);

      try {
        const etag = await uploadPart(partNumber, internalController.signal, (bytes) => {
          const clamped = Math.max(0, Math.min(getPartByteLength(partNumber), bytes));
          partLoaded.set(partNumber, clamped);
          emitProgress();
        });
        if (!etag) {
          throw new Error(`Missing ETag returned for part ${partNumber}.`);
        }
        partLoaded.set(partNumber, getPartByteLength(partNumber));
        completed.set(partNumber, etag);
        activeParts.delete(partNumber);
        emitProgress();
      } catch (err) {
        activeParts.delete(partNumber);
        if (!hasError) {
          hasError = true;
          firstError = err;
          internalController.abort(err);
        }
        return;
      }
    }
  };

  try {
    await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    parentSignal?.removeEventListener("abort", onParentAbort);
  }

  if (hasError) {
    throw firstError;
  }
  if (internalController.signal.aborted) {
    throw internalController.signal.reason ?? new DOMException("Upload aborted", "AbortError");
  }
  if (completed.size !== partCount) {
    throw new Error(`Incomplete upload: got ${completed.size} of ${partCount} part ETags.`);
  }

  const sorted: CompletedPart[] = [];
  for (let p = 1; p <= partCount; p++) {
    const etag = completed.get(p);
    if (!etag) throw new Error(`Missing ETag for part ${p}.`);
    sorted.push({ partNumber: p, etag });
  }
  return sorted;
}
