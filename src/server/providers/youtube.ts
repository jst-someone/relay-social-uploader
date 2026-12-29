import { config, getRedirectUri } from "../config.js";
import {
  coverMimeTypeFromKey,
  fetchTextWithTimeout,
  fetchWithTimeout,
  safeJsonParse,
  UPLOAD_FETCH_TIMEOUT_MS
} from "../http.js";
import type { YouTubeMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly"
];

// 8 MiB chunk size (multiple of 256 KiB as required by YouTube resumable upload protocol)
export const YOUTUBE_CHUNK_BYTES = 8 * 1024 * 1024;
const TOKEN_REFRESH_TIMEOUT_MS = 20_000;

export function buildGoogleAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: getRedirectUri("google"),
    response_type: "code",
    scope: YOUTUBE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "select_account consent",
    include_granted_scopes: "true",
    state
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGoogleCode(
  code: string,
  fetchFn: typeof fetch = fetch
): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scopes: string;
}> {
  const { res, text } = await fetchTextWithTimeout(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: config.google.clientId,
        client_secret: config.google.clientSecret,
        redirect_uri: getRedirectUri("google"),
        grant_type: "authorization_code"
      })
    },
    TOKEN_REFRESH_TIMEOUT_MS,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "GOOGLE_TOKEN_EXCHANGE_FAILED");

  const data = safeJsonParse<{
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  }>(text, { code: "GOOGLE_TOKEN_BAD_JSON", retryable: true });
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new ProviderError({
      code: "GOOGLE_TOKEN_INVALID_SHAPE",
      message: "Google token exchange returned missing access_token."
    });
  }
  const expNum = Number(data.expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : null,
    expiresIn: Number.isFinite(expNum) && expNum > 0 ? expNum : 3600,
    scopes: typeof data.scope === "string" && data.scope ? data.scope : YOUTUBE_SCOPES.join(" ")
  };
}

export async function refreshGoogleToken(
  refreshToken: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<{ accessToken: string; refreshToken: string | null; expiresIn: number }> {
  const { res, text } = await fetchTextWithTimeout(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: config.google.clientId,
        client_secret: config.google.clientSecret,
        grant_type: "refresh_token"
      }),
      signal
    },
    TOKEN_REFRESH_TIMEOUT_MS,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "GOOGLE_REFRESH_FAILED");
  const data = safeJsonParse<Record<string, unknown> | null>(text, {
    code: "GOOGLE_REFRESH_BAD_JSON",
    retryable: true
  });
  if (!data || typeof data !== "object" || typeof data.access_token !== "string" || !data.access_token) {
    throw new ProviderError({
      code: "GOOGLE_REFRESH_INVALID_SHAPE",
      message: "Google token refresh returned missing access_token.",
      retryable: false
    });
  }
  const expiresInNum = Number(data.expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : null,
    expiresIn: Number.isFinite(expiresInNum) && expiresInNum > 0 ? expiresInNum : 3600
  };
}

export async function fetchYouTubeChannel(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{ id: string; name: string; username: string | null; avatarUrl: string | null }> {
  const { res, text } = await fetchTextWithTimeout(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
    {
      headers: { Authorization: `Bearer ${accessToken}` }
    },
    undefined,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "YOUTUBE_CHANNEL_FETCH_FAILED");

  const data = safeJsonParse<{
    items?: Array<{
      id?: unknown;
      snippet?: {
        title?: string;
        customUrl?: string;
        thumbnails?: { default?: { url?: string } };
      };
    }>;
  }>(text, { code: "YOUTUBE_CHANNEL_BAD_JSON", retryable: true });
  const channel = data.items?.[0];
  if (!channel || typeof channel.id !== "string" || !channel.id) {
    throw new ProviderError({
      code: "NO_YOUTUBE_CHANNEL",
      message: "No YouTube channel found on this Google account."
    });
  }
  return {
    id: channel.id,
    name: channel.snippet?.title ?? "YouTube Channel",
    username: channel.snippet?.customUrl ?? null,
    avatarUrl: channel.snippet?.thumbnails?.default?.url ?? null
  };
}

export async function revokeGoogleToken(
  token: string,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  const res = await fetchWithTimeout(
    "https://oauth2.googleapis.com/revoke",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token })
    },
    15_000,
    fetchFn
  );
  if (!res.ok) {
    throw new Error(`Google token revoke returned HTTP ${res.status}.`);
  }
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

