import type {
  AnalyticsSummaryDTO,
  AppLogDTO,
  AppSettingsDTO,
  AutomationRuleDTO,
  CalendarPostDTO,
  ConfigStatusDTO,
  FolderDTO,
  NotificationDTO,
  PendingFacebookPage,
  Platform,
  PublishPayload,
  ScheduleSlotDTO,
  SocialAccountDTO,
  TemplateDTO,
  ValidationMap,
  VideoDTO,
  VideoProbeInfo
} from "../shared/types";

export class ApiError extends Error {
  status: number;
  errors?: string[];
  constructor(status: number, message: string, errors?: string[]) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

const DEFAULT_API_TIMEOUT_MS = 45_000;

async function request<T>(url: string, init?: RequestInit, timeoutMs = DEFAULT_API_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const parentSignal = init?.signal;
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, "TimeoutError"));
  }, timeoutMs);

  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      credentials: "include",
      ...init,
      signal: controller.signal,
      headers: {
        ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
        ...(init?.headers ?? {})
      }
    });
    text = await res.text();
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new ApiError(0, "Request timed out. Please check your connection and try again.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof data.error === "string" ? data.error : `Request failed (${res.status})`,
      Array.isArray(data.errors) ? (data.errors as string[]) : undefined
    );
  }
  return data as T;
}

