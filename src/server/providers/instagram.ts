import { config, getRedirectUri } from "../config.js";
import { fetchTextWithTimeout, safeJsonParse } from "../http.js";
import type { InstagramMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

// Instagram API with Unified Login (Facebook Login for Business + config_id)
// Permissions are configured in the Meta App Dashboard configuration — never sent as `scope` on the auth URL.
export const INSTAGRAM_SCOPES = ["instagram_basic", "instagram_content_publish"];
const TOKEN_TIMEOUT_MS = 20_000;

export interface InstagramAccountRecord {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
}

function graphBase(): string {
  return `https://graph.facebook.com/${config.facebook.graphVersion}`;
}

export function buildInstagramAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.facebook.appId,
    config_id: config.instagram.configId,
    redirect_uri: getRedirectUri("instagram"),
    response_type: "code",
    state
  });
  return `https://www.facebook.com/${config.facebook.graphVersion}/dialog/oauth?${params.toString()}`;
}

export async function exchangeInstagramCode(
  code: string,
  fetchFn: typeof fetch = fetch
): Promise<{ accessToken: string; expiresIn: number | null }> {
  // Per Meta Unified Login / Facebook Login for Business docs:
  // Exchange code server-side at graph.facebook.com/{version}/oauth/access_token.
  // Secret and access token must never be logged (logger redacts client_secret and access_token).
  const url = new URL(`${graphBase()}/oauth/access_token`);
  url.searchParams.set("client_id", config.facebook.appId);
  url.searchParams.set("client_secret", config.facebook.appSecret);
  url.searchParams.set("redirect_uri", getRedirectUri("instagram"));
  url.searchParams.set("code", code);

  const { res, text } = await fetchTextWithTimeout(url.toString(), {}, TOKEN_TIMEOUT_MS, fetchFn);
  if (!res.ok) throw classifyHttpError(res.status, text, "IG_TOKEN_EXCHANGE_FAILED");

  const raw = safeJsonParse<Record<string, unknown> | null>(text, {
    code: "IG_TOKEN_BAD_JSON",
    retryable: true
  });
  if (!raw || typeof raw !== "object" || typeof raw.access_token !== "string" || !raw.access_token) {
    throw new ProviderError({
      code: "IG_TOKEN_INVALID_SHAPE",
      message: "Instagram Unified Login token exchange returned missing access_token."
    });
  }
  const expiresInNum = Number(raw.expires_in);
  // System-user access tokens configured with Expiration: Never omit expires_in (or return 0).
  const expiresIn = Number.isFinite(expiresInNum) && expiresInNum > 0 ? expiresInNum : null;
  return {
    accessToken: raw.access_token,
    expiresIn
  };
}

export async function fetchInstagramProfile(
  accessToken: string,
  igUserId: string,
  fetchFn: typeof fetch = fetch
): Promise<InstagramAccountRecord> {
  const url = new URL(`${graphBase()}/${encodeURIComponent(igUserId)}`);
  url.searchParams.set("fields", "id,username,name,profile_picture_url");

  const { res, text } = await fetchTextWithTimeout(
    url.toString(),
    { headers: { Authorization: `Bearer ${accessToken}` } },
    TOKEN_TIMEOUT_MS,
    fetchFn
  );
  if (!res.ok) throw classifyHttpError(res.status, text, "IG_PROFILE_FETCH_FAILED");

  const data = safeJsonParse<Record<string, unknown> | null>(text, {
    code: "IG_PROFILE_BAD_JSON",
    retryable: true
  });
  if (!data || typeof data !== "object") {
    throw new ProviderError({
      code: "IG_PROFILE_INVALID_SHAPE",
      message: "Instagram profile response was empty or invalid."
    });
  }
  const rawId = data.id ?? igUserId;
  if ((typeof rawId !== "string" && typeof rawId !== "number") || !String(rawId).trim()) {
    throw new ProviderError({
      code: "IG_PROFILE_INVALID_SHAPE",
      message: "Instagram profile response is missing id."
    });
  }
  const username = typeof data.username === "string" && data.username ? data.username : null;
  const name =
    typeof data.name === "string" && data.name
      ? data.name
      : username ?? `Instagram Account (${String(rawId)})`;
  return {
    id: String(rawId),
    name,
    username: username ? `@${username.replace(/^@/, "")}` : null,
    avatarUrl: typeof data.profile_picture_url === "string" ? data.profile_picture_url : null
  };
}