function parseRangeHeaderEnd(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = rangeHeader.match(/bytes=\d+-(\d+)/);
  return match ? Number(match[1]) + 1 : null;
}

export async function publishToYouTube(ctx: PostJobContext): Promise<PublishOutcome> {
  const fetchFn = ctx.fetchFn ?? fetch;
  const meta = ctx.metadata as unknown as YouTubeMetadata;

  // Track whether videoId already existed before this run (avoids re-uploading cover on scheduled status checks)
  const wasAlreadyUploaded = Boolean(ctx.remoteId);

  // Step 1: Initialize resumable upload session if not already saved
  let sessionUrl = ctx.uploadSessionUrl;
  let offset = ctx.uploadOffset;
  let videoId = ctx.remoteId;

  const wrapStepError = (step: string, err: unknown): never => {
    if (err instanceof ProviderError) throw err;
    const baseMsg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(`YouTube ${step}: ${baseMsg}`);
    (wrapped as { cause?: unknown }).cause = err instanceof Error && (err as { cause?: unknown }).cause
      ? (err as { cause?: unknown }).cause
      : err;
    throw wrapped;
  };

  if (!videoId) {
    if (!sessionUrl) {
      const initUrl = new URL("https://www.googleapis.com/upload/youtube/v3/videos");
      initUrl.searchParams.set("uploadType", "resumable");
      initUrl.searchParams.set("part", "snippet,status,paidProductPlacementDetails");
      initUrl.searchParams.set("notifySubscribers", meta.notifySubscribers ? "true" : "false");

      const body = {
        snippet: {
          title: meta.title.trim(),
          description: meta.description,
          tags: meta.tags,
          categoryId: meta.categoryId || "22",
          ...(meta.defaultLanguage ? { defaultLanguage: meta.defaultLanguage } : {})
        },
        status: {
          privacyStatus: meta.privacyStatus,
          selfDeclaredMadeForKids: Boolean(meta.selfDeclaredMadeForKids),
          containsSyntheticMedia: Boolean(meta.containsSyntheticMedia),
          license: meta.license || "youtube",
          embeddable: meta.embeddable !== false,
          ...(meta.publishAt ? { publishAt: new Date(meta.publishAt).toISOString() } : {})
        },
        paidProductPlacementDetails: {
          hasPaidProductPlacement: Boolean(meta.hasPaidProductPlacement)
        }
      };

      const { res: initRes, text: initText } = await fetchTextWithTimeout(
        initUrl.toString(),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ctx.accessToken}`,
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Length": String(ctx.sizeBytes),
            "X-Upload-Content-Type": ctx.mimeType || "video/mp4"
          },
          body: JSON.stringify(body),
          signal: ctx.signal
        },
        undefined,
        fetchFn
      ).catch((err) => wrapStepError("init", err));

      if (!initRes.ok) {
        throw classifyHttpError(initRes.status, initText, "YOUTUBE_INIT_FAILED");
      }

      sessionUrl = initRes.headers.get("location");
      if (!sessionUrl) {
        throw new ProviderError({
          code: "YOUTUBE_MISSING_LOCATION",
          message: "YouTube resumable upload did not return a Location session URI.",
          retryable: true
        });
      }
      offset = 0;
      await ctx.saveProgress({
        status: "uploading",
        uploadSessionUrl: sessionUrl,
        uploadOffset: 0
      });
    } else {
      // Probe existing resumable session offset so restarts resume cleanly
      const { res: probeRes, text: probeText } = await fetchTextWithTimeout(
        sessionUrl,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${ctx.accessToken}`,
            "Content-Length": "0",
            "Content-Range": `bytes */${ctx.sizeBytes}`
          },
          signal: ctx.signal
        },
        undefined,
        fetchFn
      ).catch((err) => wrapStepError(`probe (${offset}/${ctx.sizeBytes})`, err));

      if (probeRes.status === 200 || probeRes.status === 201) {
        const doneData = safeJsonParse<{ id?: string }>(probeText, {
          code: "YOUTUBE_PROBE_BAD_JSON",
          needsCheck: true
        });
        videoId = doneData.id ?? null;
        if (videoId) {
          await ctx.saveProgress({
            status: "processing",
            remoteId: videoId,
            publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
            uploadOffset: ctx.sizeBytes
          });
        }
      } else if (probeRes.status === 308) {
        const confirmed = parseRangeHeaderEnd(probeRes.headers.get("range"));
        if (confirmed !== null) {
          offset = confirmed;
          await ctx.saveProgress({ uploadOffset: offset });
        } else if (offset !== 0) {
          offset = 0;
          await ctx.saveProgress({ uploadOffset: 0 });
        }
      } else if (probeRes.status === 404 || probeRes.status === 410) {
        await ctx.saveProgress({ uploadSessionUrl: null, uploadOffset: 0 });
        throw new ProviderError({
          code: "YOUTUBE_SESSION_EXPIRED",
          message: "YouTube resumable upload session expired. Retry to start a fresh upload.",
          retryable: true
        });
      } else if (!probeRes.ok) {
        throw classifyHttpError(probeRes.status, probeText, "YOUTUBE_PROBE_FAILED");
      }
    }

    // Step 2: Stream chunks from R2 to YouTube resumable session
    while (!videoId && offset < ctx.sizeBytes) {
      const endInclusive = Math.min(offset + YOUTUBE_CHUNK_BYTES, ctx.sizeBytes) - 1;
      const chunkLen = endInclusive - offset + 1;
      const stream = await ctx
        .getRangeStream(offset, endInclusive)
        .catch((err) => wrapStepError(`B2 range open (${offset}-${endInclusive})`, err));
      const chunkBuffer = await readStreamToBuffer(stream).catch((err) =>
        wrapStepError(`B2 range read (${offset}-${endInclusive})`, err)
      );
      if (chunkBuffer.byteLength !== chunkLen) {
        throw new ProviderError({
          code: "YOUTUBE_CHUNK_LENGTH_MISMATCH",
          message: `Read ${chunkBuffer.byteLength} bytes from B2 for chunk ${offset}-${endInclusive}, expected ${chunkLen} bytes. Retrying chunk.`,
          retryable: true
        });
      }

      const { res: putRes, text: putText } = await fetchTextWithTimeout(
        sessionUrl,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${ctx.accessToken}`,
            "Content-Type": ctx.mimeType || "video/mp4",
            "Content-Length": String(chunkLen),
            "Content-Range": `bytes ${offset}-${endInclusive}/${ctx.sizeBytes}`
          },
          body: chunkBuffer,
          signal: ctx.signal
        },
        UPLOAD_FETCH_TIMEOUT_MS,
        fetchFn
      ).catch((err) => wrapStepError(`chunk PUT (${offset}-${endInclusive}/${ctx.sizeBytes})`, err));

      if (putRes.status === 308) {
        const confirmed = parseRangeHeaderEnd(putRes.headers.get("range"));
        if (confirmed === null || confirmed <= offset) {
          throw new ProviderError({
            code: "YOUTUBE_RANGE_MISSING",
            message: "YouTube returned 308 without a valid advancing Range header; retrying safely from last confirmed offset.",
            retryable: true
          });
        }
        offset = confirmed;
        await ctx.saveProgress({ status: "uploading", uploadOffset: offset });
      } else if (putRes.status === 200 || putRes.status === 201) {
        const data = safeJsonParse<{ id?: string }>(putText, {
          code: "YOUTUBE_BAD_JSON",
          needsCheck: true
        });
        if (!data.id || typeof data.id !== "string") {
          throw new ProviderError({
            code: "YOUTUBE_NO_VIDEO_ID",
            message: "YouTube returned 200 OK without a video ID.",
            needsCheck: true
          });
        }
        videoId = data.id;
        offset = ctx.sizeBytes;
        await ctx.saveProgress({
          status: "processing",
          remoteId: videoId,
          publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
          uploadOffset: offset
        });
      } else {
        throw classifyHttpError(putRes.status, putText, "YOUTUBE_CHUNK_FAILED");
      }
    }
  }

  if (!videoId) {
    throw new ProviderError({
      code: "YOUTUBE_MISSING_VIDEO_ID",
      message: "Upload finished without obtaining a YouTube video ID.",
      needsCheck: true
    });
  }

  // Step 3: Optional custom thumbnail upload (only once right after upload — never fail the video on thumbnail errors)
  if (ctx.coverKey && !wasAlreadyUploaded) {
    try {
      const coverBuf = await ctx.getCoverBuffer();
      if (coverBuf) {
        const thumbRes = await fetchWithTimeout(
          `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ctx.accessToken}`,
              "Content-Type": coverMimeTypeFromKey(ctx.coverKey)
            },
            body: coverBuf,
            signal: ctx.signal
          },
          undefined,
          fetchFn
        );
        await thumbRes.body?.cancel?.().catch(() => undefined);
        if (!thumbRes.ok) {
          console.warn(`[youtube] Thumbnail upload returned ${thumbRes.status} for ${videoId}`);
        }
      }
    } catch (thumbErr) {
      if (ctx.signal?.aborted) throw thumbErr;
      console.warn(
        `[youtube] Thumbnail upload failed for ${videoId} (continuing):`,
        thumbErr instanceof Error ? thumbErr.message : thumbErr
      );
    }
  }

  // Step 4: Read back actual privacy & processing status (important for unverified GCP apps & scheduled publish checks)
  const readYouTubeStatus = async () =>
    fetchTextWithTimeout(
      `https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`,
      {
        headers: { Authorization: `Bearer ${ctx.accessToken}` },
        signal: ctx.signal
      },
      undefined,
      fetchFn
    ).catch((err) => wrapStepError(`read-back (${videoId})`, err));

  let { res: checkRes, text: checkText } = await readYouTubeStatus();

  let actualPrivacy: string | null = null;
  let actualProcessingStatus: string | null = null;
  let aiLabelVerified: boolean | null = null;
  let remotePublishAt: string | null = null;

  const parseCheckBody = (rawText: string) => {
    const checkData = safeJsonParse<{
      items?: Array<{
        status?: {
          privacyStatus?: string;
          publishAt?: string;
          containsSyntheticMedia?: boolean;
          uploadStatus?: string;
          rejectionReason?: string;
          failureReason?: string;
        };
        processingDetails?: {
          processingStatus?: string;
        };
      }>;
    } | null>(rawText, { code: "YOUTUBE_READBACK_BAD_JSON", retryable: true });
    return checkData && typeof checkData === "object" && Array.isArray(checkData.items)
      ? checkData.items[0]
      : undefined;
  };

  if (checkRes.ok) {
    let item = parseCheckBody(checkText);
    // Publish-now on an already-uploaded native-scheduled video: strip remote publishAt and set public via API (#9)
    if (
      item &&
      wasAlreadyUploaded &&
      !meta.publishAt &&
      meta.privacyStatus === "public" &&
      (item.status?.privacyStatus !== "public" || Boolean(item.status?.publishAt))
    ) {
      const updStatusRes = await fetchTextWithTimeout(
        `https://www.googleapis.com/youtube/v3/videos?part=status`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${ctx.accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            id: videoId,
            status: {
              privacyStatus: "public",
              selfDeclaredMadeForKids: Boolean(meta.selfDeclaredMadeForKids),
              embeddable: meta.embeddable !== false,
              license: meta.license || "youtube"
            }
          }),
          signal: ctx.signal
        },
        undefined,
        fetchFn
      );
      if (!updStatusRes.res.ok) {
        throw classifyHttpError(updStatusRes.res.status, updStatusRes.text, "YOUTUBE_PUBLISH_NOW_FAILED");
      }
      const recheck = await readYouTubeStatus();
      checkRes = recheck.res;
      checkText = recheck.text;
      if (checkRes.ok) {
        item = parseCheckBody(checkText);
      }
    }

    if (item) {
      const uploadStatus = item.status?.uploadStatus;
      if (uploadStatus === "rejected" || uploadStatus === "failed" || uploadStatus === "deleted") {
        throw new ProviderError({
          code: `YOUTUBE_UPLOAD_${uploadStatus.toUpperCase()}`,
          message: `YouTube ${uploadStatus} video: ${item.status?.rejectionReason || item.status?.failureReason || "video unavailable"}`,
          retryable: false
        });
      }
      actualPrivacy = typeof item.status?.privacyStatus === "string" ? item.status.privacyStatus : null;
      remotePublishAt = typeof item.status?.publishAt === "string" ? item.status.publishAt : null;
      actualProcessingStatus =
        typeof item.processingDetails?.processingStatus === "string"
          ? item.processingDetails.processingStatus
          : typeof uploadStatus === "string"
          ? uploadStatus
          : null;
      if (typeof item.status?.containsSyntheticMedia === "boolean") {
        aiLabelVerified = item.status.containsSyntheticMedia;
      }
    } else {
      actualProcessingStatus = "unverified";
      console.warn(`[youtube] Read-back returned no items for video ${videoId}`);
    }
  } else if (wasAlreadyUploaded && meta.publishAt) {
    return {
      status: "scheduled",
      remoteId: videoId,
      publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
      actualProcessingStatus: "unverified",
      nextPollDelayMs: 120_000
    };
  } else {
    actualProcessingStatus = "unverified";
    console.warn(`[youtube] Read-back returned HTTP ${checkRes.status} for video ${videoId}`);
  }
  void remotePublishAt;

  // Persist observed read-back metadata before returning or raising needs_check
  await ctx.saveProgress({
    remoteId: videoId,
    publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
    actualPrivacy,
    actualProcessingStatus,
    aiLabelVerified
  });

  // Provider-confirmed transition: when publishAt is set, only mark 'published' once YouTube
  // confirms privacyStatus === 'public' AND processing is not still underway.
  if (meta.publishAt) {
    if (actualProcessingStatus === "failed" || actualProcessingStatus === "terminated") {
      throw new ProviderError({
        code: `YOUTUBE_PROCESSING_${actualProcessingStatus.toUpperCase()}`,
        message: `YouTube reported processing status "${actualProcessingStatus}" for scheduled video ${videoId}.`,
        needsCheck: true
      });
    }
    const finalStatus =
      actualPrivacy === "public" && actualProcessingStatus !== "processing"
        ? "published"
        : "scheduled";
    return {
      status: finalStatus,
      remoteId: videoId,
      publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
      actualPrivacy,
      actualProcessingStatus,
      aiLabelVerified,
      ...(finalStatus === "scheduled" ? { nextPollDelayMs: 120_000 } : {})
    };
  }

  // Immediate publish verification (#31): fail closed — never falsely claim 'published'
  // when read-back failed, processing/privacy is missing or failed/terminated, or privacy mismatched.
  if (
    !actualProcessingStatus ||
    actualProcessingStatus === "unverified" ||
    actualProcessingStatus === "failed" ||
    actualProcessingStatus === "terminated" ||
    !actualPrivacy
  ) {
    throw new ProviderError({
      code:
        actualProcessingStatus === "failed" || actualProcessingStatus === "terminated"
          ? `YOUTUBE_PROCESSING_${actualProcessingStatus.toUpperCase()}`
          : "YOUTUBE_READBACK_UNVERIFIED",
      message: `Uploaded to YouTube (${videoId}), but status could not be confirmed live (processing=${actualProcessingStatus ?? "unknown"}, privacy=${actualPrivacy ?? "unknown"}). Check YouTube Studio before retrying.`,
      needsCheck: true
    });
  }
  if (actualProcessingStatus === "processing") {
    return {
      status: "processing",
      remoteId: videoId,
      publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
      actualPrivacy,
      actualProcessingStatus,
      aiLabelVerified,
      nextPollDelayMs: 15_000
    };
  }
  if (meta.privacyStatus && actualPrivacy !== meta.privacyStatus) {
    throw new ProviderError({
      code: "YOUTUBE_PRIVACY_MISMATCH",
      message: `YouTube saved video as "${actualPrivacy}" instead of "${meta.privacyStatus}" (common for unverified Google Cloud apps).`,
      needsCheck: true
    });
  }

  return {
    status: "published",
    remoteId: videoId,
    publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
    actualPrivacy,
    actualProcessingStatus,
    aiLabelVerified
  };
}
