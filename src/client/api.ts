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

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(init?.headers ?? {})
    }
  });
  const text = await res.text();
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
  disconnectAccount: (id: string) =>
    request<{ ok: boolean; warning?: string }>(`/api/accounts/${id}/disconnect`, { method: "POST" }),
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
  completeUpload: (videoId: string, parts: Array<{ partNumber: number; etag: string }>) =>
    request<{
      ok: boolean;
      videoId: string;
      probe: VideoProbeInfo;
      probeError: string | null;
      validation: ValidationMap;
    }>(`/api/uploads/${videoId}/complete`, {
      method: "POST",
      body: JSON.stringify({ parts })
    }),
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

  listVideos: (limit = 100, folderId?: string) =>
    request<{ videos: VideoDTO[]; hasMore?: boolean }>(
      `/api/videos?limit=${limit}${folderId ? `&folderId=${encodeURIComponent(folderId)}` : ""}`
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
    request<{ ok: boolean }>(`/api/videos/${videoId}`, { method: "DELETE" }),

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
  reschedulePost: (postId: string, scheduledFor: string | null) =>
    request<{ ok: boolean }>(`/api/calendar/posts/${postId}`, {
      method: "PATCH",
      body: JSON.stringify({ scheduledFor })
    }),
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
      budgetGb: number;
      autoCleanupEnabled: boolean;
      autoCleanupDays: number;
    }>("/api/library/storage"),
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
  getSettings: () => request<{ settings: AppSettingsDTO }>("/api/settings"),
  updateSettings: (patch: Partial<AppSettingsDTO>) =>
    request<{ settings: AppSettingsDTO }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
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

export function uploadChunkWithProgress(
  url: string,
  chunk: Blob,
  onProgress: (loadedBytes: number) => void,
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Upload aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) onProgress(evt.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag") || "";
        if (!etag) {
          reject(new Error('Backblaze B2 did not expose the ETag header. Include "exposeHeaders": ["etag"] in your B2 CORS rules.'));
          return;
        }
        resolve(etag);
      } else {
        reject(new Error(`Part upload failed with HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error while uploading video chunk to Backblaze B2."));
    xhr.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));
    xhr.send(chunk);
  });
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
