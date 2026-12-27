import { config, getRedirectUri } from "../config.js";
import {
  coverMimeTypeFromKey,
  fetchTextWithTimeout,
  fetchWithTimeout,
  safeJsonParse,
  UPLOAD_FETCH_TIMEOUT_MS
} from "../http.js";
import type { FacebookMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

export const FACEBOOK_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts"
];
const TOKEN_TIMEOUT_MS = 20_000;

function graphBase(): string {
  return `https://graph.facebook.com/${config.facebook.graphVersion}`;
}

export function buildFacebookAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.facebook.appId,
    redirect_uri: getRedirectUri("facebook"),
    response_type: "code",
    scope: FACEBOOK_SCOPES.join(","),
    state
  });
  return `https://www.facebook.com/${config.facebook.graphVersion}/dialog/oauth?${params.toString()}`;
}

export async function exchangeFacebookCode(
  code: string,
  fetchFn: typeof fetch = fetch
): Promise<{ userAccessToken: string; expiresIn: number | null }> {
  const { res: shortRes, text: shortText } = await fetchTextWithTimeout(
    `${graphBase()}/oauth/access_token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.facebook.appId,
        client_secret: config.facebook.appSecret,
        redirect_uri: getRedirectUri("facebook"),
        code
      })
    },
    TOKEN_TIMEOUT_MS,
    fetchFn
  );
  if (!shortRes.ok) throw classifyHttpError(shortRes.status, shortText, "FB_TOKEN_EXCHANGE_FAILED");

  const shortData = safeJsonParse<{ access_token?: unknown }>(shortText, {
    code: "FB_TOKEN_BAD_JSON",
    retryable: true
  });
  if (typeof shortData.access_token !== "string" || !shortData.access_token) {
    throw new ProviderError({
      code: "FB_TOKEN_INVALID_SHAPE",
      message: "Facebook token exchange returned missing access_token."
    });
  }

  // Exchange for long-lived user token (~60 days); Page tokens minted from it do not expire automatically
  const { res: longRes, text: longText } = await fetchTextWithTimeout(
    `${graphBase()}/oauth/access_token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "fb_exchange_token",
        client_id: config.facebook.appId,
        client_secret: config.facebook.appSecret,
        fb_exchange_token: shortData.access_token
      })
    },
    TOKEN_TIMEOUT_MS,
    fetchFn
  );
  if (!longRes.ok) throw classifyHttpError(longRes.status, longText, "FB_LONG_LIVED_FAILED");

  const longData = safeJsonParse<{ access_token?: unknown; expires_in?: unknown }>(longText, {
    code: "FB_LONG_LIVED_BAD_JSON",
    retryable: true
  });
  if (typeof longData.access_token !== "string" || !longData.access_token) {
    throw new ProviderError({
      code: "FB_LONG_LIVED_INVALID_SHAPE",
      message: "Facebook long-lived token exchange returned missing access_token."
    });
  }
  const expNum = Number(longData.expires_in);
  return {
    userAccessToken: longData.access_token,
    expiresIn: Number.isFinite(expNum) && expNum > 0 ? expNum : null
  };
}

export interface FacebookPageRecord {
  id: string;
  name: string;
  accessToken: string;
  category?: string;
  pictureUrl?: string | null;
}

function isAllowedGraphNextUrl(rawNext: string): boolean {
  try {
    const u = new URL(rawNext);
    return u.protocol === "https:" && u.hostname === "graph.facebook.com";
  } catch {
    return false;
  }
}

export async function fetchFacebookPages(
  userAccessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<FacebookPageRecord[]> {
  const initialUrl = new URL(`${graphBase()}/me/accounts`);
  initialUrl.searchParams.set("fields", "id,name,access_token,category,picture{url}");
  initialUrl.searchParams.set("limit", "100");

  const pages: FacebookPageRecord[] = [];
  let nextUrl: string | null = initialUrl.toString();
  let pageCount = 0;

  while (nextUrl && pageCount < 10) {
    if (!isAllowedGraphNextUrl(nextUrl)) {
      break;
    }
    pageCount++;
    const { res, text } = await fetchTextWithTimeout(
      nextUrl,
      { headers: { Authorization: `Bearer ${userAccessToken}` } },
      undefined,
      fetchFn
    );
    if (!res.ok) throw classifyHttpError(res.status, text, "FB_PAGES_FETCH_FAILED");

    const data = safeJsonParse<{
      data?: unknown;
      paging?: { next?: string };
    } | null>(text, { code: "FB_PAGES_BAD_JSON", retryable: true });

    const items = data && typeof data === "object" && Array.isArray(data.data) ? data.data : [];
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const p = rawItem as {
        id?: unknown;
        name?: unknown;
        access_token?: unknown;
        category?: unknown;
        picture?: { data?: { url?: unknown } };
      };
      if (
        typeof p.id !== "string" ||
        !p.id ||
        typeof p.name !== "string" ||
        !p.name ||
        typeof p.access_token !== "string" ||
        !p.access_token
      ) {
        continue;
      }
      pages.push({
        id: p.id,
        name: p.name,
        accessToken: p.access_token,
        category: typeof p.category === "string" ? p.category : undefined,
        pictureUrl: typeof p.picture?.data?.url === "string" ? p.picture.data.url : null
      });
    }
    const nextRaw = data && typeof data === "object" && typeof data.paging?.next === "string"
      ? data.paging.next
      : null;
    if (nextRaw) {
      try {
        const u = new URL(nextRaw);
        u.searchParams.delete("access_token");
        nextUrl = u.toString();
      } catch {
        nextUrl = null;
      }
    } else {
      nextUrl = null;
    }
  }

  return pages;
}

