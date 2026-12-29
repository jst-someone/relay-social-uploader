import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FolderPlus,
  Folder,
  Search,
  UploadCloud,
  Pin,
  PinOff,
  Trash2,
  HardDrive,
  Film,
  ArrowUpRight,
  CopyCheck,
  Download,
  Pencil,
  Check,
  X
} from "lucide-react";
import type { FolderDTO, Platform, PlatformPostDTO, VideoDTO } from "../../shared/types";
import {
  formatAccountCompactLabel,
  formatAccountShortChip,
  formatBytes,
  formatDuration
} from "../../shared/validation";
import { api, computeFileSha256, uploadChunkWithProgress } from "../api";
import { RollingSpeedTracker, uploadPartsInParallel } from "../uploadPool";
import {
  deriveCleanVideoTitle,
  inferVideoMime,
  isNumericOnlyFilename,
  readLocalVideoMetadataAndThumb,
  uploadVideoThumbnailBlob
} from "../videoThumb";
import { PlatformIcon } from "../components/Icons";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../components/Toast";

const PLATFORM_ORDER: Platform[] = ["youtube", "instagram", "facebook", "tiktok"];
const MAX_VISIBLE_POST_BADGES = 3;

interface SummarizedPost {
  key: string;
  latest: PlatformPostDTO;
  count: number;
}

function summarizeVideoPosts(posts: PlatformPostDTO[]): SummarizedPost[] {
  const byTarget = new Map<string, SummarizedPost>();
  for (const post of posts) {
    const key = post.socialAccountId || post.platform;
    const postTs = Date.parse(post.publishedAt || post.createdAt || "") || 0;
    const existing = byTarget.get(key);
    if (!existing) {
      byTarget.set(key, { key, latest: post, count: 1 });
    } else {
      const existingTs = Date.parse(existing.latest.publishedAt || existing.latest.createdAt || "") || 0;
      existing.count += 1;
      if (postTs >= existingTs) {
        existing.latest = post;
      }
    }
  }
  const severity = (status: PlatformPostDTO["status"]) => {
    if (status === "needs_check" || status === "failed") return 0;
    if (status === "uploading" || status === "processing" || status === "queued" || status === "scheduled") return 1;
    return 2;
  };
  return Array.from(byTarget.values()).sort((a, b) => {
    const sa = severity(a.latest.status);
    const sb = severity(b.latest.status);
    if (sa !== sb) return sa - sb;
    const ai = PLATFORM_ORDER.indexOf(a.latest.platform);
    const bi = PLATFORM_ORDER.indexOf(b.latest.platform);
    if (ai !== bi) return ai - bi;
    return (a.latest.accountName || "").localeCompare(b.latest.accountName || "");
  });
}