export const api = {
  getSession: () => request<{ authenticated: true } & ConfigStatusDTO>("/api/auth/me"),
  getConfig: () => request<ConfigStatusDTO>("/api/auth/config"),
  login: (email: string, password: string) =>
    request<{ ok: boolean; email: string; expiresAt: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password })
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  getAccounts: () => request<{ accounts: SocialAccountDTO[] }>("/api/accounts"),
  updateAccountDefaultAi: (id: string, defaultAiGenerated: boolean) =>
    request<{ ok: boolean }>(`/api/accounts/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ defaultAiGenerated })
    }),
  testAccount: (id: string) =>
    request<{
      ok: boolean;
      detail?: string;
      quotaNote?: string | null;
      lastVerifiedAt?: string;
      error?: string;
      needsReconnect?: boolean;
    }>(`/api/accounts/${id}/test`, { method: "POST" }),
  disconnectAccount: (id: string, confirmHistoryDelete = false) =>
    request<{ ok: boolean; warning?: string }>(
      `/api/accounts/${id}/disconnect${confirmHistoryDelete ? "?confirmHistoryDelete=1" : ""}`,
      { method: "POST" }
    ),
  getPendingFacebookPages: (selectionId: string) =>
    request<{ pages: PendingFacebookPage[] }>(`/api/oauth/facebook/pending/${selectionId}`),
  selectFacebookPage: (selectionId: string, pageId: string) =>
    request<{ ok: boolean }>("/api/oauth/facebook/select-page", {
      method: "POST",
      body: JSON.stringify({ selectionId, pageId })
    }),
  getPendingInstagramAccounts: (selectionId: string) =>
    request<{ accounts: Array<{ id: string; name: string; username: string | null; avatarUrl: string | null }> }>(
      `/api/oauth/instagram/pending/${selectionId}`
    ),
  selectInstagramAccount: (selectionId: string, accountId: string) =>
    request<{ ok: boolean }>("/api/oauth/instagram/select-account", {
      method: "POST",
      body: JSON.stringify({ selectionId, accountId })
    }),
  cancelPendingSelection: (selectionId: string) =>
    request<{ ok: boolean }>(`/api/oauth/pending/${encodeURIComponent(selectionId)}`, {
      method: "DELETE"
    }),

  initUpload: (
    filename: string,
    sizeBytes: number,
    mimeType: string,
    extra?: { folderId?: string | null; tags?: string[]; fileHash?: string | null; keep?: boolean; title?: string | null; defaultCaption?: string | null }
  ) =>
    request<{
      videoId: string;
      storageKey: string;
      uploadId: string;
      partSize: number;
      partCount: number;
      parts: Array<{ partNumber: number; url: string }>;
    }>("/api/uploads", {
      method: "POST",
      body: JSON.stringify({ filename, sizeBytes, mimeType, ...(extra ?? {}) })
    }),
  signMoreParts: (videoId: string, partNumbers: number[]) =>
    request<{ parts: Array<{ partNumber: number; url: string }> }>(`/api/uploads/${videoId}/parts`, {
      method: "POST",
      body: JSON.stringify({ partNumbers })
    }),
  completeUpload: (
    videoId: string,
    parts: Array<{ partNumber: number; etag: string }>,
    clientProbe?: {
      durationSec?: number | null;
      width?: number | null;
      height?: number | null;
    }
  ) =>
    request<{
      ok: boolean;
      videoId: string;
      uploadStatus?: string;
      probe: VideoProbeInfo;
      probeError: string | null;
      validation: ValidationMap;
    }>(`/api/uploads/${videoId}/complete`, {
      method: "POST",
      body: JSON.stringify({ parts, ...(clientProbe ? { clientProbe } : {}) })
    }),
  reprobeVideo: (videoId: string) =>
    request<{
      ok: boolean;
      videoId: string;
      uploadStatus: string;
      probe: VideoProbeInfo;
      probeError: string | null;
      validation: ValidationMap;
    }>(`/api/uploads/${videoId}/reprobe`, { method: "POST" }),
  abortUpload: (videoId: string) =>
    request<{ ok: boolean }>(`/api/uploads/${videoId}/abort`, { method: "POST" }),
  requestCoverUpload: (videoId: string, contentType: string) =>
    request<{ coverKey: string; coverToken: string; uploadUrl: string }>(`/api/uploads/${videoId}/cover`, {
      method: "POST",
      body: JSON.stringify({ contentType })
    }),
  confirmCoverUpload: (videoId: string, coverKey: string, coverToken: string) =>
    request<{ ok: boolean; coverKey: string; sizeBytes: number }>(`/api/uploads/${videoId}/cover/confirm`, {
      method: "POST",
      body: JSON.stringify({ coverKey, coverToken })
    }),
  clearCover: (videoId: string) =>
    request<{ ok: boolean }>(`/api/uploads/${videoId}/cover`, { method: "DELETE" }),

  listVideos: (limit = 100, folderId?: string, uploadedOnly = false) =>
    request<{ videos: VideoDTO[]; hasMore?: boolean }>(
      `/api/videos?limit=${limit}${folderId ? `&folderId=${encodeURIComponent(folderId)}` : ""}${uploadedOnly ? "&uploadedOnly=1" : ""}`
    ),
  getVideo: (videoId: string) => request<{ video: VideoDTO }>(`/api/videos/${videoId}`),
  publishVideo: (
    videoId: string,
    payload: PublishPayload & {
      title?: string;
      defaultCaption?: string;
      folderId?: string | null;
      tags?: string[];
      keep?: boolean;
      saveAsDraft?: boolean;
    }
  ) =>
    request<{
      ok: boolean;
      createdCount: number;
      results?: import("../shared/types").PublishTargetResult[];
      warnings?: string[];
    }>(`/api/videos/${videoId}/publish`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  deleteVideo: (videoId: string) =>
    request<{ ok: boolean; b2Deleted?: boolean }>(`/api/videos/${videoId}`, { method: "DELETE" }),
  restoreVideo: (videoId: string) =>
    request<{ ok: boolean; uploadStatus: string }>(`/api/videos/${videoId}/restore`, { method: "POST" }),
  getVideoDownloadUrl: (videoId: string) =>
    request<{ url: string; filename: string }>(`/api/library/videos/${videoId}/download`),

  retryPost: (postId: string, fresh = false) =>
    request<{ ok: boolean }>(`/api/posts/${postId}/retry`, {
      method: "POST",
      body: JSON.stringify({ fresh })
    }),
  resolvePost: (postId: string, status: "published" | "failed", publishedUrl?: string) =>
    request<{ ok: boolean }>(`/api/posts/${postId}/mark-resolved`, {
      method: "POST",
      body: JSON.stringify({ status, publishedUrl })
    }),

  // Calendar & Slots
  listCalendarPosts: (from?: string, to?: string) => {
    const qs = new URLSearchParams();
    if (from) qs.set("from", from);
    if (to) qs.set("to", to);
    return request<{ posts: CalendarPostDTO[]; hasMore?: boolean }>(`/api/calendar?${qs.toString()}`);
  },
  listDrafts: () => request<{ drafts: CalendarPostDTO[]; hasMore?: boolean }>("/api/calendar/drafts"),
  reschedulePost: (postId: string, scheduledFor: string | null) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}`, {
      method: "PATCH",
      body: JSON.stringify({ scheduledFor })
    }),
  updateCalendarPost: (
    postId: string,
    body: { scheduledFor?: string | null; metadata?: Record<string, unknown> }
  ) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}`, {
      method: "PATCH",
      body: JSON.stringify(body)
    }),
  deleteDraft: (postId: string) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}`, { method: "DELETE" }),
  publishNow: (postId: string) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}/publish-now`, { method: "POST" }),
  pausePost: (postId: string) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}/pause`, { method: "POST" }),
  resumePost: (postId: string) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}/resume`, { method: "POST" }),
  listSlots: () => request<{ slots: ScheduleSlotDTO[] }>("/api/calendar/slots"),
  createSlot: (slot: {
    label?: string | null;
    dayOfWeek: number | null;
    timeOfDay: string;
    timezone: string;
    platforms: Platform[];
  }) =>
    request<{ slot: ScheduleSlotDTO }>("/api/calendar/slots", {
      method: "POST",
      body: JSON.stringify(slot)
    }),
  deleteSlot: (id: string) =>
    request<{ ok: boolean }>(`/api/calendar/slots/${id}`, { method: "DELETE" }),
  getNextFreeSlot: () => request<{ nextSlotUtc: string | null }>("/api/calendar/next-slot"),

  // AI & Templates
  aiGenerate: (input: {
    task: "caption" | "title" | "description" | "hashtags" | "hooks" | "ideas" | "rewrite";
    platform: Platform | "all";
    topic: string;
    notes?: string;
    tone?: string;
    customPrompt?: string;
    existingText?: string;
  }) =>
    request<{ text: string; hashtags: string[]; model: string }>("/api/ai/generate", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  listTemplates: () => request<{ templates: TemplateDTO[] }>("/api/ai/templates"),
  createTemplate: (tpl: {
    name: string;
    kind: "caption" | "ai_prompt";
    platform: Platform | null;
    body: string;
    hashtags: string[];
  }) =>
    request<{ template: TemplateDTO }>("/api/ai/templates", {
      method: "POST",
      body: JSON.stringify(tpl)
    }),
  deleteTemplate: (id: string) =>
    request<{ ok: boolean }>(`/api/ai/templates/${id}`, { method: "DELETE" }),

  // Library & Storage
  listFolders: () => request<{ folders: FolderDTO[] }>("/api/library/folders"),
  createFolder: (folder: { name: string; description?: string; color?: string }) =>
    request<{ folder: FolderDTO }>("/api/library/folders", {
      method: "POST",
      body: JSON.stringify(folder)
    }),
  deleteFolder: (id: string) =>
    request<{ ok: boolean }>(`/api/library/folders/${id}`, { method: "DELETE" }),
  getStorageStats: () =>
    request<{
      usedBytes: number;
      keptBytes: number;
      activeVideos: number;
      incompleteCount: number;
      incompleteBytes: number;
      budgetGb: number;
      autoCleanupEnabled: boolean;
      autoCleanupDays: number;
      lastCleanupAt?: string | null;
    }>("/api/library/storage"),
  cleanupIncompleteUploads: () =>
    request<{ recovered: number; removed: number; skipped: number }>(
      "/api/library/incomplete-uploads/cleanup",
      { method: "POST" }
    ),
  checkDuplicates: (hash: string) =>
    request<{
      matches: Array<{ id: string; title: string; createdAt: string; postedAccountIds: string[] }>;
    }>(`/api/library/duplicates?hash=${encodeURIComponent(hash)}`),
  updateLibraryVideo: (
    videoId: string,
    patch: { folderId?: string | null; tags?: string[]; keep?: boolean; title?: string; defaultCaption?: string }
  ) =>
    request<{ ok: boolean }>(`/api/library/videos/${videoId}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),

  // Automation
  listAutomation: () =>
    request<{ globalPaused: boolean; rules: AutomationRuleDTO[] }>("/api/automation"),
  createAutomationRule: (rule: {
    name: string;
    folderId: string;
    accountIds: string[];
    templateId: string | null;
    useAi: boolean;
    allowUnreviewedAi: boolean;
    defaultAiGenerated: boolean;
    slotIds: string[];
  }) =>
    request<{ rule: AutomationRuleDTO }>("/api/automation", {
      method: "POST",
      body: JSON.stringify(rule)
    }),
  toggleAutomationRule: (id: string, paused: boolean) =>
    request<{ ok: boolean }>(`/api/automation/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ paused })
    }),
  updateAutomationRule: (
    id: string,
    patch: {
      name?: string;
      folderId?: string;
      accountIds?: string[];
      templateId?: string | null;
      useAi?: boolean;
      allowUnreviewedAi?: boolean;
      defaultAiGenerated?: boolean;
      slotIds?: string[];
      paused?: boolean;
    }
  ) =>
    request<{ ok: boolean }>(`/api/automation/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteAutomationRule: (id: string) =>
    request<{ ok: boolean }>(`/api/automation/${id}`, { method: "DELETE" }),
  setAutomationGlobalPause: (paused: boolean) =>
    request<{ ok: boolean; globalPaused: boolean }>("/api/automation/global-pause", {
      method: "POST",
      body: JSON.stringify({ paused })
    }),
  runAutomationNow: () =>
    request<{ ok: boolean; queued: number }>("/api/automation/run-now", { method: "POST" }),

  // Analytics
  getAnalyticsSummary: (period: "weekly" | "monthly") =>
    request<AnalyticsSummaryDTO>(`/api/analytics/summary?period=${period}`),
  collectAnalyticsNow: () =>
    request<{ ok: boolean; saved: number }>("/api/analytics/collect", { method: "POST" }),

  // Notifications
  listNotifications: () =>
    request<{ notifications: NotificationDTO[]; unreadCount: number }>("/api/notifications"),
  markNotificationRead: (id: string) =>
    request<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: "POST" }),
  markAllNotificationsRead: () =>
    request<{ ok: boolean }>("/api/notifications/read-all", { method: "POST" }),

  // Settings, Logs, Backup
  getSettings: () =>
    request<{
      settings: AppSettingsDTO;
      emailStatus?: import("../shared/types").EmailStatusDTO;
      lastCleanupAt?: string | null;
    }>("/api/settings"),
  updateSettings: (patch: Partial<AppSettingsDTO>) =>
    request<{ settings: AppSettingsDTO; emailStatus?: import("../shared/types").EmailStatusDTO }>(
      "/api/settings",
      {
        method: "PATCH",
        body: JSON.stringify(patch)
      }
    ),
  sendTestEmail: () =>
    request<{ ok: boolean; sentAt?: string; error?: string; emailStatus?: import("../shared/types").EmailStatusDTO }>(
      "/api/settings/test-email",
      { method: "POST" }
    ),
  getLogs: (limit = 100) => request<{ logs: AppLogDTO[] }>(`/api/settings/logs?limit=${limit}`),
  restoreBackup: (payload: Record<string, unknown>) =>
    request<{ ok: boolean; note?: string; restored?: Record<string, number | boolean> }>("/api/settings/restore", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  reencryptTokens: () =>
    request<{ ok: boolean; reencrypted: number; failed: number }>("/api/settings/reencrypt-tokens", {
      method: "POST"
    }),
  getTikTokCreatorInfo: (accountId: string) =>
    request<{
      privacyLevelOptions: string[];
      maxVideoPostDurationSec: number;
      commentDisabled: boolean;
      duetDisabled: boolean;
      stitchDisabled: boolean;
    }>(`/api/accounts/${accountId}/tiktok-creator-info`)
};

