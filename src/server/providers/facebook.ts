import { config, getRedirectUri } from "../config.js";
import {
  coverMimeTypeFromKey,
  fetchTextWithTimeout,
  fetchWithTimeout,
  preflightMediaUrl,
  safeJsonParse,
  UPLOAD_FETCH_TIMEOUT_MS
} from "../http.js";
import type { FacebookMetadata } from "../../shared/types.js";
import { classifyHttpError, ProviderError, type PostJobContext, type PublishOutcome } from "./types.js";

export const FACEBOOK_CORE_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts"
];
export const FACEBOOK_OPTIONAL_SCOPES = ["business_management"];
export const FACEBOOK_SCOPES = [...FACEBOOK_CORE_SCOPES, ...FACEBOOK_OPTIONAL_SCOPES];

export function getFacebookRequestScopes(): string[] {
  if (process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT === "true") {
    return [...FACEBOOK_SCOPES];
  }
  return [...FACEBOOK_CORE_SCOPES];
}

const TOKEN_TIMEOUT_MS = 20_000;
const PAGE_FIELDS = "id,name,access_token,category,picture{url},tasks";
const MAX_BUSINESSES = 10;
const MAX_DEBUG_TARGETS = 50;
const MAX_TOKEN_RECOVERY = 50;
const MAX_GRAPH_PAGES = 10;
const DISCOVERY_CONCURRENCY = 4;
const DISCOVERY_DEADLINE_MS = 50_000; // <60s so OAuth callback finishes promptly

function remainingFetchTimeoutMs(deadlineMs: number, maxMs = TOKEN_TIMEOUT_MS): number {
  return Math.max(250, Math.min(maxMs, deadlineMs - Date.now()));
}

