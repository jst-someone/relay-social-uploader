import { config, getRedirectUri } from "../config.js";
import { fetchTextWithTimeout, safeJsonParse } from "../http.js";
import type { InstagramMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

// Instagram API with Instagram Login (separate from Facebook Page Login)
export const INSTAGRAM_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish"
];
const TOKEN_REFRESH_TIMEOUT_MS = 20_000;

function graphBase(): string {
  return `https://graph.instagram.com/${config.instagram.graphVersion}`;
}

export function buildInstagramAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.instagram.appId,
    redirect_uri: getRedirectUri("instagram"),
    response_type: "code",
    scope: INSTAGRAM_SCOPES.join(","),
    state
  });
  return `https://www.instagram.com/oauth/authorize?${params.toString()}`;
}

export async function exchangeInstagramCode(
  code: string,
  fetchFn: typeof fetch = fetch
): Promise<{ accessToken: string; expiresIn: number; userId: string }> {
  // Step 1: Exchange code for short-lived token
  const { res: shortRes, text: shortText } = await fetchTextWithTimeout(
    "https://api.instagram.com/oauth/access_token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.instagram.appId,
        client_secret: config.instagram.appSecret,
        grant_type: "authorization_code",
        redirect_uri: getRedirectUri("instagram"),
        code
      })
    },
    TOKEN_REFRESH_TIMEOUT_MS,
    fetchFn
  );
  if (!shortRes.ok) throw classifyHttpError(shortRes.status, shortText, "IG_TOKEN_EXCHANGE_FAILED");

  const shortData = safeJsonParse<{ access_token?: unknown; user_id?: unknown }>(shortText, {
    code: "IG_TOKEN_BAD_JSON",
    retryable: true
  });
  if (typeof shortData.access_token !== "string" || !shortData.access_token || shortData.user_id == null) {
    throw new ProviderError({
      code: "IG_TOKEN_INVALID_SHAPE",
      message: "Instagram token exchange returned missing access_token or user_id."
    });
  }

  // Step 2: Exchange short-lived token for long-lived (~60 day) token
  // Per Meta Instagram Login docs, ig_exchange_token uses GET with query parameters
  // (logger redacts client_secret and access_token before recording).
  const longUrl = new URL("https://graph.instagram.com/access_token");
  longUrl.searchParams.set("grant_type", "ig_exchange_token");
  longUrl.searchParams.set("client_secret", config.instagram.appSecret);
  longUrl.searchParams.set("access_token", shortData.access_token);

  const { res: longRes, text: longText } = await fetchTextWithTimeout(
    longUrl.toString(),
    {},
    TOKEN_REFRESH_TIMEOUT_MS,
    fetchFn
  );
  if (!longRes.ok) throw classifyHttpError(longRes.status, longText, "IG_LONG_LIVED_EXCHANGE_FAILED");

  const longData = safeJsonParse<{ access_token?: unknown; expires_in?: unknown }>(longText, {
    code: "IG_LONG_LIVED_BAD_JSON",
    retryable: true
  });
  if (typeof longData.access_token !== "string" || !longData.access_token) {
    throw new ProviderError({
      code: "IG_LONG_LIVED_INVALID_SHAPE",
      message: "Instagram long-lived token exchange returned missing access_token."
    });
  }
  const expiresInNum = Number(longData.expires_in);
  return {
    accessToken: longData.access_token,
    expiresIn: Number.isFinite(expiresInNum) && expiresInNum > 0 ? expiresInNum : 60 * 24 * 60 * 60,
    userId: String(shortData.user_id)
  };
}

export async function refreshInstagramLongLivedToken(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<{ accessToken: string; expiresIn: number }> {
  // Per Meta Instagram Login docs, ig_refresh_token uses GET with query parameters.
  const url = new URL("https://graph.instagram.com/refresh_access_token");
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", accessToken);

  const { res, text } = await fetchTextWithTimeout(
    url.toString(),
    { signal },
    TOKEN_REFRESH_TIMEOUT_MS,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "IG_REFRESH_FAILED");
  const data = safeJsonParse<{ access_token?: unknown; expires_in?: unknown }>(text, {
    code: "IG_REFRESH_BAD_JSON",
    retryable: false
  });
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new ProviderError({
      code: "IG_REFRESH_INVALID_SHAPE",
      message: "Instagram token refresh returned missing access_token.",
      retryable: false
    });
  }
  const expiresInNum = Number(data.expires_in);
  return {
    accessToken: data.access_token,
    expiresIn: Number.isFinite(expiresInNum) && expiresInNum > 0 ? expiresInNum : 60 * 24 * 60 * 60
  };
}