export interface UploadChunkOptions {
  maxAttempts?: number;
  idleTimeoutMs?: number;
  refreshUrl?: () => Promise<string>;
  onRetry?: (attempt: number, maxAttempts: number, reason: string) => void;
}

class RetryableUploadError extends Error {
  readonly refreshUrl: boolean;
  readonly pausedInBackground: boolean;
  constructor(message: string, refreshUrl = false, pausedInBackground = false) {
    super(message);
    this.name = "RetryableUploadError";
    this.refreshUrl = refreshUrl;
    this.pausedInBackground = pausedInBackground;
  }
}

export function isAppBackgroundedOrOffline(): boolean {
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return hidden || offline;
}

export function waitForForegroundAndOnline(signal?: AbortSignal): Promise<void> {
  if (!isAppBackgroundedOrOffline()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }
    const cleanup = () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", check);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", check);
        window.removeEventListener("focus", check);
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const check = () => {
      if (!isAppBackgroundedOrOffline()) {
        cleanup();
        resolve();
      }
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Upload aborted", "AbortError"));
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", check);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", check);
      window.addEventListener("focus", check);
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export async function acquireUploadWakeLock(): Promise<() => void> {
  try {
    const wl = (navigator as unknown as { wakeLock?: { request?: (t: string) => Promise<{ release?: () => Promise<void> }> } })
      ?.wakeLock;
    if (!wl?.request) return () => {};
    const sentinel = await wl.request("screen");
    return () => {
      void sentinel?.release?.().catch(() => undefined);
    };
  } catch {
    return () => {};
  }
}

