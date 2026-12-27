import { config, getRedirectUri } from "../config.js";
import { coverMimeTypeFromKey, fetchWithTimeout, safeJsonParse, UPLOAD_FETCH_TIMEOUT_MS } from "../http.js";
import type { YouTubeMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly"
];

// 8 MiB chunk size (multiple of 256 KiB as required by YouTube resumable upload protocol)
export const YOUTUBE_CHUNK_BYTES = 8 * 1024 * 1024;

export function buildGoogleAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: getRedirectUri("google"),
    response_type: "code",
    scope: YOUTUBE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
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
  const res = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: getRedirectUri("google"),
      grant_type: "authorization_code"
    })
  });
  const text = await res.text();
  if (!res.ok) throw classifyHttpError(res.status, text, "GOOGLE_TOKEN_EXCHANGE_FAILED");

  const data = JSON.parse(text) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  };
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresIn: data.expires_in ?? 3600,
    scopes: data.scope ?? YOUTUBE_SCOPES.join(" ")
  };
}

export async function refreshGoogleToken(
  refreshToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{ accessToken: string; refreshToken: string | null; expiresIn: number }> {
  const res = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      grant_type: "refresh_token"
    })
  });
  const text = await res.text();
  if (!res.ok) throw classifyHttpError(res.status, text, "GOOGLE_REFRESH_FAILED");
  const data = JSON.parse(text) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresIn: data.expires_in ?? 3600
  };
}

export async function fetchYouTubeChannel(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{ id: string; name: string; username: string | null; avatarUrl: string | null }> {
  const res = await fetchFn(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
    {
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );
  const text = await res.text();
  if (!res.ok) throw classifyHttpError(res.status, text, "YOUTUBE_CHANNEL_FETCH_FAILED");

  const data = JSON.parse(text) as {
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        customUrl?: string;
        thumbnails?: { default?: { url?: string } };
      };
    }>;
  };
  const channel = data.items?.[0];
  if (!channel) {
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
  await fetchFn(
    `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
    { method: "POST" }
  ).catch(() => undefined);
}

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function parseRangeHeaderEnd(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = rangeHeader.match(/bytes=\d+-(\d+)/);
  return match ? Number(match[1]) + 1 : null;
}

export async function publishToYouTube(ctx: PostJobContext): Promise<PublishOutcome> {
  const fetchFn = ctx.fetchFn ?? fetch;
  const meta = ctx.metadata as unknown as YouTubeMetadata;

  // Step 1: Initialize resumable upload session if not already saved
  let sessionUrl = ctx.uploadSessionUrl;
  let offset = ctx.uploadOffset;
  let videoId = ctx.remoteId;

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

      const initRes = await fetchFn(initUrl.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(ctx.sizeBytes),
          "X-Upload-Content-Type": ctx.mimeType || "video/mp4"
        },
        body: JSON.stringify(body)
      });

      const initText = await initRes.text();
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
      const probeRes = await fetchFn(sessionUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${ctx.accessToken}`,
          "Content-Length": "0",
          "Content-Range": `bytes */${ctx.sizeBytes}`
        }
      });

      if (probeRes.status === 200 || probeRes.status === 201) {
        const doneData = (await probeRes.json()) as { id?: string };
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
        }
      } else if (probeRes.status === 404 || probeRes.status === 410) {
        // Session expired — clear it so a fresh retry starts clean
        await ctx.saveProgress({ uploadSessionUrl: null, uploadOffset: 0 });
        throw new ProviderError({
          code: "YOUTUBE_SESSION_EXPIRED",
          message: "YouTube resumable upload session expired. Retry to start a fresh upload.",
          retryable: true
        });
      } else if (!probeRes.ok) {
        throw classifyHttpError(probeRes.status, await probeRes.text(), "YOUTUBE_PROBE_FAILED");
      }
    }

    // Step 2: Stream chunks from R2 to YouTube resumable session
    while (!videoId && offset < ctx.sizeBytes) {
      const endInclusive = Math.min(offset + YOUTUBE_CHUNK_BYTES, ctx.sizeBytes) - 1;
      const chunkLen = endInclusive - offset + 1;
      const stream = await ctx.getRangeStream(offset, endInclusive);
      const chunkBuffer = await readStreamToBuffer(stream);

      const putRes = await fetchWithTimeout(
        sessionUrl,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${ctx.accessToken}`,
            "Content-Type": ctx.mimeType || "video/mp4",
            "Content-Length": String(chunkLen),
            "Content-Range": `bytes ${offset}-${endInclusive}/${ctx.sizeBytes}`
          },
          body: chunkBuffer
        },
        UPLOAD_FETCH_TIMEOUT_MS,
        fetchFn
      );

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
        const putText = await putRes.text();
        const data = safeJsonParse<{ id?: string }>(putText, {
          code: "YOUTUBE_BAD_JSON",
          needsCheck: true
        });
        if (!data.id) {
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
        throw classifyHttpError(putRes.status, await putRes.text(), "YOUTUBE_CHUNK_FAILED");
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

  // Step 3: Optional custom thumbnail upload
  if (ctx.coverKey) {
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
          body: coverBuf
        },
        undefined,
        fetchFn
      );
      if (!thumbRes.ok) {
        console.warn(`[youtube] Thumbnail upload returned ${thumbRes.status} for ${videoId}`);
      }
    }
  }

  // Step 4: Read back actual privacy & processing status (important for unverified GCP apps)
  const checkRes = await fetchWithTimeout(
    `https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`,
    {
      headers: { Authorization: `Bearer ${ctx.accessToken}` }
    },
    undefined,
    fetchFn
  );

  let actualPrivacy: string | null = null;
  let actualProcessingStatus: string | null = null;
  let aiLabelVerified: boolean | null = null;

  if (checkRes.ok) {
    const checkText = await checkRes.text();
    const checkData = safeJsonParse<{
      items?: Array<{
        status?: {
          privacyStatus?: string;
          containsSyntheticMedia?: boolean;
          uploadStatus?: string;
          rejectionReason?: string;
          failureReason?: string;
        };
        processingDetails?: {
          processingStatus?: string;
        };
      }>;
    }>(checkText, { code: "YOUTUBE_READBACK_BAD_JSON", retryable: true });
    const item = checkData.items?.[0];
    if (item) {
      const uploadStatus = item.status?.uploadStatus;
      if (uploadStatus === "rejected" || uploadStatus === "failed") {
        throw new ProviderError({
          code: `YOUTUBE_UPLOAD_${uploadStatus.toUpperCase()}`,
          message: `YouTube ${uploadStatus} video: ${item.status?.rejectionReason || item.status?.failureReason || "unknown reason"}`,
          retryable: false
        });
      }
      actualPrivacy = item.status?.privacyStatus ?? null;
      actualProcessingStatus =
        item.processingDetails?.processingStatus ?? uploadStatus ?? null;
      if (typeof item.status?.containsSyntheticMedia === "boolean") {
        aiLabelVerified = item.status.containsSyntheticMedia;
      }
    }
  }

  const finalStatus = meta.publishAt ? "scheduled" : "published";
  return {
    status: finalStatus,
    remoteId: videoId,
    publishedUrl: `https://www.youtube.com/watch?v=${videoId}`,
    actualPrivacy,
    actualProcessingStatus,
    aiLabelVerified
  };
}
