import type {
  ConfigStatusDTO,
  PendingFacebookPage,
  PublishPayload,
  SocialAccountDTO,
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
  getSession: () =>
    request<{ authenticated: true } & ConfigStatusDTO>("/api/auth/me"),

  login: (email: string, password: string) =>
    request<{ ok: boolean; email: string; expiresAt: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password })
    }),

  logout: () =>
    request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  getAccounts: () =>
    request<{ accounts: SocialAccountDTO[] }>("/api/accounts"),

  disconnectAccount: (id: string) =>
    request<{ ok: boolean }>(`/api/accounts/${id}/disconnect`, { method: "POST" }),

  getTikTokCreatorInfo: (accountId: string) =>
    request<{
      privacyLevelOptions: string[];
      maxVideoPostDurationSec: number;
      commentDisabled: boolean;
      duetDisabled: boolean;
      stitchDisabled: boolean;
    }>(`/api/accounts/${accountId}/tiktok-creator-info`),

  getPendingFacebookPages: (selectionId: string) =>
    request<{ pages: PendingFacebookPage[] }>(`/api/oauth/facebook/pending/${selectionId}`),

  selectFacebookPage: (selectionId: string, pageId: string) =>
    request<{ ok: boolean }>("/api/oauth/facebook/select-page", {
      method: "POST",
      body: JSON.stringify({ selectionId, pageId })
    }),

  initUpload: (filename: string, sizeBytes: number, mimeType: string) =>
    request<{
      videoId: string;
      storageKey: string;
      uploadId: string;
      partSize: number;
      partCount: number;
      parts: Array<{ partNumber: number; url: string }>;
    }>("/api/uploads", {
      method: "POST",
      body: JSON.stringify({ filename, sizeBytes, mimeType })
    }),

  signMoreParts: (videoId: string, partNumbers: number[]) =>
    request<{ parts: Array<{ partNumber: number; url: string }> }>(
      `/api/uploads/${videoId}/parts`,
      {
        method: "POST",
        body: JSON.stringify({ partNumbers })
      }
    ),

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
    request<{ coverKey: string; uploadUrl: string }>(`/api/uploads/${videoId}/cover`, {
      method: "POST",
      body: JSON.stringify({ contentType })
    }),

  listVideos: (limit = 50) =>
    request<{ videos: VideoDTO[] }>(`/api/videos?limit=${limit}`),

  getVideo: (videoId: string) =>
    request<{ video: VideoDTO }>(`/api/videos/${videoId}`),

  publishVideo: (videoId: string, title: string | undefined, payload: PublishPayload) =>
    request<{ ok: boolean; createdCount: number }>(`/api/videos/${videoId}/publish`, {
      method: "POST",
      body: JSON.stringify({ title, ...payload })
    }),

  deleteVideo: (videoId: string) =>
    request<{ ok: boolean }>(`/api/videos/${videoId}`, { method: "DELETE" }),

  retryPost: (postId: string) =>
    request<{ ok: boolean }>(`/api/posts/${postId}/retry`, { method: "POST" }),

  resolvePost: (postId: string, status: "published" | "failed", publishedUrl?: string) =>
    request<{ ok: boolean }>(`/api/posts/${postId}/mark-resolved`, {
      method: "POST",
      body: JSON.stringify({ status, publishedUrl })
    })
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
          reject(
            new Error(
              "R2 did not expose the ETag header. Enable ExposeHeaders: [\"ETag\"] in your R2 CORS policy."
            )
          );
          return;
        }
        resolve(etag);
      } else {
        reject(new Error(`Part upload failed with HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error while uploading video chunk to R2."));
    xhr.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));
    xhr.send(chunk);
  });
}
