import {
  acquireUploadWakeLock,
  api,
  computeFileSha256,
  uploadChunkWithProgress,
  waitForForegroundAndOnline
} from "./api";
import { RollingSpeedTracker, uploadPartsInParallel } from "./uploadPool";
import {
  deriveCleanVideoTitle,
  inferVideoMime,
  isNumericOnlyFilename,
  readLocalVideoMetadataAndThumb,
  uploadVideoThumbnailBlob
} from "./videoThumb";

export interface BulkQueueItem {
  id: string;
  fingerprint: string;
  file: File;
  name: string;
  title: string;
  isNumericName: boolean;
  targetFolder: string | null;
  pct: number;
  status: string;
  state: "queued" | "active" | "done" | "needs_probe" | "failed" | "cancelled";
  speedBps?: number;
  error?: string | null;
}

type NotifyFn = (message: string, kind: "info" | "success" | "error") => void;
type RefreshFn = () => void | Promise<void>;

let items: BulkQueueItem[] = [];
let workerRunning = false;
let activeItemId: string | null = null;
let activeController: AbortController | null = null;
let listeners = new Set<() => void>();
let notifyHandler: NotifyFn | null = null;
let refreshHandler: RefreshFn | null = null;

function emit() {
  for (const l of listeners) l();
}

function updateItem(id: string, patch: Partial<BulkQueueItem>) {
  items = items.map((it) => (it.id === id ? { ...it, ...patch } : it));
  emit();
}

function fileFingerprint(f: File): string {
  return `${f.name}:${f.size}:${f.lastModified}`;
}

export function subscribeBulkQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBulkQueueSnapshot(): BulkQueueItem[] {
  return items;
}

export function registerBulkQueueCallbacks(notify: NotifyFn | null, refresh: RefreshFn | null) {
  notifyHandler = notify;
  refreshHandler = refresh;
}

function safeNotify(msg: string, kind: "info" | "success" | "error") {
  notifyHandler?.(msg, kind);
}

function safeRefresh() {
  void Promise.resolve(refreshHandler?.()).catch(() => undefined);
}

export function updateBulkQueueTitle(id: string, nextTitle: string) {
  updateItem(id, { title: nextTitle });
}

export function cancelBulkQueueItem(id: string) {
  const target = items.find((it) => it.id === id);
  if (!target) return;
  if (target.state === "queued") {
    items = items.filter((it) => it.id !== id);
    emit();
    return;
  }
  if (target.state === "active" && activeItemId === id && activeController) {
    activeController.abort(new DOMException("Upload cancelled by user", "AbortError"));
    updateItem(id, { status: "Cancelling...", speedBps: 0 });
  }
}

export function removeBulkQueueItem(id: string) {
  const target = items.find((it) => it.id === id);
  if (!target || target.state === "active") return;
  items = items.filter((it) => it.id !== id);
  emit();
}

export function retryBulkQueueItem(id: string) {
  const target = items.find((it) => it.id === id);
  if (!target || (target.state !== "failed" && target.state !== "cancelled")) return;
  updateItem(id, {
    state: "queued",
    status: "Queued",
    pct: 0,
    speedBps: 0,
    error: null
  });
  void processBulkQueue();
}

export function clearFinishedBulkQueueItems() {
  items = items.filter((it) => it.state === "queued" || it.state === "active");
  emit();
}

export function enqueueBulkFiles(files: FileList | File[], targetFolder: string | null): {
  added: number;
  skippedDuplicates: number;
  unsupported: number;
} {
  const list = Array.from(files);
  const existingFingerprints = new Set(
    items
      .filter((it) => it.state === "queued" || it.state === "active" || it.state === "done" || it.state === "needs_probe")
      .map((it) => it.fingerprint)
  );

  let unsupported = 0;
  let skippedDuplicates = 0;
  const newItems: BulkQueueItem[] = [];

  for (let idx = 0; idx < list.length; idx++) {
    const f = list[idx];
    if (!inferVideoMime(f)) {
      unsupported++;
      continue;
    }
    const fp = fileFingerprint(f);
    if (existingFingerprints.has(fp)) {
      skippedDuplicates++;
      continue;
    }
    existingFingerprints.add(fp);
    newItems.push({
      id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
      fingerprint: fp,
      file: f,
      name: f.name,
      title: deriveCleanVideoTitle(f.name) || f.name,
      isNumericName: isNumericOnlyFilename(f.name),
      targetFolder,
      pct: 0,
      status: "Queued",
      state: "queued",
      error: null
    });
  }

  if (newItems.length > 0) {
    const wasRunning = workerRunning;
    items = [...items, ...newItems];
    emit();
    if (wasRunning) {
      safeNotify(
        `Added ${newItems.length} video${newItems.length === 1 ? "" : "s"} to the upload queue. Previous uploads will finish first.`,
        "info"
      );
    } else if (newItems.some((it) => it.isNumericName)) {
      safeNotify(
        "Tip: your phone sent numeric file IDs. You can rename each video in the queue or after upload.",
        "info"
      );
    }
    void processBulkQueue();
  }

  if (skippedDuplicates > 0) {
    safeNotify(
      `Skipped ${skippedDuplicates} file${skippedDuplicates === 1 ? "" : "s"} already in the upload queue.`,
      "info"
    );
  }
  if (unsupported > 0 && newItems.length === 0 && skippedDuplicates === 0) {
    safeNotify("No supported video files selected.", "error");
  } else if (unsupported > 0) {
    safeNotify(`Skipped ${unsupported} unsupported non-video file${unsupported === 1 ? "" : "s"}.`, "info");
  }

  return { added: newItems.length, skippedDuplicates, unsupported };
}