export async function publishToFacebook(ctx: PostJobContext): Promise<PublishOutcome> {
  const fetchFn = ctx.fetchFn ?? fetch;
  const meta = ctx.metadata as unknown as FacebookMetadata;

  // Only upload cover once when finishing — never repeat on scheduled status polls
  const alreadyFinished = ctx.containerId === "finished";

  let videoId = ctx.remoteId;
  let uploadUrl = ctx.uploadSessionUrl;

  // Phase 1: Start Reel upload session
  if (!videoId) {
    const { res: startRes, text: startText } = await fetchTextWithTimeout(
      `${graphBase()}/${encodeURIComponent(ctx.platformAccountId)}/video_reels`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          upload_phase: "start",
          access_token: ctx.accessToken
        }),
        signal: ctx.signal
      },
      undefined,
      fetchFn
    );
    if (!startRes.ok) throw classifyHttpError(startRes.status, startText, "FB_REEL_START_FAILED");

    const startData = safeJsonParse<{ video_id?: unknown; upload_url?: unknown }>(startText, {
      code: "FB_START_BAD_JSON",
      needsCheck: true
    });
    if (
      typeof startData.video_id !== "string" ||
      !startData.video_id ||
      typeof startData.upload_url !== "string" ||
      !startData.upload_url
    ) {
      throw new ProviderError({
        code: "FB_MISSING_UPLOAD_URL",
        message: "Facebook video_reels start phase did not return video_id/upload_url.",
        needsCheck: true
      });
    }
    videoId = startData.video_id;
    uploadUrl = startData.upload_url;
    await ctx.saveProgress({
      status: "uploading",
      remoteId: videoId,
      uploadSessionUrl: uploadUrl,
      uploadOffset: 0
    });
  }

  // Phase 2: Upload via file_url header to rupload.facebook.com (zero local buffering)
  if (uploadUrl && ctx.uploadOffset < ctx.sizeBytes) {
    const signedUrl = await ctx.getSignedVideoUrl(7200);
    const { res: upRes, text: upText } = await fetchTextWithTimeout(
      uploadUrl,
      {
        method: "POST",
        headers: {
          Authorization: `OAuth ${ctx.accessToken}`,
          file_url: signedUrl
        },
        signal: ctx.signal
      },
      UPLOAD_FETCH_TIMEOUT_MS,
      fetchFn
    );
    if (!upRes.ok) throw classifyHttpError(upRes.status, upText, "FB_REEL_UPLOAD_FAILED");

    await ctx.saveProgress({
      status: "processing",
      uploadOffset: ctx.sizeBytes
    });
  }

  // Phase 3: Finish upload & set caption / state / AI flag (only once — guarded by containerId="finished")
  if (!alreadyFinished) {
    const finishBody: Record<string, unknown> = {
      upload_phase: "finish",
      video_id: videoId,
      video_state: meta.videoState || "PUBLISHED",
      description: meta.description ?? "",
      is_ai_generated: Boolean(meta.isAiGenerated),
      access_token: ctx.accessToken
    };
    if (meta.title?.trim()) finishBody.title = meta.title.trim();
    if (meta.place?.trim()) finishBody.place = meta.place.trim();
    if (meta.videoState === "SCHEDULED" && meta.scheduledPublishTime) {
      finishBody.scheduled_publish_time = Math.floor(Date.parse(meta.scheduledPublishTime) / 1000);
    }

    let finRes: Response;
    let finText: string;
    try {
      const result = await fetchTextWithTimeout(
        `${graphBase()}/${encodeURIComponent(ctx.platformAccountId)}/video_reels`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(finishBody),
          signal: ctx.signal
        },
        undefined,
        fetchFn
      );
      finRes = result.res;
      finText = result.text;
    } catch (err) {
      if (ctx.signal?.aborted) {
        throw new ProviderError({
          code: "LOCK_LOST",
          message: "Job lock lost during Facebook finish phase.",
          retryable: false
        });
      }
      throw new ProviderError({
        code: "FB_FINISH_TIMEOUT",
        message: `Facebook finish request timed out: ${err instanceof Error ? err.message : "network error"}. Check Page before retrying.`,
        needsCheck: true
      });
    }
    if (!finRes.ok) {
      if (finRes.status >= 500) {
        throw new ProviderError({
          code: `FB_FINISH_${finRes.status}`,
          message: `Facebook finish returned ${finRes.status}: ${finText.slice(0, 300)}`,
          needsCheck: true
        });
      }
      throw classifyHttpError(finRes.status, finText, "FB_REEL_FINISH_FAILED");
    }
    const finData = safeJsonParse<{ success?: boolean; message?: string }>(finText, {
      code: "FB_FINISH_BAD_JSON",
      needsCheck: true
    });
    if (finData.success === false) {
      throw new ProviderError({
        code: "FB_FINISH_REJECTED",
        message: finData.message || "Facebook rejected the Reel finish request (success=false).",
        retryable: false
      });
    }

    await ctx.saveProgress({ status: "processing", containerId: "finished" });
  }

  // Optional thumbnail upload via Video Thumbnails API (only once right after finish)
  if (ctx.coverKey && !alreadyFinished) {
    const coverBuf = await ctx.getCoverBuffer();
    if (coverBuf) {
      const coverMime = coverMimeTypeFromKey(ctx.coverKey);
      const coverExt = coverMime === "image/png" ? "png" : coverMime === "image/webp" ? "webp" : "jpg";
      const form = new FormData();
      form.append("source", new Blob([coverBuf], { type: coverMime }), `cover.${coverExt}`);
      form.append("is_preferred", "true");
      form.append("access_token", ctx.accessToken);
      await fetchWithTimeout(
        `${graphBase()}/${encodeURIComponent(videoId)}/thumbnails`,
        {
          method: "POST",
          body: form,
          signal: ctx.signal
        },
        undefined,
        fetchFn
      ).catch(() => undefined);
    }
  }

  // Phase 4: Poll Reel processing status (token in Authorization header, not query string)
  const pollUrl = new URL(`${graphBase()}/${encodeURIComponent(videoId)}`);
  pollUrl.searchParams.set("fields", "status,permalink_url");

  const { res: pollRes, text: pollText } = await fetchTextWithTimeout(
    pollUrl.toString(),
    { headers: { Authorization: `Bearer ${ctx.accessToken}` }, signal: ctx.signal },
    undefined,
    fetchFn
  );
  if (!pollRes.ok) throw classifyHttpError(pollRes.status, pollText, "FB_REEL_STATUS_FAILED");

  const pollData = safeJsonParse<{
    permalink_url?: string;
    status?: {
      video_status?: string;
      processing_phase?: { status?: string };
      publishing_phase?: { status?: string };
    };
  }>(pollText, { code: "FB_STATUS_BAD_JSON", retryable: true });

  const videoStatus = pollData.status?.video_status ?? "processing";
  const pubPhase = pollData.status?.publishing_phase?.status;

  if (videoStatus === "error") {
    throw new ProviderError({
      code: "FB_VIDEO_PROCESSING_ERROR",
      message: "Facebook reported an error while processing the Reel.",
      retryable: false
    });
  }

  // Never trust publishing_phase=complete while video_status is still processing/uploading/upload_complete
  const stillWorking =
    videoStatus === "processing" ||
    videoStatus === "uploading" ||
    videoStatus === "upload_complete" ||
    (videoStatus !== "ready" && pubPhase !== "complete");

  if (stillWorking) {
    return {
      status: "processing",
      remoteId: videoId,
      actualProcessingStatus: videoStatus,
      nextPollDelayMs: 10_000
    };
  }

  const publishedUrl = pollData.permalink_url
    ? pollData.permalink_url.startsWith("http")
      ? pollData.permalink_url
      : `https://www.facebook.com${pollData.permalink_url}`
    : `https://www.facebook.com/reel/${videoId}`;

  // Provider-confirmed transition: for SCHEDULED Reels, require publishing_phase === 'complete'
  // before marking published; never flip solely on local clock.
  const finalStatus =
    meta.videoState === "DRAFT"
      ? "draft_sent"
      : meta.videoState === "SCHEDULED"
      ? pubPhase === "complete"
        ? "published"
        : "scheduled"
      : "published";

  return {
    status: finalStatus,
    remoteId: videoId,
    publishedUrl,
    actualProcessingStatus: videoStatus,
    ...(finalStatus === "scheduled" ? { nextPollDelayMs: 120_000 } : {})
  };
}
