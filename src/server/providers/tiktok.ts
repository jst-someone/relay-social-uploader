import { config, getRedirectUri } from "../config.js";
import { fetchTextWithTimeout, safeJsonParse, UPLOAD_FETCH_TIMEOUT_MS } from "../http.js";
import type { TikTokMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

const TOKEN_TIMEOUT_MS = 20_000;

export function getTikTokScopes(): string[] {
  const scopes = ["user.info.basic", "video.upload"];
  if (config.tiktok.directPostEnabled) {
    scopes.push("video.publish");
  }
  return scopes;
}

// TikTok chunk size bounds: 5 MB to 64 MB; single chunk allowed if video < 64 MB
const TIKTOK_DEFAULT_CHUNK_BYTES = 10 * 1024 * 1024;

export function buildTikTokAuthUrl(state: string, codeChallenge?: string): string {
  const params = new URLSearchParams({
    client_key: config.tiktok.clientKey,
    response_type: "code",
    scope: getTikTokScopes().join(","),
    redirect_uri: getRedirectUri("tiktok"),
    state
  });
  if (codeChallenge) {
    params.set("code_challenge", codeChallenge);
    params.set("code_challenge_method", "S256");
  }
  return `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
}

export async function exchangeTikTokCode(
  code: string,
  codeVerifier?: string | null,
  fetchFn: typeof fetch = fetch
): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
  openId: string;
  scopes: string;
}> {
  const body = new URLSearchParams({
    client_key: config.tiktok.clientKey,
    client_secret: config.tiktok.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: getRedirectUri("tiktok")
  });
  if (codeVerifier) body.set("code_verifier", codeVerifier);

  const { res, text } = await fetchTextWithTimeout(
    "https://open.tiktokapis.com/v2/oauth/token/",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    },
    TOKEN_TIMEOUT_MS,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "TIKTOK_TOKEN_EXCHANGE_FAILED");

  const data = safeJsonParse<{
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    refresh_expires_in?: unknown;
    open_id?: unknown;
    scope?: unknown;
    error?: string;
    error_description?: string;
  }>(text, { code: "TIKTOK_TOKEN_BAD_JSON", retryable: true });
  if (data.error) {
    throw new ProviderError({
      code: data.error,
      message: data.error_description || data.error
    });
  }
  if (
    typeof data.access_token !== "string" ||
    !data.access_token ||
    typeof data.refresh_token !== "string" ||
    !data.refresh_token ||
    typeof data.open_id !== "string" ||
    !data.open_id
  ) {
    throw new ProviderError({
      code: "TIKTOK_TOKEN_INVALID_SHAPE",
      message: "TikTok token exchange returned missing access_token, refresh_token, or open_id."
    });
  }
  const expNum = Number(data.expires_in);
  const refExpNum = Number(data.refresh_expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number.isFinite(expNum) && expNum > 0 ? expNum : 86_400,
    refreshExpiresIn: Number.isFinite(refExpNum) && refExpNum > 0 ? refExpNum : 365 * 86_400,
    openId: data.open_id,
    scopes: typeof data.scope === "string" && data.scope ? data.scope : getTikTokScopes().join(",")
  };
}

export async function refreshTikTokToken(
  refreshToken: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
}> {
  const { res, text } = await fetchTextWithTimeout(
    "https://open.tiktokapis.com/v2/oauth/token/",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_key: config.tiktok.clientKey,
        client_secret: config.tiktok.clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken
      }),
      signal
    },
    TOKEN_TIMEOUT_MS,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "TIKTOK_REFRESH_FAILED");
  const data = safeJsonParse<Record<string, unknown> | null>(text, {
    code: "TIKTOK_REFRESH_BAD_JSON",
    retryable: true
  });
  if (!data || typeof data !== "object") {
    throw new ProviderError({
      code: "TIKTOK_REFRESH_INVALID_SHAPE",
      message: "TikTok token refresh returned empty or invalid response.",
      retryable: false
    });
  }
  if (typeof data.error === "string" && data.error) {
    throw new ProviderError({
      code: data.error,
      message: typeof data.error_description === "string" ? data.error_description : data.error,
      needsReconnect: true
    });
  }
  if (
    typeof data.access_token !== "string" ||
    !data.access_token ||
    typeof data.refresh_token !== "string" ||
    !data.refresh_token
  ) {
    throw new ProviderError({
      code: "TIKTOK_REFRESH_INVALID_SHAPE",
      message: "TikTok token refresh returned missing access_token or refresh_token.",
      retryable: false
    });
  }
  const expNum = Number(data.expires_in);
  const refExpNum = Number(data.refresh_expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number.isFinite(expNum) && expNum > 0 ? expNum : 86_400,
    refreshExpiresIn: Number.isFinite(refExpNum) && refExpNum > 0 ? refExpNum : 365 * 86_400
  };
}

export async function fetchTikTokUser(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{ id: string; name: string; username: string | null; avatarUrl: string | null }> {
  const { res, text } = await fetchTextWithTimeout(
    "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url,username",
    {
      headers: { Authorization: `Bearer ${accessToken}` }
    },
    undefined,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "TIKTOK_USER_FETCH_FAILED");

  const data = safeJsonParse<{
    data?: {
      user?: {
        open_id?: string;
        display_name?: string;
        avatar_url?: string;
        username?: string;
      };
    };
    error?: { code?: string; message?: string };
  }>(text, { code: "TIKTOK_USER_BAD_JSON", retryable: true });
  const user = data.data?.user;
  if (!user?.open_id) {
    throw new ProviderError({
      code: data.error?.code ?? "TIKTOK_NO_USER",
      message: data.error?.message ?? "TikTok user info returned empty."
    });
  }
  return {
    id: user.open_id,
    name: user.display_name ?? user.username ?? "TikTok Account",
    username: user.username ? `@${user.username.replace(/^@/, "")}` : null,
    avatarUrl: user.avatar_url ?? null
  };
}

export async function queryTikTokCreatorInfo(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{
  privacyLevelOptions: string[];
  maxVideoPostDurationSec: number;
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
}> {
  const { res, text } = await fetchTextWithTimeout(
    "https://open.tiktokapis.com/v2/post/publish/creator_info/query/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8"
      }
    },
    undefined,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "TIKTOK_CREATOR_INFO_FAILED");

  const data = safeJsonParse<{
    data?: {
      privacy_level_options?: string[];
      max_video_post_duration_sec?: number;
      comment_disabled?: boolean;
      duet_disabled?: boolean;
      stitch_disabled?: boolean;
    };
    error?: { code?: string; message?: string };
  }>(text, { code: "TIKTOK_CREATOR_INFO_BAD_JSON", retryable: true });
  if (data.error?.code && data.error.code !== "ok") {
    throw new ProviderError({
      code: data.error.code,
      message: data.error.message || data.error.code,
      needsReconnect: data.error.code === "access_token_invalid"
    });
  }
  return {
    privacyLevelOptions: data.data?.privacy_level_options ?? ["SELF_ONLY"],
    maxVideoPostDurationSec: data.data?.max_video_post_duration_sec ?? 600,
    commentDisabled: Boolean(data.data?.comment_disabled),
    duetDisabled: Boolean(data.data?.duet_disabled),
    stitchDisabled: Boolean(data.data?.stitch_disabled)
  };
}

const STREAM_IDLE_TIMEOUT_MS = 60_000;
const STREAM_TOTAL_TIMEOUT_MS = 5 * 60_000;

async function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
  idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  totalTimeoutMs = STREAM_TOTAL_TIMEOUT_MS
): Promise<Buffer> {
  let idleTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;
  let rejectTimeout: ((err: Error) => void) | null = null;
  const failStream = (err: Error) => {
    (stream as { destroy?: (err?: Error) => void }).destroy?.(err);
    rejectTimeout?.(err);
  };
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      failStream(new Error(`Storage range stream stalled (no chunk for ${idleTimeoutMs}ms).`));
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  totalTimer = setTimeout(() => {
    failStream(new Error(`Storage range stream exceeded total limit (${totalTimeoutMs}ms).`));
  }, totalTimeoutMs);
  totalTimer.unref?.();
  const readPromise = (async () => {
    const chunks: Buffer[] = [];
    resetIdle();
    for await (const chunk of stream) {
      resetIdle();
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  })();
  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
  }
}

export function computeTikTokChunks(sizeBytes: number): { chunkSize: number; totalChunkCount: number } {
  if (sizeBytes <= 64 * 1024 * 1024) {
    return { chunkSize: sizeBytes, totalChunkCount: 1 };
  }
  const chunkSize = TIKTOK_DEFAULT_CHUNK_BYTES;
  // TikTok requires floor(size / chunk_size) chunks with the remainder appended to the last chunk
  const totalChunkCount = Math.max(1, Math.floor(sizeBytes / chunkSize));
  return { chunkSize, totalChunkCount };
}

export async function publishToTikTok(ctx: PostJobContext): Promise<PublishOutcome> {
  const fetchFn = ctx.fetchFn ?? fetch;
  const meta = ctx.metadata as unknown as TikTokMetadata;
  const useDirect = meta.mode === "direct" && config.tiktok.directPostEnabled;

  if (meta.mode === "direct" && !config.tiktok.directPostEnabled) {
    throw new ProviderError({
      code: "TIKTOK_DIRECT_DISABLED",
      message: "TikTok Direct Post is disabled by feature flag. Switch to Draft mode."
    });
  }

  let publishId = ctx.remoteId;
  let uploadUrl = ctx.uploadSessionUrl;
  let offset = ctx.uploadOffset;

  const { chunkSize, totalChunkCount } = computeTikTokChunks(ctx.sizeBytes);

  // Step 1: Init upload (Inbox Draft by default, or Direct Post when feature flag is enabled)
  const wrapStepError = (step: string, err: unknown): never => {
    if (err instanceof ProviderError) throw err;
    const baseMsg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(`TikTok ${step}: ${baseMsg}`);
    (wrapped as { cause?: unknown }).cause =
      err instanceof Error && (err as { cause?: unknown }).cause
        ? (err as { cause?: unknown }).cause
        : err;
    throw wrapped;
  };

  if (!publishId) {
    const endpoint = useDirect
      ? "https://open.tiktokapis.com/v2/post/publish/video/init/"
      : "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/";

    const body: Record<string, unknown> = {
      source_info: {
        source: "FILE_UPLOAD",
        video_size: ctx.sizeBytes,
        chunk_size: chunkSize,
        total_chunk_count: totalChunkCount
      }
    };

    if (useDirect) {
      body.post_info = {
        title: (meta.caption ?? "").slice(0, 2200),
        privacy_level: meta.privacyLevel,
        disable_comment: !meta.allowComment,
        disable_duet: !meta.allowDuet,
        disable_stitch: !meta.allowStitch,
        is_aigc: Boolean(meta.isAigc),
        brand_content_toggle: Boolean(meta.brandContentToggle),
        brand_organic_toggle: Boolean(meta.brandOrganicToggle),
        ...(meta.videoCoverTimestampMs != null
          ? { video_cover_timestamp_ms: Math.round(meta.videoCoverTimestampMs) }
          : {})
      };
    }

    const { res: initRes, text: initText } = await fetchTextWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.accessToken}`,
          "Content-Type": "application/json; charset=UTF-8"
        },
        body: JSON.stringify(body),
        signal: ctx.signal
      },
      undefined,
      fetchFn
    ).catch((err) => wrapStepError("init", err));
    if (!initRes.ok) throw classifyHttpError(initRes.status, initText, "TIKTOK_INIT_FAILED");

    const initData = safeJsonParse<{
      data?: { publish_id?: unknown; upload_url?: unknown };
      error?: { code?: string; message?: string };
    }>(initText, { code: "TIKTOK_INIT_BAD_JSON", needsCheck: true });
    if (initData.error?.code && initData.error.code !== "ok") {
      throw new ProviderError({
        code: initData.error.code,
        message: initData.error.message || initData.error.code,
        retryable: initData.error.code === "rate_limit_exceeded",
        needsReconnect: initData.error.code === "access_token_invalid"
      });
    }
    publishId = typeof initData.data?.publish_id === "string" && initData.data.publish_id ? initData.data.publish_id : null;
    uploadUrl = typeof initData.data?.upload_url === "string" && initData.data.upload_url ? initData.data.upload_url : null;
    if (!publishId || !uploadUrl) {
      throw new ProviderError({
        code: "TIKTOK_MISSING_UPLOAD_URL",
        message: "TikTok did not return valid publish_id/upload_url.",
        needsCheck: true
      });
    }
    offset = 0;
    await ctx.saveProgress({
      status: "uploading",
      remoteId: publishId,
      uploadSessionUrl: uploadUrl,
      uploadOffset: 0
    });
  }

  // Step 2: Upload video chunks sequentially via PUT
  if (uploadUrl && offset < ctx.sizeBytes) {
    let chunkIndex = Math.floor(offset / chunkSize);
    while (offset < ctx.sizeBytes) {
      const isLast = chunkIndex >= totalChunkCount - 1;
      const endInclusive = isLast ? ctx.sizeBytes - 1 : Math.min(offset + chunkSize, ctx.sizeBytes) - 1;
      const chunkLen = endInclusive - offset + 1;

      const stream = await ctx
        .getRangeStream(offset, endInclusive)
        .catch((err) => wrapStepError(`B2 range open (${offset}-${endInclusive})`, err));
      const buffer = await readStreamToBuffer(stream).catch((err) =>
        wrapStepError(`B2 range read (${offset}-${endInclusive})`, err)
      );

      const { res: putRes, text: putText } = await fetchTextWithTimeout(
        uploadUrl,
        {
          method: "PUT",
          headers: {
            "Content-Type": ctx.mimeType || "video/mp4",
            "Content-Length": String(chunkLen),
            "Content-Range": `bytes ${offset}-${endInclusive}/${ctx.sizeBytes}`
          },
          body: buffer,
          signal: ctx.signal
        },
        UPLOAD_FETCH_TIMEOUT_MS,
        fetchFn
      ).catch((err) => wrapStepError(`chunk PUT (${offset}-${endInclusive}/${ctx.sizeBytes})`, err));

      if (putRes.status !== 200 && putRes.status !== 201 && putRes.status !== 206) {
        throw classifyHttpError(putRes.status, putText, "TIKTOK_CHUNK_FAILED");
      }

      offset = endInclusive + 1;
      chunkIndex++;
      await ctx.saveProgress({ status: "uploading", uploadOffset: offset });
    }
    await ctx.saveProgress({ status: "processing" });
  }

  // Step 3: Poll publish status
  const { res: statusRes, text: statusText } = await fetchTextWithTimeout(
    "https://open.tiktokapis.com/v2/post/publish/status/fetch/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify({ publish_id: publishId }),
      signal: ctx.signal
    },
    undefined,
    fetchFn
  ).catch((err) => wrapStepError(`status fetch (${publishId})`, err));
  if (!statusRes.ok) throw classifyHttpError(statusRes.status, statusText, "TIKTOK_STATUS_FAILED");

  const statusData = safeJsonParse<{
    data?: {
      status?: string;
      fail_reason?: string;
      publicaly_available_post_id?: number[];
    };
    error?: { code?: string; message?: string };
  }>(statusText, { code: "TIKTOK_STATUS_BAD_JSON", retryable: true });
  if (statusData.error?.code && statusData.error.code !== "ok") {
    const code = statusData.error.code;
    throw new ProviderError({
      code,
      message: statusData.error.message || code,
      retryable: code === "rate_limit_exceeded" || code === "internal_error",
      needsReconnect: code === "access_token_invalid"
    });
  }
  const ttStatus = statusData.data?.status ?? "PROCESSING_UPLOAD";

  if (ttStatus === "FAILED") {
    throw new ProviderError({
      code: statusData.data?.fail_reason || "TIKTOK_PUBLISH_FAILED",
      message: `TikTok failed processing: ${statusData.data?.fail_reason || "unknown reason"}.`,
      retryable: false
    });
  }

  if (ttStatus === "SEND_TO_USER_INBOX") {
    return {
      status: "draft_sent",
      remoteId: publishId,
      actualProcessingStatus: ttStatus
    };
  }

  if (ttStatus === "PUBLISH_COMPLETE") {
    const publicId = statusData.data?.publicaly_available_post_id?.[0];
    return {
      status: useDirect ? "published" : "draft_sent",
      remoteId: publicId ? String(publicId) : publishId,
      actualProcessingStatus: ttStatus,
      aiLabelVerified: useDirect ? Boolean(meta.isAigc) : null
    };
  }

  return {
    status: "processing",
    remoteId: publishId,
    actualProcessingStatus: ttStatus,
    nextPollDelayMs: 10_000
  };
}