async function processBulkQueue(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;

  let succeeded = 0;
  let quarantined = 0;
  let failed = 0;
  let cancelled = 0;

  try {
    while (true) {
      const nextItem = items.find((it) => it.state === "queued");
      if (!nextItem) break;

      const { id, file, targetFolder } = nextItem;
      const controller = new AbortController();
      activeItemId = id;
      activeController = controller;
      let initializedVideoId: string | null = null;
      let completeSent = false;
      const mimeType = inferVideoMime(file) || "video/mp4";
      updateItem(id, { state: "active", status: "Hashing...", error: null });

      try {
        const [hash, localMedia] = await Promise.all([
          computeFileSha256(file),
          readLocalVideoMetadataAndThumb(file, { captureThumb: true, maxWidth: 720, timeoutMs: 6000 })
        ]);
        if (controller.signal.aborted) throw new DOMException("Upload cancelled", "AbortError");

        const clientProbe = localMedia.probe;
        const dup = hash ? await api.checkDuplicates(hash).catch(() => ({ matches: [] })) : { matches: [] };
        if (dup.matches.length > 0) {
          safeNotify(`Note: "${file.name}" matches an existing file (${dup.matches[0].title}).`, "info");
        }
        if (controller.signal.aborted) throw new DOMException("Upload cancelled", "AbortError");

        const latestBeforeInit = items.find((it) => it.id === id);
        const initTitle = (latestBeforeInit?.title ?? nextItem.title).trim() || deriveCleanVideoTitle(file.name);

        const init = await api.initUpload(file.name, file.size, mimeType, {
          folderId: targetFolder,
          fileHash: hash,
          title: initTitle
        });
        initializedVideoId = init.videoId;
        if (controller.signal.aborted) throw new DOMException("Upload cancelled", "AbortError");

        const urlMap = new Map(init.parts.map((p) => [p.partNumber, p.url]));
        const speedTracker = new RollingSpeedTracker(3_000);
        let signingChain: Promise<void> = Promise.resolve();
        const ensurePartUrl = async (pNum: number): Promise<string> => {
          const existing = urlMap.get(pNum);
          if (existing) return existing;
          let resolvedUrl = "";
          const next = signingChain.then(async () => {
            const cached = urlMap.get(pNum);
            if (cached) {
              resolvedUrl = cached;
              return;
            }
            const batch = Array.from(
              { length: Math.min(50, init.partCount - pNum + 1) },
              (_, k) => pNum + k
            ).filter((n) => !urlMap.has(n));
            const more = await api.signMoreParts(init.videoId, batch);
            for (const item of more.parts) urlMap.set(item.partNumber, item.url);
            resolvedUrl = urlMap.get(pNum) ?? "";
          });
          signingChain = next.catch(() => {});
          await next;
          if (!resolvedUrl) throw new Error(`Could not sign upload URL for part ${pNum}.`);
          return resolvedUrl;
        };

        const stallTimer = window.setInterval(() => {
          const currentSpeed = speedTracker.getSpeedBps(Date.now());
          const cur = items.find((it) => it.id === id);
          if (cur && cur.state === "active" && cur.status.startsWith("Uploading") && cur.speedBps !== currentSpeed) {
            updateItem(id, { speedBps: currentSpeed });
          }
        }, 1000);

        let parts: Array<{ partNumber: number; etag: string }>;
        const releaseWakeLock = await acquireUploadWakeLock();
        try {
          parts = await uploadPartsInParallel({
            partCount: init.partCount,
            concurrency: 3,
            signal: controller.signal,
            speedTracker,
            getPartByteLength: (pNum) => {
              const start = (pNum - 1) * init.partSize;
              const end = Math.min(start + init.partSize, file.size);
              return Math.max(0, end - start);
            },
            uploadPart: async (pNum, partSignal, onPartProgress) => {
              const partUrl = await ensurePartUrl(pNum);
              const start = (pNum - 1) * init.partSize;
              const end = Math.min(start + init.partSize, file.size);
              return uploadChunkWithProgress(
                partUrl,
                file.slice(start, end),
                onPartProgress,
                partSignal,
                {
                  refreshUrl: async () => {
                    const refreshed = await api.signMoreParts(init.videoId, [pNum]);
                    const nextUrl = refreshed.parts[0]?.url;
                    if (!nextUrl) throw new Error("Could not refresh upload URL.");
                    urlMap.set(pNum, nextUrl);
                    return nextUrl;
                  },
                  onRetry: (attempt, maxAttempts, reason) => {
                    updateItem(id, {
                      status: reason.includes("background")
                        ? "Paused (background)"
                        : `Retrying ${attempt}/${maxAttempts}`
                    });
                  }
                }
              );
            },
            onProgress: ({ loadedBytes, speedBps }) => {
              const pct = Math.min(100, Math.round((loadedBytes / file.size) * 100));
              updateItem(id, { pct, status: "Uploading", speedBps });
            }
          });
        } finally {
          releaseWakeLock();
          window.clearInterval(stallTimer);
        }

        // Never auto-abort after completeUpload has been sent; retry idempotently & poll
        completeSent = true;
        initializedVideoId = null;
        let finalStatus = "uploaded";
        let completeRes: Awaited<ReturnType<typeof api.completeUpload>> | null = null;
        let lastErr: unknown = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await waitForForegroundAndOnline(controller.signal);
            completeRes = await api.completeUpload(init.videoId, parts, clientProbe);
            break;
          } catch (compErr) {
            if (compErr instanceof DOMException && compErr.name === "AbortError") throw compErr;
            lastErr = compErr;
            if (attempt < 3) {
              updateItem(id, { status: `Finalizing (${attempt}/3)...` });
              await waitForForegroundAndOnline(controller.signal);
              await new Promise<void>((r) => setTimeout(r, 1000 * attempt));
            }
          }
        }
        if (completeRes) {
          finalStatus = completeRes.uploadStatus ?? "uploaded";
        } else {
          const check = await api.getVideo(init.videoId).catch(() => null);
          if (check?.video.uploadStatus === "uploaded" || check?.video.uploadStatus === "needs_probe") {
            finalStatus = check.video.uploadStatus;
          } else {
            throw lastErr ?? new Error("Upload completion could not be verified.");
          }
        }

        // Sync title edits made mid-upload and warn instead of swallowing failures (#22)
        const titleBeforeThumb = (items.find((it) => it.id === id)?.title ?? initTitle).trim();
        let lastSyncedTitle = initTitle;
        if (titleBeforeThumb && titleBeforeThumb !== initTitle) {
          try {
            await api.updateLibraryVideo(init.videoId, { title: titleBeforeThumb });
            lastSyncedTitle = titleBeforeThumb;
          } catch {
            safeNotify(`Could not save renamed title for "${file.name}" — rename it on the card.`, "info");
          }
        }

        if (localMedia.thumbBlob) {
          updateItem(id, { pct: 100, status: "Saving thumbnail..." });
          await uploadVideoThumbnailBlob(init.videoId, localMedia.thumbBlob, {
            requestCoverUpload: api.requestCoverUpload,
            confirmCoverUpload: api.confirmCoverUpload
          });
        }

        // Check again in case user edited the title while thumbnail was saving (#22)
        const finalTitle = (items.find((it) => it.id === id)?.title ?? lastSyncedTitle).trim();
        if (finalTitle && finalTitle !== lastSyncedTitle) {
          try {
            await api.updateLibraryVideo(init.videoId, { title: finalTitle });
          } catch {
            safeNotify(`Could not save renamed title for "${file.name}" — rename it on the card.`, "info");
          }
        }

        if (finalStatus === "needs_probe") {
          quarantined++;
          updateItem(id, { pct: 100, status: "Needs probe", state: "needs_probe", speedBps: 0 });
        } else {
          succeeded++;
          updateItem(id, { pct: 100, status: "Done", state: "done", speedBps: 0 });
        }
        safeRefresh();
      } catch (err) {
        if (initializedVideoId && !completeSent) {
          await api.abortUpload(initializedVideoId).catch(() => undefined);
        }
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          cancelled++;
          updateItem(id, { status: "Cancelled", state: "cancelled", speedBps: 0, error: null });
        } else {
          const message = err instanceof Error ? err.message : "Failed";
          failed++;
          updateItem(id, { status: message, state: "failed", speedBps: 0, error: message });
        }
      } finally {
        if (activeController === controller) {
          activeController = null;
          activeItemId = null;
        }
      }
    }

    const summaryParts: string[] = [];
    if (succeeded > 0) summaryParts.push(`${succeeded} ready`);
    if (quarantined > 0) summaryParts.push(`${quarantined} need probe`);
    if (failed > 0) summaryParts.push(`${failed} failed`);
    if (cancelled > 0) summaryParts.push(`${cancelled} cancelled`);
    if (failed > 0 && succeeded === 0 && quarantined === 0) {
      safeNotify(`Bulk upload failed for ${failed} file(s).`, "error");
    } else if (quarantined > 0 || failed > 0 || cancelled > 0) {
      safeNotify(`Bulk upload finished: ${summaryParts.join(", ")}.`, "info");
    } else if (succeeded > 0) {
      safeNotify(`Bulk upload complete (${succeeded} file(s)).`, "success");
    }
    safeRefresh();
  } finally {
    workerRunning = false;
    if (items.some((it) => it.state === "queued")) {
      void processBulkQueue();
    }
  }
}