export async function fetchInstagramProfile(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{ id: string; name: string; username: string | null; avatarUrl: string | null }> {
  const url = new URL(`${graphBase()}/me`);
  url.searchParams.set("fields", "user_id,username,name,profile_picture_url,account_type");

  const { res, text } = await fetchTextWithTimeout(
    url.toString(),
    { headers: { Authorization: `Bearer ${accessToken}` } },
    undefined,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "IG_PROFILE_FETCH_FAILED");

  const data = safeJsonParse<{
    user_id?: unknown;
    id?: unknown;
    username?: unknown;
    name?: unknown;
    profile_picture_url?: unknown;
  }>(text, { code: "IG_PROFILE_BAD_JSON", retryable: true });
  const rawId = data.user_id ?? data.id;
  if (rawId == null || (typeof rawId !== "string" && typeof rawId !== "number") || !String(rawId).trim()) {
    throw new ProviderError({
      code: "IG_PROFILE_INVALID_SHAPE",
      message: "Instagram profile response is missing user_id and id."
    });
  }
  const username = typeof data.username === "string" && data.username ? data.username : null;
  const name = typeof data.name === "string" && data.name ? data.name : username ?? "Instagram Account";
  return {
    id: String(rawId),
    name,
    username: username ? `@${username.replace(/^@/, "")}` : null,
    avatarUrl: typeof data.profile_picture_url === "string" ? data.profile_picture_url : null
  };
}

export async function publishToInstagram(ctx: PostJobContext): Promise<PublishOutcome> {
  const fetchFn = ctx.fetchFn ?? fetch;
  const meta = ctx.metadata as unknown as InstagramMetadata;

  // Step 1: Create Reel media container pointing at 2-hour presigned B2 GET URL
  let containerId = ctx.containerId;
  if (!containerId) {
    const videoUrl = await ctx.getSignedVideoUrl(7200);
    const coverUrl = meta.coverUrl || (await ctx.getSignedCoverUrl(7200));

    const payload: Record<string, unknown> = {
      media_type: "REELS",
      video_url: videoUrl,
      caption: meta.caption ?? "",
      share_to_feed: meta.shareToFeed !== false,
      is_ai_generated: Boolean(meta.isAiGenerated)
    };
    if (coverUrl) {
      payload.cover_url = coverUrl;
    } else if (meta.thumbOffsetMs != null && meta.thumbOffsetMs >= 0) {
      payload.thumb_offset = Math.round(meta.thumbOffsetMs);
    }
    if (Array.isArray(meta.collaborators) && meta.collaborators.length > 0) {
      payload.collaborators = meta.collaborators.slice(0, 3);
    }
    if (Array.isArray(meta.userTags) && meta.userTags.length > 0) {
      payload.user_tags = meta.userTags.map((username) => ({
        username: username.replace(/^@/, "")
      }));
    }
    if (meta.locationId) payload.location_id = meta.locationId;
    if (meta.audioName) payload.audio_name = meta.audioName;

    const { res: createRes, text: createText } = await fetchTextWithTimeout(
      `${graphBase()}/${encodeURIComponent(ctx.platformAccountId)}/media`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: ctx.signal
      },
      undefined,
      fetchFn
    );
    if (!createRes.ok) throw classifyHttpError(createRes.status, createText, "IG_CONTAINER_FAILED");

    const createData = safeJsonParse<{ id?: unknown }>(createText, {
      code: "IG_CONTAINER_BAD_JSON",
      needsCheck: true
    });
    if (typeof createData.id !== "string" || !createData.id) {
      throw new ProviderError({
        code: "IG_NO_CONTAINER_ID",
        message: "Instagram did not return a valid container ID.",
        needsCheck: true
      });
    }
    containerId = createData.id;
    await ctx.saveProgress({ status: "processing", containerId });
  }

  // Step 2: Poll container status until FINISHED (token in Authorization header, not query string)
  const statusUrl = new URL(`${graphBase()}/${encodeURIComponent(containerId)}`);
  statusUrl.searchParams.set("fields", "status_code,status");

  const { res: statusRes, text: statusText } = await fetchTextWithTimeout(
    statusUrl.toString(),
    { headers: { Authorization: `Bearer ${ctx.accessToken}` }, signal: ctx.signal },
    undefined,
    fetchFn
  );
  if (!statusRes.ok) throw classifyHttpError(statusRes.status, statusText, "IG_STATUS_CHECK_FAILED");

  const statusData = safeJsonParse<{ status_code?: string; status?: string }>(statusText, {
    code: "IG_STATUS_BAD_JSON",
    retryable: true
  });
  const statusCode = statusData.status_code ?? "IN_PROGRESS";

  if (statusCode === "ERROR" || statusCode === "EXPIRED") {
    throw new ProviderError({
      code: `IG_CONTAINER_${statusCode}`,
      message: statusData.status || `Instagram media container ended in state ${statusCode}.`,
      retryable: false
    });
  }

  if (statusCode === "IN_PROGRESS") {
    return {
      status: "processing",
      actualProcessingStatus: statusCode,
      nextPollDelayMs: 10_000
    };
  }

  // If container is already PUBLISHED (e.g. after timeout retry), avoid double publish
  if (statusCode === "PUBLISHED") {
    if (ctx.remoteId) {
      return {
        status: "published",
        remoteId: ctx.remoteId,
        actualProcessingStatus: statusCode
      };
    }
    throw new ProviderError({
      code: "IG_ALREADY_PUBLISHED_UNKNOWN_ID",
      message:
        "Instagram reports this container is already PUBLISHED, but no media ID was saved locally. Confirm on Instagram and click 'It's live — mark published' to avoid duplicate posting.",
      needsCheck: true
    });
  }

  if (statusCode !== "FINISHED" && statusCode !== "PUBLISHED") {
    return {
      status: "processing",
      actualProcessingStatus: statusCode,
      nextPollDelayMs: 10_000
    };
  }

  // Step 3: Publish the container
  let mediaId = ctx.remoteId;
  if (!mediaId) {
    let pubRes: Response;
    let pubText: string;
    try {
      const result = await fetchTextWithTimeout(
        `${graphBase()}/${encodeURIComponent(ctx.platformAccountId)}/media_publish`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ctx.accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ creation_id: containerId }),
          signal: ctx.signal
        },
        undefined,
        fetchFn
      );
      pubRes = result.res;
      pubText = result.text;
    } catch (err) {
      if (ctx.signal?.aborted) {
        throw new ProviderError({
          code: "LOCK_LOST",
          message: "Job lock lost during Instagram media_publish.",
          retryable: false
        });
      }
      throw new ProviderError({
        code: "IG_PUBLISH_TIMEOUT",
        message: `Publish request timed out or failed mid-flight: ${err instanceof Error ? err.message : "network error"}. Check Instagram before retrying to prevent duplicate post.`,
        needsCheck: true
      });
    }

    if (!pubRes.ok) {
      if (pubRes.status >= 500) {
        throw new ProviderError({
          code: `IG_PUBLISH_${pubRes.status}`,
          message: `Instagram publish returned ${pubRes.status}: ${pubText.slice(0, 300)}`,
          needsCheck: true
        });
      }
      throw classifyHttpError(pubRes.status, pubText, "IG_PUBLISH_FAILED");
    }
    const pubData = safeJsonParse<{ id?: string }>(pubText, {
      code: "IG_PUBLISH_BAD_JSON",
      needsCheck: true
    });
    mediaId = typeof pubData.id === "string" && pubData.id ? pubData.id : null;
  }

  if (!mediaId) {
    throw new ProviderError({
      code: "IG_MISSING_MEDIA_ID",
      message: "Instagram media_publish succeeded without returning a media ID.",
      needsCheck: true
    });
  }

  // Read back permalink & is_ai_generated flag (token in header, not query string)
  let publishedUrl: string | null = null;
  let aiLabelVerified: boolean | null = null;
  const infoUrl = new URL(`${graphBase()}/${encodeURIComponent(mediaId)}`);
  infoUrl.searchParams.set("fields", "permalink,is_ai_generated");
  try {
    const { res: infoRes, text: infoText } = await fetchTextWithTimeout(
      infoUrl.toString(),
      { headers: { Authorization: `Bearer ${ctx.accessToken}` }, signal: ctx.signal },
      15_000,
      fetchFn
    );
    if (infoRes.ok) {
      const info = safeJsonParse<{ permalink?: string; is_ai_generated?: boolean }>(infoText, {
        code: "IG_INFO_BAD_JSON"
      });
      publishedUrl = info.permalink ?? null;
      if (typeof info.is_ai_generated === "boolean") {
        aiLabelVerified = info.is_ai_generated;
      }
    }
  } catch {
    // Non-fatal: media is already published; permalink read-back is best-effort
  }

  return {
    status: "published",
    remoteId: mediaId,
    publishedUrl,
    actualProcessingStatus: "PUBLISHED",
    aiLabelVerified
  };
}