function makeDeadlineSignal(deadlineMs: number): AbortSignal {
  const remaining = Math.max(1, deadlineMs - Date.now());
  return AbortSignal.timeout(remaining);
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  deadlineMs: number,
  onTimeout: () => void,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  let timedOut = false;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      if (Date.now() >= deadlineMs) {
        if (!timedOut) {
          timedOut = true;
          onTimeout();
        }
        return;
      }
      const item = items[index++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function graphBase(): string {
  return `https://graph.facebook.com/${config.facebook.graphVersion}`;
}

export function buildFacebookAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.facebook.appId,
    redirect_uri: getRedirectUri("facebook"),
    response_type: "code",
    scope: getFacebookRequestScopes().join(","),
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
  tasks?: string[];
}

export interface FacebookPageDiscoveryDiagnostics {
  accountsCount: number;
  debugTargetCount: number;
  directNodeCount: number;
  businessCount: number;
  ownedPagesCount: number;
  clientPagesCount: number;
  uniqueDiscovered: number;
  recoveredTokenCount: number;
  droppedMissingToken: number;
  droppedMissingTask: number;
  usableCount: number;
  warnings: string[];
}

interface DiscoveredPageCandidate {
  id: string;
  name: string;
  accessToken: string | null;
  category?: string;
  pictureUrl?: string | null;
  tasks?: string[];
}

function isAllowedGraphNextUrl(rawNext: string): boolean {
  try {
    const u = new URL(rawNext);
    return u.protocol === "https:" && u.hostname === "graph.facebook.com";
  } catch {
    return false;
  }
}

async function fetchPagedGraphList(
  initialUrl: string,
  accessToken: string,
  fetchFn: typeof fetch,
  errorCode: string,
  deadlineMs?: number,
  onDeadline?: () => void
): Promise<unknown[]> {
  const out: unknown[] = [];
  let nextUrl: string | null = initialUrl;
  let pageCount = 0;

  while (nextUrl && pageCount < MAX_GRAPH_PAGES) {
    if (deadlineMs != null && Date.now() >= deadlineMs) {
      onDeadline?.();
      break;
    }
    if (!isAllowedGraphNextUrl(nextUrl)) break;
    pageCount++;
    let res: Response;
    let text: string;
    try {
      const timeoutMs = deadlineMs != null ? remainingFetchTimeoutMs(deadlineMs) : TOKEN_TIMEOUT_MS;
      const result = await fetchTextWithTimeout(
        nextUrl,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          ...(deadlineMs != null ? { signal: makeDeadlineSignal(deadlineMs) } : {})
        },
        timeoutMs,
        fetchFn
      );
      res = result.res;
      text = result.text;
    } catch (err) {
      if (deadlineMs != null && Date.now() >= deadlineMs) {
        onDeadline?.();
        return out;
      }
      throw err;
    }
    if (!res.ok) throw classifyHttpError(res.status, text, errorCode);

    const data = safeJsonParse<{
      data?: unknown;
      paging?: { next?: string };
    } | null>(text, { code: `${errorCode}_BAD_JSON`, retryable: true });

    if (data && typeof data === "object" && Array.isArray(data.data)) {
      out.push(...data.data);
    }
    const nextRaw =
      data && typeof data === "object" && typeof data.paging?.next === "string"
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
  return out;
}

function parsePageCandidate(rawItem: unknown): DiscoveredPageCandidate | null {
  if (!rawItem || typeof rawItem !== "object") return null;
  const p = rawItem as {
    id?: unknown;
    name?: unknown;
    access_token?: unknown;
    category?: unknown;
    picture?: { data?: { url?: unknown } };
    tasks?: unknown;
  };
  if (typeof p.id !== "string" || !p.id || typeof p.name !== "string" || !p.name) {
    return null;
  }
  const tasks = Array.isArray(p.tasks)
    ? p.tasks.filter((t): t is string => typeof t === "string")
    : undefined;
  return {
    id: p.id,
    name: p.name,
    accessToken: typeof p.access_token === "string" && p.access_token ? p.access_token : null,
    category: typeof p.category === "string" ? p.category : undefined,
    pictureUrl: typeof p.picture?.data?.url === "string" ? p.picture.data.url : null,
    tasks
  };
}

function mergeCandidate(
  map: Map<string, DiscoveredPageCandidate>,
  incoming: DiscoveredPageCandidate
): void {
  const existing = map.get(incoming.id);
  if (!existing) {
    map.set(incoming.id, incoming);
    return;
  }
  const chosenToken = existing.accessToken || incoming.accessToken || null;
  let mergedTasks: string[] | undefined;
  if (Array.isArray(existing.tasks) || Array.isArray(incoming.tasks)) {
    mergedTasks = Array.from(
      new Set([...(existing.tasks ?? []), ...(incoming.tasks ?? [])])
    );
  }
  map.set(incoming.id, {
    id: existing.id,
    name: existing.name || incoming.name,
    accessToken: chosenToken,
    category: existing.category ?? incoming.category,
    pictureUrl: existing.pictureUrl ?? incoming.pictureUrl ?? null,
    tasks: mergedTasks
  });
}

function hasPublishTask(tasks?: string[]): boolean {
  // If Meta explicitly returns an empty tasks array, the user cannot publish to this Page
  if (Array.isArray(tasks)) {
    return tasks.includes("MANAGE") || tasks.includes("CREATE_CONTENT");
  }
  // If Meta omits tasks completely, do not reject a Page that carries a valid Page token
  return true;
}

export async function fetchFacebookPagesDetailed(
  userAccessToken: string,
  fetchFn: typeof fetch = fetch,
  options?: { deadlineMs?: number }
): Promise<{ pages: FacebookPageRecord[]; diagnostics: FacebookPageDiscoveryDiagnostics }> {
  const merged = new Map<string, DiscoveredPageCandidate>();
  const deadlineMs = Date.now() + Math.max(100, options?.deadlineMs ?? DISCOVERY_DEADLINE_MS);
  const diagnostics: FacebookPageDiscoveryDiagnostics = {
    accountsCount: 0,
    debugTargetCount: 0,
    directNodeCount: 0,
    businessCount: 0,
    ownedPagesCount: 0,
    clientPagesCount: 0,
    uniqueDiscovered: 0,
    recoveredTokenCount: 0,
    droppedMissingToken: 0,
    droppedMissingTask: 0,
    usableCount: 0,
    warnings: []
  };

  // Source 1: Classic direct Page roles via /me/accounts
  try {
    const accountsUrl = new URL(`${graphBase()}/me/accounts`);
    accountsUrl.searchParams.set("fields", PAGE_FIELDS);
    accountsUrl.searchParams.set("limit", "100");
    const rawItems = await fetchPagedGraphList(
      accountsUrl.toString(),
      userAccessToken,
      fetchFn,
      "FB_PAGES_FETCH_FAILED",
      deadlineMs,
      () => diagnostics.warnings.push("Discovery deadline reached while scanning /me/accounts (partial results returned).")
    );
    for (const raw of rawItems) {
      const parsed = parsePageCandidate(raw);
      if (!parsed) continue;
      diagnostics.accountsCount++;
      mergeCandidate(merged, parsed);
    }
  } catch (err) {
    if (err instanceof ProviderError && err.needsReconnect) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.warnings.push(`/me/accounts failed: ${msg.slice(0, 160)}`);
  }

  // Source 2: /debug_token granular_scopes target_ids (Pages selected on consent screen)
  if (config.facebook.appId && config.facebook.appSecret && Date.now() < deadlineMs) {
    try {
      const debugUrl = new URL(`${graphBase()}/debug_token`);
      debugUrl.searchParams.set("input_token", userAccessToken);
      const { res: dbgRes, text: dbgText } = await fetchTextWithTimeout(
        debugUrl.toString(),
        {
          headers: {
            Authorization: `Bearer ${config.facebook.appId}|${config.facebook.appSecret}`
          },
          signal: makeDeadlineSignal(deadlineMs)
        },
        remainingFetchTimeoutMs(deadlineMs),
        fetchFn
      );
      if (dbgRes.ok) {
        const dbg = safeJsonParse<{
          data?: {
            is_valid?: boolean;
            granular_scopes?: Array<{ scope?: string; target_ids?: unknown }>;
            error?: { message?: string };
          };
        } | null>(dbgText, { code: "FB_DEBUG_TOKEN_BAD_JSON", retryable: true });

        if (dbg?.data?.is_valid === false) {
          throw new ProviderError({
            code: "FB_TOKEN_INVALID",
            message: dbg.data.error?.message || "Facebook token returned invalid from Meta debug_token.",
            needsReconnect: true
          });
        }

        const targetIds = new Set<string>();
        const granular = Array.isArray(dbg?.data?.granular_scopes) ? dbg.data.granular_scopes : [];
        for (const gs of granular) {
          if (
            gs &&
            (gs.scope === "pages_manage_posts" ||
              gs.scope === "pages_read_engagement" ||
              gs.scope === "pages_show_list") &&
            Array.isArray(gs.target_ids)
          ) {
            for (const id of gs.target_ids) {
              if (typeof id === "string" && id) targetIds.add(id);
            }
          }
        }
        diagnostics.debugTargetCount = targetIds.size;
        const missingTargetIds = Array.from(targetIds)
          .filter((pageId) => !merged.get(pageId)?.accessToken)
          .slice(0, MAX_DEBUG_TARGETS);
        if (targetIds.size > MAX_DEBUG_TARGETS) {
          diagnostics.warnings.push(`debug_token returned ${targetIds.size} targets; capped scan at ${MAX_DEBUG_TARGETS}.`);
        }

        await runWithConcurrency(
          missingTargetIds,
          DISCOVERY_CONCURRENCY,
          deadlineMs,
          () => diagnostics.warnings.push("Discovery deadline reached while scanning debug_token target Pages (partial results returned)."),
          async (pageId) => {
            try {
              const nodeUrl = new URL(`${graphBase()}/${encodeURIComponent(pageId)}`);
              nodeUrl.searchParams.set("fields", PAGE_FIELDS);
              const { res: nodeRes, text: nodeText } = await fetchTextWithTimeout(
                nodeUrl.toString(),
                {
                  headers: { Authorization: `Bearer ${userAccessToken}` },
                  signal: makeDeadlineSignal(deadlineMs)
                },
                remainingFetchTimeoutMs(deadlineMs),
                fetchFn
              );
              if (!nodeRes.ok) {
                const classified = classifyHttpError(nodeRes.status, nodeText, "FB_PAGE_NODE_FAILED");
                if (classified.needsReconnect) throw classified;
                diagnostics.warnings.push(`GET /${pageId} failed (HTTP ${nodeRes.status})`);
                return;
              }
              const parsed = parsePageCandidate(
                safeJsonParse<unknown>(nodeText, { code: "FB_PAGE_NODE_BAD_JSON", retryable: true })
              );
              if (parsed) {
                diagnostics.directNodeCount++;
                mergeCandidate(merged, parsed);
              }
            } catch (err) {
              if (err instanceof ProviderError && err.needsReconnect) throw err;
              diagnostics.warnings.push(
                `GET /${pageId} error: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`
              );
            }
          }
        );
      } else {
        diagnostics.warnings.push(`/debug_token returned HTTP ${dbgRes.status}`);
      }
    } catch (err) {
      if (err instanceof ProviderError && err.needsReconnect) throw err;
      diagnostics.warnings.push(
        `/debug_token error: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`
      );
    }
  }

  // Source 3: Opt-in Business Portfolio owned_pages & client_pages via /me/businesses
  if (Date.now() < deadlineMs && process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT === "true") {
    try {
      const bizUrl = new URL(`${graphBase()}/me/businesses`);
      bizUrl.searchParams.set("fields", "id,name");
      bizUrl.searchParams.set("limit", "100");
      const bizItems = await fetchPagedGraphList(
        bizUrl.toString(),
        userAccessToken,
        fetchFn,
        "FB_BUSINESSES_FETCH_FAILED",
        deadlineMs,
        () => diagnostics.warnings.push("Discovery deadline reached while scanning /me/businesses (partial results returned).")
      );
      const bizIds: string[] = [];
      for (const rawBiz of bizItems) {
        if (rawBiz && typeof rawBiz === "object") {
          const b = rawBiz as { id?: unknown };
          if (typeof b.id === "string" && b.id && !bizIds.includes(b.id)) {
            bizIds.push(b.id);
          }
        }
        if (bizIds.length >= MAX_BUSINESSES) break;
      }
      if (bizItems.length > MAX_BUSINESSES) {
        diagnostics.warnings.push(`Found ${bizItems.length} businesses; capped scan at ${MAX_BUSINESSES}.`);
      }
      diagnostics.businessCount = bizIds.length;

      const jobs: Array<{ bizId: string; edge: "owned_pages" | "client_pages" }> = [];
      for (const bizId of bizIds) {
        jobs.push({ bizId, edge: "owned_pages" });
        jobs.push({ bizId, edge: "client_pages" });
      }
      await runWithConcurrency(
        jobs,
        DISCOVERY_CONCURRENCY,
        deadlineMs,
        () => diagnostics.warnings.push("Discovery deadline reached while scanning Business Portfolio Pages (partial results returned)."),
        async ({ bizId, edge }) => {
          try {
            const edgeUrl = new URL(`${graphBase()}/${encodeURIComponent(bizId)}/${edge}`);
            edgeUrl.searchParams.set("fields", PAGE_FIELDS);
            edgeUrl.searchParams.set("limit", "100");
            const rawPages = await fetchPagedGraphList(
              edgeUrl.toString(),
              userAccessToken,
              fetchFn,
              `FB_${edge.toUpperCase()}_FAILED`,
              deadlineMs,
              () => diagnostics.warnings.push(`Discovery deadline reached while scanning /${bizId}/${edge} (partial results returned).`)
            );
            for (const raw of rawPages) {
              const parsed = parsePageCandidate(raw);
              if (!parsed) continue;
              if (edge === "owned_pages") diagnostics.ownedPagesCount++;
              else diagnostics.clientPagesCount++;
              mergeCandidate(merged, parsed);
            }
          } catch (err) {
            if (err instanceof ProviderError && err.needsReconnect) throw err;
            diagnostics.warnings.push(
              `/${bizId}/${edge} failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`
            );
          }
        }
      );
    } catch (err) {
      if (err instanceof ProviderError && err.needsReconnect) throw err;
      diagnostics.warnings.push(
        `business_management optional lookup skipped: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`
      );
    }
  } else if (process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT !== "true") {
    diagnostics.warnings.push("business_management opt-in is off (set FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT=true to scan Business Portfolios).");
  }

  diagnostics.uniqueDiscovered = merged.size;

  // Fallback: recover missing Page access_token via bounded concurrent GET /{page-id}?fields=access_token
  const candidatesNeedingToken = Array.from(merged.values())
    .filter((c) => !c.accessToken)
    .slice(0, MAX_TOKEN_RECOVERY);
  await runWithConcurrency(
    candidatesNeedingToken,
    DISCOVERY_CONCURRENCY,
    deadlineMs,
    () => diagnostics.warnings.push("Discovery deadline reached while recovering missing Page tokens (partial results returned)."),
    async (candidate) => {
      try {
        const tokUrl = new URL(`${graphBase()}/${encodeURIComponent(candidate.id)}`);
        tokUrl.searchParams.set("fields", "access_token");
        const { res: tokRes, text: tokText } = await fetchTextWithTimeout(
          tokUrl.toString(),
          {
            headers: { Authorization: `Bearer ${userAccessToken}` },
            signal: makeDeadlineSignal(deadlineMs)
          },
          remainingFetchTimeoutMs(deadlineMs),
          fetchFn
        );
        if (!tokRes.ok) {
          const classified = classifyHttpError(tokRes.status, tokText, "FB_PAGE_TOKEN_FAILED");
          if (classified.needsReconnect) throw classified;
          return;
        }
        const parsedTok = safeJsonParse<{ access_token?: unknown } | null>(tokText, {
          code: "FB_PAGE_TOKEN_BAD_JSON",
          retryable: true
        });
        if (parsedTok && typeof parsedTok.access_token === "string" && parsedTok.access_token) {
          candidate.accessToken = parsedTok.access_token;
          diagnostics.recoveredTokenCount++;
        }
      } catch (err) {
        if (err instanceof ProviderError && err.needsReconnect) throw err;
      }
    }
  );

  const pages: FacebookPageRecord[] = [];
  for (const candidate of merged.values()) {
    if (!candidate.accessToken) {
      diagnostics.droppedMissingToken++;
      continue;
    }
    if (!hasPublishTask(candidate.tasks)) {
      diagnostics.droppedMissingTask++;
      continue;
    }
    pages.push({
      id: candidate.id,
      name: candidate.name,
      accessToken: candidate.accessToken,
      category: candidate.category,
      pictureUrl: candidate.pictureUrl ?? null,
      tasks: candidate.tasks
    });
  }
  diagnostics.usableCount = pages.length;

  console.info(
    `[facebook] Page discovery: me/accounts=${diagnostics.accountsCount}, debug_targets=${diagnostics.debugTargetCount}, direct_nodes=${diagnostics.directNodeCount}, businesses=${diagnostics.businessCount}, owned_pages=${diagnostics.ownedPagesCount}, client_pages=${diagnostics.clientPagesCount}, unique=${diagnostics.uniqueDiscovered}, recovered_tokens=${diagnostics.recoveredTokenCount}, dropped_missing_token=${diagnostics.droppedMissingToken}, dropped_missing_task=${diagnostics.droppedMissingTask}, usable=${diagnostics.usableCount}` +
      (diagnostics.warnings.length > 0 ? ` warnings=[${diagnostics.warnings.join(" | ")}]` : "")
  );

  // If every single source failed with non-auth errors and zero Pages were found, surface the error
  if (diagnostics.uniqueDiscovered === 0 && diagnostics.warnings.some((w) => w.startsWith("/me/accounts failed:"))) {
    throw new ProviderError({
      code: "FB_PAGES_DISCOVERY_FAILED",
      message: `Could not discover Facebook Pages (${diagnostics.warnings.join("; ")}). Check Meta app permissions and reconnect.`
    });
  }

  return { pages, diagnostics };
}

export async function fetchFacebookPages(
  userAccessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<FacebookPageRecord[]> {
  const { pages } = await fetchFacebookPagesDetailed(userAccessToken, fetchFn);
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
    await preflightMediaUrl(signedUrl, ctx.sizeBytes, fetchFn, ctx.signal);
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

  // Optional thumbnail upload via Video Thumbnails API (only once right after finish; never fail live Reel)
  if (ctx.coverKey && !alreadyFinished) {
    try {
      const coverBuf = await ctx.getCoverBuffer();
      if (coverBuf) {
        const coverMime = coverMimeTypeFromKey(ctx.coverKey);
        const coverExt = coverMime === "image/png" ? "png" : coverMime === "image/webp" ? "webp" : "jpg";
        const form = new FormData();
        form.append("source", new Blob([coverBuf], { type: coverMime }), `cover.${coverExt}`);
        form.append("is_preferred", "true");
        form.append("access_token", ctx.accessToken);
        const thumbRes = await fetchWithTimeout(
          `${graphBase()}/${encodeURIComponent(videoId)}/thumbnails`,
          {
            method: "POST",
            body: form,
            signal: ctx.signal
          },
          undefined,
          fetchFn
        );
        await thumbRes.body?.cancel?.().catch(() => undefined);
        if (!thumbRes.ok) {
          console.warn(`[facebook] Thumbnail upload returned ${thumbRes.status} for ${videoId}`);
        }
      }
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      console.warn(`[facebook] Thumbnail upload failed for ${videoId} (continuing):`, err instanceof Error ? err.message : err);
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

  // Provider-confirmed transition:
  // - DRAFT stays draft_sent.
  // - SCHEDULED requires publishing_phase === 'complete' before marking published.
  // - PUBLISHED (especially after post-now on a previously finished remote DRAFT/SCHEDULED Reel)
  //   must NEVER falsely report "published" when Meta explicitly reports a non-complete publishing_phase.
  if (meta.videoState !== "DRAFT" && meta.videoState !== "SCHEDULED" && alreadyFinished && pubPhase && pubPhase !== "complete") {
    throw new ProviderError({
      code: "FB_REMOTE_NOT_PUBLISHED",
      message: `Facebook reports publishing_phase="${pubPhase}" (not complete). If this Reel was originally uploaded as a draft or scheduled post, publish it from Meta Business Suite.`,
      needsCheck: true
    });
  }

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