function uploadChunkOnce(
  url: string,
  chunk: Blob,
  onProgress: (loadedBytes: number) => void,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbortSignal);
      }
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (etag: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(etag);
    };

    const resetIdleTimer = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        xhr.abort();
        const bg = isAppBackgroundedOrOffline();
        fail(
          new RetryableUploadError(
            bg ? "Upload paused while Chrome was in background." : "Upload stalled with no progress.",
            false,
            bg
          )
        );
      }, idleTimeoutMs);
    };

    const onAbortSignal = () => {
      xhr.abort();
      fail(new DOMException("Upload aborted", "AbortError"));
    };

    if (signal?.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }

    xhr.open("PUT", url);
    if (signal) {
      signal.addEventListener("abort", onAbortSignal, { once: true });
    }
    resetIdleTimer();

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.loaded >= evt.total) {
        // All bytes uploaded; give B2 extra time to commit and return ETag before aborting
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          xhr.abort();
          const bg = isAppBackgroundedOrOffline();
          fail(
            new RetryableUploadError(
              bg
                ? "Upload paused while Chrome was in background."
                : "Timed out waiting for Backblaze B2 confirmation response after uploading chunk.",
              false,
              bg
            )
          );
        }, Math.max(idleTimeoutMs, 120_000));
      } else {
        resetIdleTimer();
      }
      if (evt.lengthComputable) onProgress(evt.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag") || "";
        if (!etag) {
          fail(
            new Error(
              'Backblaze B2 did not expose the ETag header. In your B2 bucket CORS rules, include "exposeHeaders": ["ETag"].'
            )
          );
          return;
        }
        succeed(etag);
      } else if (xhr.status === 403) {
        fail(new RetryableUploadError("Part upload URL expired or was rejected (HTTP 403).", true));
      } else if (xhr.status === 429 || xhr.status >= 500) {
        fail(new RetryableUploadError(`Backblaze B2 temporarily returned HTTP ${xhr.status}.`));
      } else {
        fail(new Error(`Part upload failed with HTTP ${xhr.status}.`));
      }
    };
    xhr.onerror = () => {
      const bg = isAppBackgroundedOrOffline();
      fail(
        new RetryableUploadError(
          bg
            ? "Upload paused while Chrome was in background or offline."
            : "Network error while uploading video chunk to Backblaze B2.",
          false,
          bg
        )
      );
    };
    xhr.onabort = () => {
      if (signal?.aborted) {
        fail(new DOMException("Upload aborted", "AbortError"));
      }
    };
    xhr.send(chunk);
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Upload aborted", "AbortError"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function uploadChunkWithProgress(
  url: string,
  chunk: Blob,
  onProgress: (loadedBytes: number) => void,
  signal?: AbortSignal,
  options?: UploadChunkOptions
): Promise<string> {
  const maxAttempts = options?.maxAttempts ?? 6;
  const idleTimeoutMs = options?.idleTimeoutMs ?? 60_000;
  let currentUrl = url;
  let backgroundPauses = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await waitForForegroundAndOnline(signal);
      return await uploadChunkOnce(currentUrl, chunk, onProgress, signal, idleTimeoutMs);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      if (!(err instanceof RetryableUploadError)) {
        throw err;
      }

      const isBackgroundPause = err.pausedInBackground || isAppBackgroundedOrOffline();
      if (isBackgroundPause && backgroundPauses < 25) {
        backgroundPauses += 1;
        attempt -= 1; // Don't burn network retries while Chrome is minimized/offline
        onProgress(0);
        options?.onRetry?.(
          Math.max(1, attempt),
          maxAttempts,
          "Paused (Chrome in background) — will resume automatically"
        );
        await waitForForegroundAndOnline(signal);
        await sleepAbortable(800, signal);
        continue;
      }

      if (attempt >= maxAttempts) {
        throw new Error(
          `${err.message} Failed after ${maxAttempts} attempts — check your internet connection and verify Backblaze B2 CORS allows PUT from this site with "exposeHeaders": ["ETag"].`
        );
      }

      onProgress(0);
      const delayMs = Math.min(8000, 1000 * 2 ** (attempt - 1));
      options?.onRetry?.(attempt, maxAttempts, err.message);
      await sleepAbortable(delayMs, signal);

      if (err.refreshUrl && options?.refreshUrl) {
        try {
          currentUrl = await options.refreshUrl();
        } catch {
          // Keep existing signed URL if refresh fails and let next attempt try
        }
      }
    }
  }
  throw new Error("Backblaze B2 chunk upload failed.");
}