/**
 * Discovers Instagram professional account(s) granted to a Unified Login system-user token.
 * 1. Primary (documented Step 6): GET /me/assigned_instagram_accounts?fields=id,username,name,profile_picture_url
 * 2. Fallback: GET /debug_token granular_scopes target_ids for instagram_content_publish / instagram_basic,
 *    then GET /{ig-user-id}?fields=id,username,name,profile_picture_url for each discovered ID.
 */
export async function fetchInstagramAccounts(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<InstagramAccountRecord[]> {
  const accountsById = new Map<string, InstagramAccountRecord>();

  // Step 1: Primary Unified Login discovery endpoint
  const assignedUrl = new URL(`${graphBase()}/me/assigned_instagram_accounts`);
  assignedUrl.searchParams.set("fields", "id,username,name,profile_picture_url");
  assignedUrl.searchParams.set("limit", "100");
  const { res: assignedRes, text: assignedText } = await fetchTextWithTimeout(
    assignedUrl.toString(),
    { headers: { Authorization: `Bearer ${accessToken}` } },
    TOKEN_TIMEOUT_MS,
    fetchFn
  );
  if (assignedRes.ok) {
    const body = safeJsonParse<{ data?: unknown } | null>(assignedText, {
      code: "IG_ASSIGNED_BAD_JSON",
      retryable: true
    });
    const list = body && typeof body === "object" && Array.isArray(body.data) ? body.data : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const rawId = rec.id;
      if ((typeof rawId !== "string" && typeof rawId !== "number") || !String(rawId).trim()) continue;
      const id = String(rawId);
      const username = typeof rec.username === "string" && rec.username ? rec.username : null;
      const name = typeof rec.name === "string" && rec.name ? rec.name : username ?? `Instagram (${id})`;
      accountsById.set(id, {
        id,
        name,
        username: username ? `@${username.replace(/^@/, "")}` : null,
        avatarUrl: typeof rec.profile_picture_url === "string" ? rec.profile_picture_url : null
      });
    }
  } else {
    const classified = classifyHttpError(assignedRes.status, assignedText, "IG_ASSIGNED_AUTH_FAILED");
    if (classified.needsReconnect) throw classified;
  }

  // Step 2: Fallback via /debug_token granular_scopes target_ids when assigned list is empty
  if (accountsById.size === 0 && config.facebook.appId && config.facebook.appSecret) {
    const debugUrl = new URL(`${graphBase()}/debug_token`);
    debugUrl.searchParams.set("input_token", accessToken);
    const { res: dbgRes, text: dbgText } = await fetchTextWithTimeout(
      debugUrl.toString(),
      {
        headers: {
          Authorization: `Bearer ${config.facebook.appId}|${config.facebook.appSecret}`
        }
      },
      TOKEN_TIMEOUT_MS,
      fetchFn
    );
    if (dbgRes.ok) {
      const dbg = safeJsonParse<{
        data?: {
          is_valid?: boolean;
          granular_scopes?: Array<{ scope?: string; target_ids?: unknown }>;
        };
      } | null>(dbgText, { code: "IG_DEBUG_TOKEN_BAD_JSON", retryable: true });
      const scopes = dbg?.data?.granular_scopes;
      const targetIds = new Set<string>();
      if (Array.isArray(scopes)) {
        for (const gs of scopes) {
          if (
            gs &&
            (gs.scope === "instagram_content_publish" || gs.scope === "instagram_basic") &&
            Array.isArray(gs.target_ids)
          ) {
            for (const tid of gs.target_ids) {
              if ((typeof tid === "string" || typeof tid === "number") && String(tid).trim()) {
                targetIds.add(String(tid));
              }
            }
          }
        }
      }
      for (const igId of targetIds) {
        try {
          const profile = await fetchInstagramProfile(accessToken, igId, fetchFn);
          accountsById.set(profile.id, profile);
        } catch (err) {
          // If auth itself failed, bubble up immediately
          if (err instanceof ProviderError && err.needsReconnect) throw err;
          console.warn(
            `[instagram] Could not load profile for target_id ${igId}:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }
  }

  return Array.from(accountsById.values());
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