export function LibraryPage({
  onOpenVideo,
  onReuseVideo
}: {
  onOpenVideo: (videoId: string) => void;
  onReuseVideo: (videoId: string) => void;
}) {
  const { notify } = useToast();
  const bulkInputRef = useRef<HTMLInputElement>(null);

  const [folders, setFolders] = useState<FolderDTO[]>([]);
  const [videos, setVideos] = useState<VideoDTO[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [limit, setLimit] = useState(200);
  const [storage, setStorage] = useState<{
    usedBytes: number;
    keptBytes: number;
    activeVideos: number;
    incompleteCount: number;
    incompleteBytes: number;
    budgetGb: number;
    autoCleanupEnabled: boolean;
    autoCleanupDays: number;
  } | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "unpublished" | "published">("all");
  const [search, setSearch] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  type BulkQueueItem = {
    id: string;
    file: File;
    name: string;
    title: string;
    isNumericName: boolean;
    targetFolder: string | null;
    pct: number;
    status: string;
    speedBps?: number;
  };
  const [bulkQueue, setBulkQueue] = useState<BulkQueueItem[]>([]);
  const bulkQueueRef = useRef<BulkQueueItem[]>([]);
  const bulkWorkerRunningRef = useRef(false);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [cleaningIncomplete, setCleaningIncomplete] = useState(false);
  const [editingVideoId, setEditingVideoId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [savingTitleId, setSavingTitleId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadSeqRef = useRef(0);

  const load = useCallback(async (targetLimit = limit) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const [fRes, vRes, sRes] = await Promise.all([
        api.listFolders(),
        api.listVideos(targetLimit, undefined, true),
        api.getStorageStats()
      ]);
      if (loadSeqRef.current !== seq) return;
      setFolders(fRes.folders);
      setVideos(vRes.videos);
      setHasMore(Boolean(vRes.hasMore));
      setStorage(sRes);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      notify(err instanceof Error ? err.message : "Failed to load media library.", "error");
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [notify, limit]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleDeleteVideo = async (video: VideoDTO) => {
    const label = video.title || video.originalFilename;
    if (!confirm(`Delete "${label}" from the library and Backblaze B2? Any post history for this video will also be removed.`)) {
      return;
    }
    setDeletingId(video.id);
    try {
      const res = await api.deleteVideo(video.id);
      notify(
        res.b2Deleted ? `Deleted "${label}" from library and Backblaze B2.` : `Deleted "${label}" from library.`,
        "success"
      );
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to delete video.", "error");
      await load();
    } finally {
      setDeletingId(null);
    }
  };

  const handleDownloadVideo = async (video: VideoDTO) => {
    setDownloadingId(video.id);
    try {
      const res = await api.getVideoDownloadUrl(video.id);
      const a = document.createElement("a");
      a.href = res.url;
      a.download = res.filename;
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      notify(`Starting download for "${res.filename}".`, "info");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to start download.", "error");
    } finally {
      setDownloadingId(null);
    }
  };

  const handleSaveRename = async (video: VideoDTO) => {
    const nextTitle = editingTitle.trim();
    if (!nextTitle) {
      notify("Video name cannot be empty.", "error");
      return;
    }
    setSavingTitleId(video.id);
    try {
      await api.updateLibraryVideo(video.id, { title: nextTitle });
      setVideos((prev) => prev.map((item) => (item.id === video.id ? { ...item, title: nextTitle } : item)));
      setEditingVideoId(null);
      setEditingTitle("");
      notify("Video renamed.", "success");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to rename video.", "error");
    } finally {
      setSavingTitleId(null);
    }
  };

  const handleCleanupIncomplete = async () => {
    const count = storage?.incompleteCount ?? 0;
    if (count <= 0) return;
    if (
      !confirm(
        `Check ${count} incomplete/failed upload(s)? Any file that already finished storing in Backblaze B2 will be restored to your library (as "Needs probe"); unfinished ones will be aborted and removed. Make sure no upload is currently running.`
      )
    ) {
      return;
    }
    setCleaningIncomplete(true);
    try {
      const res = await api.cleanupIncompleteUploads();
      const parts: string[] = [];
      if (res.recovered > 0) parts.push(`${res.recovered} restored`);
      if (res.removed > 0) parts.push(`${res.removed} removed`);
      if (res.skipped > 0) parts.push(`${res.skipped} skipped`);
      notify(
        parts.length > 0 ? `Cleanup complete: ${parts.join(", ")}.` : "No incomplete uploads needed cleanup.",
        res.skipped > 0 && res.recovered === 0 && res.removed === 0 ? "info" : "success"
      );
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to clean up incomplete uploads.", "error");
    } finally {
      setCleaningIncomplete(false);
    }
  };

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return;
    try {
      await api.createFolder({ name: newFolderName.trim() });
      setNewFolderName("");
      notify("Folder created.", "success");
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to create folder.", "error");
    }
  };

  const updateBulkItem = (id: string, patch: Partial<BulkQueueItem>) => {
    bulkQueueRef.current = bulkQueueRef.current.map((it) => (it.id === id ? { ...it, ...patch } : it));
    setBulkQueue(bulkQueueRef.current);
  };

  const handleBulkTitleChange = (id: string, nextTitle: string) => {
    updateBulkItem(id, { title: nextTitle });
  };

  const dismissFinishedBulkItems = () => {
    const activeStatuses = new Set(["Queued", "Hashing...", "Uploading", "Saving thumbnail..."]);
    bulkQueueRef.current = bulkQueueRef.current.filter(
      (it) =>
        activeStatuses.has(it.status) ||
        it.status.startsWith("Retrying") ||
        it.status.startsWith("Finalizing")
    );
    setBulkQueue(bulkQueueRef.current);
  };

  const processBulkQueue = async () => {
    if (bulkWorkerRunningRef.current) return;
    bulkWorkerRunningRef.current = true;

    let succeeded = 0;
    let quarantined = 0;
    let failed = 0;

    try {
      while (true) {
        const nextItem = bulkQueueRef.current.find((it) => it.status === "Queued");
        if (!nextItem) break;

        const { id, file, targetFolder } = nextItem;
        let initializedVideoId: string | null = null;
        let completeSent = false;
        const mimeType = inferVideoMime(file) || "video/mp4";
        updateBulkItem(id, { status: "Hashing..." });

        try {
          const [hash, localMedia] = await Promise.all([
            computeFileSha256(file),
            readLocalVideoMetadataAndThumb(file, { captureThumb: true, maxWidth: 720, timeoutMs: 6000 })
          ]);
          const clientProbe = localMedia.probe;
          const dup = hash ? await api.checkDuplicates(hash) : { matches: [] };
          if (dup.matches.length > 0) {
            notify(`Note: "${file.name}" matches an existing file (${dup.matches[0].title}).`, "info");
          }

          // Read latest title in case user renamed this item while it was queued/hashing
          const latestBeforeInit = bulkQueueRef.current.find((it) => it.id === id);
          const initTitle = (latestBeforeInit?.title ?? nextItem.title).trim() || deriveCleanVideoTitle(file.name);

          const init = await api.initUpload(file.name, file.size, mimeType, {
            folderId: targetFolder,
            fileHash: hash,
            title: initTitle
          });
          initializedVideoId = init.videoId;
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
            const cur = bulkQueueRef.current.find((it) => it.id === id);
            if (cur && cur.status.startsWith("Uploading") && cur.speedBps !== currentSpeed) {
              updateBulkItem(id, { speedBps: currentSpeed });
            }
          }, 1000);

          let parts: Array<{ partNumber: number; etag: string }>;
          try {
            parts = await uploadPartsInParallel({
              partCount: init.partCount,
              concurrency: 3,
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
                    onRetry: (attempt, maxAttempts) => {
                      updateBulkItem(id, { status: `Retrying ${attempt}/${maxAttempts}` });
                    }
                  }
                );
              },
              onProgress: ({ loadedBytes, speedBps }) => {
                const pct = Math.min(100, Math.round((loadedBytes / file.size) * 100));
                updateBulkItem(id, { pct, status: "Uploading", speedBps });
              }
            });
          } finally {
            window.clearInterval(stallTimer);
          }

          // Never auto-abort after completeUpload has been sent; retry idempotently & poll (#7)
          completeSent = true;
          initializedVideoId = null;
          let finalStatus = "uploaded";
          let completeRes: Awaited<ReturnType<typeof api.completeUpload>> | null = null;
          let lastErr: unknown = null;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              completeRes = await api.completeUpload(init.videoId, parts, clientProbe);
              break;
            } catch (compErr) {
              lastErr = compErr;
              if (attempt < 3) {
                updateBulkItem(id, { status: `Finalizing (${attempt}/3)...` });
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

          // If user edited the queued name after initUpload started, sync it now
          const latestAfter = bulkQueueRef.current.find((it) => it.id === id);
          const finalTitle = (latestAfter?.title ?? initTitle).trim();
          if (finalTitle && finalTitle !== initTitle) {
            await api.updateLibraryVideo(init.videoId, { title: finalTitle }).catch(() => undefined);
          }

          // Best-effort auto-captured frame thumbnail so Library always shows a real picture
          if (localMedia.thumbBlob) {
            updateBulkItem(id, { pct: 100, status: "Saving thumbnail..." });
            await uploadVideoThumbnailBlob(init.videoId, localMedia.thumbBlob, {
              requestCoverUpload: api.requestCoverUpload,
              confirmCoverUpload: api.confirmCoverUpload
            });
          }

          if (finalStatus === "needs_probe") {
            quarantined++;
            updateBulkItem(id, { pct: 100, status: "Needs probe", speedBps: 0 });
          } else {
            succeeded++;
            updateBulkItem(id, { pct: 100, status: "Done", speedBps: 0 });
          }
          await load();
        } catch (err) {
          if (initializedVideoId && !completeSent) {
            await api.abortUpload(initializedVideoId).catch(() => undefined);
          }
          failed++;
          updateBulkItem(id, {
            status: err instanceof Error ? err.message : "Failed",
            speedBps: 0
          });
        }
      }

      const summaryParts: string[] = [];
      if (succeeded > 0) summaryParts.push(`${succeeded} ready`);
      if (quarantined > 0) summaryParts.push(`${quarantined} need probe`);
      if (failed > 0) summaryParts.push(`${failed} failed`);
      if (failed > 0 && succeeded === 0 && quarantined === 0) {
        notify(`Bulk upload failed for all ${failed} file(s).`, "error");
      } else if (quarantined > 0 || failed > 0) {
        notify(`Bulk upload finished: ${summaryParts.join(", ")}.`, "info");
      } else if (succeeded > 0) {
        notify(`Bulk upload complete (${succeeded} file(s)).`, "success");
      }
      await load();
    } finally {
      bulkWorkerRunningRef.current = false;
      // Handle rare race where another file was appended right as the loop exited
      if (bulkQueueRef.current.some((it) => it.status === "Queued")) {
        void processBulkQueue();
      }
    }
  };

  const handleBulkUpload = (files: FileList) => {
    const arr = Array.from(files).filter((f) => Boolean(inferVideoMime(f)));
    if (arr.length === 0) {
      notify("No supported video files selected.", "error");
      return;
    }

    const targetFolder = selectedFolder === "all" || selectedFolder === "unfiled" ? null : selectedFolder;
    const newItems: BulkQueueItem[] = arr.map((f, idx) => ({
      id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
      file: f,
      name: f.name,
      title: deriveCleanVideoTitle(f.name) || f.name,
      isNumericName: isNumericOnlyFilename(f.name),
      targetFolder,
      pct: 0,
      status: "Queued"
    }));

    const wasRunning = bulkWorkerRunningRef.current;
    bulkQueueRef.current = [...bulkQueueRef.current, ...newItems];
    setBulkQueue(bulkQueueRef.current);

    if (wasRunning) {
      notify(
        `Added ${newItems.length} video${newItems.length === 1 ? "" : "s"} to the upload queue. Previous uploads will finish first.`,
        "info"
      );
    } else if (newItems.some((it) => it.isNumericName)) {
      notify(
        "Tip: your phone sent numeric file IDs. You can rename each video in the queue or after upload.",
        "info"
      );
    }

    void processBulkQueue();
  };

  const hashCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const v of videos) {
      if (v.fileHash) map.set(v.fileHash, (map.get(v.fileHash) ?? 0) + 1);
    }
    return map;
  }, [videos]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return videos.filter((v) => {
      if (selectedFolder === "unfiled" && v.folderId !== null) return false;
      if (selectedFolder !== "all" && selectedFolder !== "unfiled" && v.folderId !== selectedFolder) return false;
      const isPublished = v.posts.some((p) => p.status === "published" || p.status === "draft_sent");
      if (statusFilter === "published" && !isPublished) return false;
      if (statusFilter === "unpublished" && isPublished) return false;
      if (q) {
        const hay = `${v.title ?? ""} ${v.originalFilename} ${v.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [videos, selectedFolder, statusFilter, search]);

  const budgetBytes = (storage?.budgetGb ?? 10) * 1024 * 1024 * 1024;
  const usedPct = storage ? Math.min(100, Math.round((storage.usedBytes / budgetBytes) * 100)) : 0;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Media Library</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Organize videos in library folders, bulk upload to Backblaze B2, protect files with Keep, and feed automation rules.
          </p>
        </div>
        <div className="flex flex-col items-start sm:items-end gap-1">
          <input
            ref={bulkInputRef}
            type="file"
            multiple
            accept="video/*,.mp4,.mov,.webm,.m4v,.mkv"
            className="hidden"
            onChange={(e) => {
              if (e.target.files) handleBulkUpload(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => bulkInputRef.current?.click()}
            className="studio-btn-primary text-xs"
          >
            <UploadCloud className="h-4 w-4" />
            Bulk upload videos
          </button>
          <span className="text-[10px] text-ink-muted">
            On Android, pick from Files instead of Photos to keep original filenames.
          </span>
        </div>
      </div>

      {/* Storage Monitor Bar */}
      {storage && (
        <div className="studio-card p-4 flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="flex items-center gap-2.5 shrink-0">
            <HardDrive className="h-4 w-4 text-ink-secondary" />
            <span className="text-xs font-medium text-ink">B2 Storage Budget</span>
          </div>
          <div className="flex-1 space-y-1">
            <div className="h-2 w-full rounded-full bg-surface-muted overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${usedPct > 85 ? "bg-rose-500" : usedPct > 65 ? "bg-amber-500" : "bg-accent"}`}
                style={{ width: `${Math.max(usedPct, storage.usedBytes > 0 ? 2 : 0)}%` }}
              />
            </div>
            <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] text-ink-muted">
              <span>
                {formatBytes(storage.usedBytes)} / {storage.budgetGb} GB ({storage.activeVideos}{" "}
                {storage.activeVideos === 1 ? "active file" : "active files"})
              </span>
              <span>
                Keep: {formatBytes(storage.keptBytes)} · Auto-cleanup:{" "}
                {storage.autoCleanupEnabled ? `ON (${storage.autoCleanupDays}d)` : "OFF"}
              </span>
            </div>
            {storage.incompleteCount > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 text-[11px] text-amber-400">
                <span>
                  {storage.incompleteCount} incomplete/failed{" "}
                  {storage.incompleteCount === 1 ? "upload" : "uploads"} ({formatBytes(storage.incompleteBytes)}) not
                  counted in library
                </span>
                <button
                  type="button"
                  disabled={cleaningIncomplete}
                  onClick={() => void handleCleanupIncomplete()}
                  className="studio-btn-secondary py-0.5 px-2 text-[10px] shrink-0 disabled:opacity-50"
                >
                  {cleaningIncomplete ? "Checking..." : "Recover / Clean up"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Bulk upload progress */}
      {bulkQueue.length > 0 && (
        <div className="studio-card p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-ink">
              Bulk upload queue ({bulkQueue.length})
            </p>
            <button
              type="button"
              onClick={dismissFinishedBulkItems}
              className="studio-btn-ghost py-0.5 px-2 text-xs"
            >
              Clear finished
            </button>
          </div>
          {bulkQueue.map((item) => {
            const canEditName =
              item.status !== "Done" && item.status !== "Needs probe";
            return (
              <div key={item.id} className="flex flex-wrap sm:flex-nowrap items-center gap-2.5 text-xs">
                <div className="flex-1 min-w-[140px]">
                  {canEditName ? (
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="text"
                        value={item.title}
                        maxLength={255}
                        onChange={(e) => handleBulkTitleChange(item.id, e.target.value)}
                        placeholder={item.isNumericName ? "Name this video (phone sent numeric ID)" : "Video name"}
                        aria-label={`Name for ${item.name}`}
                        className={`studio-input py-0.5 px-2 text-xs flex-1 min-w-0 ${
                          item.isNumericName && isNumericOnlyFilename(`${item.title}.mp4`)
                            ? "border-amber-500/50"
                            : ""
                        }`}
                      />
                    </div>
                  ) : (
                    <span className="truncate block text-ink">{item.title || item.name}</span>
                  )}
                </div>
                <div className="w-24 sm:w-28 h-1.5 rounded-full bg-surface-muted overflow-hidden shrink-0">
                  <div className="h-full bg-accent" style={{ width: `${item.pct}%` }} />
                </div>
                <span className="font-mono text-[11px] text-ink-muted shrink-0">
                  {item.status === "Uploading"
                    ? `${item.pct}% · ${item.speedBps && item.speedBps > 0 ? `${formatBytes(item.speedBps)}/s` : "—"}`
                    : item.status}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12 items-start">
        {/* Folders sidebar (horizontal pill scroller on phones/tablets) */}
        <div className="lg:col-span-3 studio-card p-3.5 space-y-3 min-w-0">
          <p className="text-xs font-semibold text-ink px-1">Folders</p>
          <div className="flex lg:flex-col gap-1.5 lg:gap-0.5 overflow-x-auto no-scrollbar pb-0.5 lg:pb-0">
            <button
              type="button"
              onClick={() => setSelectedFolder("all")}
              className={`flex shrink-0 lg:w-full items-center justify-between gap-2 rounded-lg px-3 lg:px-2.5 py-2 lg:py-1.5 text-xs font-medium whitespace-nowrap ${
                selectedFolder === "all" ? "bg-surface-muted text-ink" : "text-ink-secondary hover:bg-surface-muted"
              }`}
            >
              <span>All videos</span>
              <span className="font-mono text-[10px] text-ink-muted">{videos.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("unfiled")}
              className={`flex shrink-0 lg:w-full items-center justify-between gap-2 rounded-lg px-3 lg:px-2.5 py-2 lg:py-1.5 text-xs font-medium whitespace-nowrap ${
                selectedFolder === "unfiled" ? "bg-surface-muted text-ink" : "text-ink-secondary hover:bg-surface-muted"
              }`}
            >
              <span>Unfiled</span>
              <span className="font-mono text-[10px] text-ink-muted">
                {videos.filter((v) => !v.folderId).length}
              </span>
            </button>
            {folders.map((f) => (
              <div key={f.id} className="group flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSelectedFolder(f.id)}
                  className={`flex flex-1 min-w-0 items-center justify-between gap-2 rounded-lg px-3 lg:px-2.5 py-2 lg:py-1.5 text-xs font-medium whitespace-nowrap ${
                    selectedFolder === f.id ? "bg-surface-muted text-ink" : "text-ink-secondary hover:bg-surface-muted"
                  }`}
                >
                  <span className="inline-flex items-center gap-2 truncate">
                    <Folder className="h-3.5 w-3.5 shrink-0" style={{ color: f.color }} />
                    <span className="truncate">{f.name}</span>
                  </span>
                  <span className="font-mono text-[10px] text-ink-muted">{f.videoCount}</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!confirm(`Delete folder "${f.name}"? Videos will move to Unfiled.`)) return;
                    await api.deleteFolder(f.id);
                    if (selectedFolder === f.id) setSelectedFolder("all");
                    await load();
                  }}
                  className="inline-flex opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100 focus:opacity-100 p-1 text-ink-muted hover:text-rose-400 shrink-0"
                  aria-label={`Delete folder ${f.name}`}
                  title="Delete folder"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>

          <div className="pt-2 border-t border-border flex gap-1.5">
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreateFolder();
              }}
              placeholder="New folder..."
              className="studio-input py-1.5 text-xs"
            />
            <button type="button" onClick={handleCreateFolder} className="studio-btn-secondary p-1.5" title="Create folder">
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Video Grid */}
        <div className="min-w-0 lg:col-span-9 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search title, filename, or tags..."
                className="studio-input pl-9"
              />
            </div>
            <div className="flex gap-1 rounded-lg border border-border bg-surface p-1">
              {(["all", "unpublished", "published"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setStatusFilter(k)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize ${
                    statusFilter === k ? "bg-accent text-accent-ink" : "text-ink-secondary hover:bg-surface-muted"
                  }`}
                >
                  {k}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="studio-card p-12 text-center text-sm text-ink-muted">Loading library...</div>
          ) : filtered.length === 0 ? (
            <div className="studio-card p-12 text-center space-y-2">
              <Film className="mx-auto h-8 w-8 text-ink-muted" />
              <p className="text-sm font-medium text-ink">No videos here yet</p>
              <p className="text-xs text-ink-muted">Use Bulk upload above or upload from New upload.</p>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {filtered.map((v) => {
                const isDup = v.fileHash ? (hashCounts.get(v.fileHash) ?? 0) > 1 : false;
                const summarized = summarizeVideoPosts(v.posts);
                const visiblePosts = summarized.slice(0, MAX_VISIBLE_POST_BADGES);
                const hiddenPostCount = Math.max(0, summarized.length - visiblePosts.length);
                return (
                  <div key={v.id} className="studio-card p-3.5 flex flex-col gap-3 min-w-0 overflow-hidden">
                    <div className="flex gap-3 min-w-0">
                      <div className="relative h-20 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-surface-muted flex items-center justify-center">
                        {v.coverUrl && !failedThumbIds[v.id] ? (
                          <img
                            src={v.coverUrl}
                            alt=""
                            loading="lazy"
                            onError={() =>
                              setFailedThumbIds((prev) => ({ ...prev, [v.id]: true }))
                            }
                            className="h-full w-full object-cover"
                          />
                        ) : v.downloadUrl && !failedThumbIds[v.id] ? (
                          <video
                            src={`${v.downloadUrl}#t=0.5`}
                            muted
                            playsInline
                            preload="metadata"
                            aria-hidden="true"
                            onError={() =>
                              setFailedThumbIds((prev) => ({ ...prev, [v.id]: true }))
                            }
                            className="h-full w-full object-cover pointer-events-none"
                          />
                        ) : (
                          <Film className="h-5 w-5 text-ink-muted" />
                        )}
                        <span className="absolute bottom-0.5 right-0.5 rounded bg-black/75 px-1 font-mono text-[9px] text-white">
                          {formatDuration(v.durationSec)}
                        </span>
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        {editingVideoId === v.id ? (
                          <div className="flex items-center gap-1 min-w-0">
                            <input
                              type="text"
                              value={editingTitle}
                              autoFocus
                              maxLength={255}
                              disabled={savingTitleId === v.id}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void handleSaveRename(v);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setEditingVideoId(null);
                                  setEditingTitle("");
                                }
                              }}
                              aria-label="New video name"
                              className="studio-input py-0.5 px-1.5 text-xs flex-1 min-w-0"
                            />
                            <button
                              type="button"
                              disabled={savingTitleId === v.id}
                              onClick={() => void handleSaveRename(v)}
                              className="studio-btn-ghost p-1 text-emerald-500 hover:bg-emerald-500/10 shrink-0 disabled:opacity-50"
                              aria-label="Save video name"
                              title="Save name"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={savingTitleId === v.id}
                              onClick={() => {
                                setEditingVideoId(null);
                                setEditingTitle("");
                              }}
                              className="studio-btn-ghost p-1 shrink-0 disabled:opacity-50"
                              aria-label="Cancel rename"
                              title="Cancel"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1 min-w-0">
                            <p className="truncate text-xs font-semibold text-ink flex-1 min-w-0">
                              {v.title || v.originalFilename}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingVideoId(v.id);
                                setEditingTitle(v.title || v.originalFilename);
                              }}
                              className="studio-btn-ghost p-1 shrink-0 text-ink-muted hover:text-ink"
                              aria-label={`Rename ${v.title || v.originalFilename}`}
                              title="Rename video"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                        <p className="font-mono text-[10px] text-ink-muted truncate">
                          {formatBytes(v.sizeBytes)}
                          {v.width && v.height ? ` · ${v.width}×${v.height}` : ""}
                        </p>
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {v.keep && (
                            <span className="inline-flex items-center gap-0.5 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-500">
                              <Pin className="h-2.5 w-2.5" />
                              Keep
                            </span>
                          )}
                          {v.uploadStatus === "needs_probe" && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-400"
                              title={v.probeError || "Server video inspection incomplete; quarantined from publishing."}
                            >
                              Needs probe
                            </span>
                          )}
                          {v.uploadStatus === "delete_failed" && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-400"
                              title={v.probeError || "Backblaze B2 delete failed; click trash icon to retry."}
                            >
                              Delete failed
                            </span>
                          )}
                          {isDup && (
                            <span className="inline-flex items-center gap-0.5 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-400">
                              <CopyCheck className="h-2.5 w-2.5" />
                              Duplicate hash
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1 min-w-0">
                      {summarized.length === 0 ? (
                        <span className="text-[10px] text-ink-muted">Unpublished</span>
                      ) : (
                        <>
                          {visiblePosts.map(({ key, latest, count }) => {
                            const accountChip = formatAccountShortChip({
                              platform: latest.platform,
                              name: latest.accountName,
                              username: latest.accountUsername
                            });
                            const accountTitle = formatAccountCompactLabel({
                              platform: latest.platform,
                              name: latest.accountName,
                              username: latest.accountUsername
                            });
                            return (
                              <button
                                key={key}
                                type="button"
                                onClick={() => onOpenVideo(v.id)}
                                title={`${accountTitle}${count > 1 ? ` (${count} posts)` : ""}`}
                                className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-border bg-surface-elevated pl-1.5 pr-0.5 py-0.5 hover:border-border-strong transition-colors"
                              >
                                <PlatformIcon platform={latest.platform} className="h-3 w-3 shrink-0" />
                                <span className="max-w-[92px] truncate text-[10px] font-medium text-ink-secondary">
                                  {accountChip}
                                </span>
                                <StatusBadge status={latest.status} compact />
                                {count > 1 && (
                                  <span className="pr-1 font-mono text-[10px] text-ink-muted shrink-0">
                                    ×{count}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                          {hiddenPostCount > 0 && (
                            <button
                              type="button"
                              onClick={() => onOpenVideo(v.id)}
                              className="inline-flex items-center rounded-full border border-border bg-surface-muted px-2 py-0.5 font-mono text-[10px] font-medium text-ink-secondary hover:text-ink hover:border-border-strong transition-colors"
                              title={`View all ${v.posts.length} posts`}
                            >
                              +{hiddenPostCount} more
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 min-w-0 pt-2 border-t border-border">
                      <select
                        value={v.folderId ?? ""}
                        onChange={async (e) => {
                          await api.updateLibraryVideo(v.id, { folderId: e.target.value || null });
                          await load();
                        }}
                        className="studio-input py-1 px-2 text-[11px] flex-1 min-w-0"
                        title="Move to folder"
                      >
                        <option value="">Unfiled</option>
                        {folders.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.updateLibraryVideo(v.id, { keep: !v.keep });
                            notify(v.keep ? "Removed Keep protection." : "Marked Keep (never auto-cleaned).", "info");
                            await load();
                          } catch (err) {
                            notify(err instanceof Error ? err.message : "Failed to update Keep setting.", "error");
                          }
                        }}
                        className="studio-btn-ghost p-1.5"
                        title={v.keep ? "Unpin Keep" : "Keep forever (skip auto-cleanup)"}
                      >
                        {v.keep ? <PinOff className="h-3.5 w-3.5 text-emerald-500" /> : <Pin className="h-3.5 w-3.5" />}
                      </button>
                      {(v.posts.length > 0 || v.uploadStatus === "uploaded") && (
                        <button
                          type="button"
                          onClick={() => (v.posts.length > 0 ? onOpenVideo(v.id) : onReuseVideo(v.id))}
                          className="studio-btn-secondary py-1 px-2 text-[11px]"
                          title={v.posts.length > 0 ? "View status" : "Publish"}
                        >
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      )}
                      {v.uploadStatus === "needs_probe" && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const r = await api.reprobeVideo(v.id);
                              notify(
                                r.uploadStatus === "uploaded"
                                  ? "Video inspected and ready to publish."
                                  : `Still needs probe: ${r.probeError || "inspection incomplete"}`,
                                r.uploadStatus === "uploaded" ? "success" : "info"
                              );
                              await load();
                            } catch (err) {
                              notify(err instanceof Error ? err.message : "Re-probe failed.", "error");
                            }
                          }}
                          className="studio-btn-secondary py-1 px-2 text-[10px] shrink-0"
                        >
                          Re-probe
                        </button>
                      )}
                      {v.uploadStatus === "delete_failed" && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await api.restoreVideo(v.id);
                              notify("Video restored to ready state.", "success");
                              await load();
                            } catch (err) {
                              notify(err instanceof Error ? err.message : "Restore failed.", "error");
                            }
                          }}
                          className="studio-btn-secondary py-1 px-2 text-[10px] shrink-0"
                        >
                          Restore
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={
                          downloadingId === v.id ||
                          v.uploadStatus === "uploading" ||
                          v.uploadStatus === "deleted"
                        }
                        onClick={() => void handleDownloadVideo(v)}
                        className="studio-btn-ghost p-1.5 text-ink-secondary hover:text-ink disabled:opacity-50"
                        aria-label={`Download ${v.title || v.originalFilename}`}
                        title="Download video"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={deletingId === v.id}
                        onClick={() => void handleDeleteVideo(v)}
                        className="studio-btn-ghost p-1.5 text-rose-500 hover:bg-rose-500/10 disabled:opacity-50"
                        aria-label={`Delete ${v.title || v.originalFilename}`}
                        title={v.uploadStatus === "delete_failed" ? "Retry delete" : "Delete video"}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {!loading && hasMore && limit < 500 && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => {
                  const next = Math.min(500, limit + 100);
                  setLimit(next);
                }}
                className="studio-btn-secondary text-xs"
              >
                Load more ({videos.length} loaded)
              </button>
            </div>
          )}
          {!loading && hasMore && limit >= 500 && (
            <p className="pt-2 text-center text-xs text-ink-muted">
              Showing the latest 500 videos. Filter by folder to find older uploads.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