export async function computeFileSha256(file: File): Promise<string | null> {
  try {
    const LARGE_THRESHOLD = 80 * 1024 * 1024;
    if (file.size > LARGE_THRESHOLD) {
      // Sample 5 evenly-spaced 2 MB slices (head, 25%, 50%, 75%, tail) + exact byte size;
      // prefix with "s:" so sampled fingerprints are never confused with full SHA-256 digests.
      const sliceSize = 2 * 1024 * 1024;
      const offsets = [
        0,
        Math.floor(file.size * 0.25),
        Math.floor(file.size * 0.5),
        Math.floor(file.size * 0.75),
        Math.max(0, file.size - sliceSize)
      ];
      const parts = await Promise.all(
        offsets.map((start) => file.slice(start, Math.min(file.size, start + sliceSize)).arrayBuffer())
      );
      const sizeBytes = new TextEncoder().encode(`:${file.size}`);
      const total = parts.reduce((sum, p) => sum + p.byteLength, 0) + sizeBytes.byteLength;
      const combined = new Uint8Array(total);
      let cursor = 0;
      for (const p of parts) {
        combined.set(new Uint8Array(p), cursor);
        cursor += p.byteLength;
      }
      combined.set(sizeBytes, cursor);
      const digest = await crypto.subtle.digest("SHA-256", combined.buffer);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return `s:${hex}`;
    }
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}
