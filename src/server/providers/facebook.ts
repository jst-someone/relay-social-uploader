import { config, getRedirectUri } from "../config.js";
import { coverMimeTypeFromKey, fetchWithTimeout, safeJsonParse, UPLOAD_FETCH_TIMEOUT_MS } from "../http.js";
import type { FacebookMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

export const FACEBOOK_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts"
];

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
  const shortUrl = new URL(`${graphBase()}/oauth/access_token`);
  shortUrl.searchParams.set("client_id", config.facebook.appId);
  shortUrl.searchParams.set("client_secret", config.facebook.appSecret);
  shortUrl.searchParams.set("redirect_uri", getRedirectUri("facebook"));
  shortUrl.searchParams.set("code", code);

  const shortRes = await fetchFn(shortUrl.toString());
  const shortText = await shortRes.text();
  if (!shortRes.ok) throw classifyHttpError(shortRes.status, shortText, "FB_TOKEN_EXCHANGE_FAILED");

  const shortData = JSON.parse(shortText) as { access_token: string };

  // Exchange for long-lived user token (~60 days); Page tokens minted from it do not expire automatically
  const longUrl = new URL(`${graphBase()}/oauth/access_token`);
  longUrl.searchParams.set("grant_type", "fb_exchange_token");
  longUrl.searchParams.set("client_id", config.facebook.appId);
  longUrl.searchParams.set("client_secret", config.facebook.appSecret);
  longUrl.searchParams.set("fb_exchange_token", shortData.access_token);

  const longRes = await fetchFn(longUrl.toString());
  const longText = await longRes.text();
  if (!longRes.ok) throw classifyHttpError(longRes.status, longText, "FB_LONG_LIVED_FAILED");

  const longData = JSON.parse(longText) as { access_token: string; expires_in?: number };
  return {
    userAccessToken: longData.access_token,
    expiresIn: longData.expires_in ?? null
  };
}

export interface FacebookPageRecord {
  id: string;
  name: string;
  accessToken: string;
  category?: string;
  pictureUrl?: string | null;
}

export async function fetchFacebookPages(
  userAccessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<FacebookPageRecord[]> {
  const initialUrl = new URL(`${graphBase()}/me/accounts`);
  initialUrl.searchParams.set("fields", "id,name,access_token,category,picture{url}");
  initialUrl.searchParams.set("limit", "100");
  initialUrl.searchParams.set("access_token", userAccessToken);

  const pages: FacebookPageRecord[] = [];
  let nextUrl: string | null = initialUrl.toString();
  let pageCount = 0;

  while (nextUrl && pageCount < 10) {
    pageCount++;
    const res = await fetchWithTimeout(nextUrl, {}, undefined, fetchFn);
    const text = await res.text();
    if (!res.ok) throw classifyHttpError(res.status, text, "FB_PAGES_FETCH_FAILED");

    const data = safeJsonParse<{
      data?: Array<{
        id: string;
        name: string;
        access_token: string;
        category?: string;
        picture?: { data?: { url?: string } };
      }>;
      paging?: { next?: string };
    }>(text, { code: "FB_PAGES_BAD_JSON", retryable: true });

    for (const p of data.data ?? []) {
      pages.push({
        id: p.id,
        name: p.name,
        accessToken: p.access_token,
        category: p.category,
        pictureUrl: p.picture?.data?.url ?? null
      });
    }
    nextUrl = data.paging?.next ?? null;
  }

  return pages;
}

export async function publishToFacebook(ctx: PostJobContext): Promise<PublishOutcome> {
  const fetchFn = ctx.fetchFn ?? fetch;
  const meta = ctx.metadata as unknown as FacebookMetadata;

  let videoId = ctx.remoteId;
  let uploadUrl = ctx.uploadSessionUrl;

  // Phase 1: Start Reel upload session
  if (!videoId) {
    const startRes = await fetchFn(`${graphBase()}/${encodeURIComponent(ctx.platformAccountId)}/video_reels`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upload_phase: "start",
        access_token: ctx.accessToken
      })
    });
    const startText = await startRes.text();
    if (!startRes.ok) throw classifyHttpError(startRes.status, startText, "FB_REEL_START_FAILED");

    const startData = JSON.parse(startText) as { video_id?: string; upload_url?: string };
    if (!startData.video_id || !startData.upload_url) {
      throw new ProviderError({
        code: "FB_MISSING_UPLOAD_URL",
        message: "Facebook video_reels start phase did not return video_id/upload_url.",
        retryable: true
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
    const upRes = await fetchFn(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${ctx.accessToken}`,
        file_url: signedUrl
      }
    });
    const upText = await upRes.text();
    if (!upRes.ok) throw classifyHttpError(upRes.status, upText, "FB_REEL_UPLOAD_FAILED");

    await ctx.saveProgress({
      status: "processing",
      uploadOffset: ctx.sizeBytes
    });
  }

  // Phase 3: Finish upload & set caption / state / AI flag (only once — guarded by containerId="finished")
  if (ctx.containerId !== "finished") {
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
    try {
      finRes = await fetchWithTimeout(
        `${graphBase()}/${encodeURIComponent(ctx.platformAccountId)}/video_reels`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(finishBody)
        },
        undefined,
        fetchFn
      );
    } catch (err) {
      throw new ProviderError({
        code: "FB_FINISH_TIMEOUT",
        message: `Facebook finish request timed out: ${err instanceof Error ? err.message : "network error"}. Check Page before retrying.`,
        needsCheck: true
      });
    }
    const finText = await finRes.text();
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

  // Optional thumbnail upload via Video Thumbnails API
  if (ctx.coverKey) {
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
          body: form
        },
        undefined,
        fetchFn
      ).catch(() => undefined);
    }
  }

  // Phase 4: Poll Reel processing status
  const pollUrl = new URL(`${graphBase()}/${encodeURIComponent(videoId)}`);
  pollUrl.searchParams.set("fields", "status,permalink_url");
  pollUrl.searchParams.set("access_token", ctx.accessToken);

  const pollRes = await fetchFn(pollUrl.toString());
  const pollText = await pollRes.text();
  if (!pollRes.ok) throw classifyHttpError(pollRes.status, pollText, "FB_REEL_STATUS_FAILED");

  const pollData = JSON.parse(pollText) as {
    permalink_url?: string;
    status?: {
      video_status?: string;
      processing_phase?: { status?: string };
      publishing_phase?: { status?: string };
    };
  };

  const videoStatus = pollData.status?.video_status ?? "processing";
  const pubPhase = pollData.status?.publishing_phase?.status;

  if (videoStatus === "error") {
    throw new ProviderError({
      code: "FB_VIDEO_PROCESSING_ERROR",
      message: "Facebook reported an error while processing the Reel.",
      retryable: false
    });
  }

  const stillWorking =
    videoStatus === "processing" ||
    videoStatus === "uploading" ||
    videoStatus === "upload_complete" ||
    (videoStatus !== "ready" && pubPhase !== "complete");

  if (stillWorking && pubPhase !== "complete") {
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

  const finalStatus =
    meta.videoState === "SCHEDULED"
      ? "scheduled"
      : meta.videoState === "DRAFT"
      ? "draft_sent"
      : "published";

  return {
    status: finalStatus,
    remoteId: videoId,
    publishedUrl,
    actualProcessingStatus: videoStatus
  };
}
