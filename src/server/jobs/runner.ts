import crypto from "node:crypto";
import { getPool, query, withTransaction } from "../db.js";
import { recordLog } from "../logger.js";
import { createNotification } from "../notifications.js";
import {
  getObjectBuffer,
  getObjectRangeStream,
  getPresignedGetUrl
} from "../storage.js";
import {
  getValidToken,
  markAccountNeedsReconnect,
  NeedsReconnectError
} from "../tokens.js";
import type { Platform, PostStatus } from "../../shared/types.js";
import { formatAccountCompactLabel } from "../../shared/validation.js";
import { ProviderError, type PostJobContext, type PublishOutcome } from "../providers/types.js";
import { BodySizeExceededError } from "../http.js";
import { publishToYouTube } from "../providers/youtube.js";
import { publishToInstagram } from "../providers/instagram.js";
import { publishToFacebook } from "../providers/facebook.js";
import { publishToTikTok } from "../providers/tiktok.js";

export const MAX_JOB_ATTEMPTS = 5;
export const MAX_PROCESSING_POLLS = 120; // ~20 min at 10s poll intervals
export const STALE_LOCK_MINUTES = 6;
export const LOCK_HEARTBEAT_MS = 60_000;
const STORAGE_OP_TIMEOUT_MS = 30_000;
const MAX_HEARTBEAT_FAILURES = 4;

async function withAbortableTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  parentSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error(`${label} aborted.`));
  if (parentSignal?.aborted) {
    throw new ProviderError({ code: "LOCK_LOST", message: `${label} aborted before start.`, retryable: false });
  }
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error(`${label} timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(controller.signal.reason ?? new Error(`${label} timed out after ${timeoutMs}ms.`)),
          { once: true }
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export function resolveScheduledTimeMs(
  scheduledFor: Date | null,
  metadata: Record<string, unknown>
): number {
  if (scheduledFor) return scheduledFor.getTime();
  const metaPublishIso =
    typeof metadata.publishAt === "string" && metadata.publishAt
      ? metadata.publishAt
      : typeof metadata.scheduledPublishTime === "string" && metadata.scheduledPublishTime
      ? metadata.scheduledPublishTime
      : null;
  return metaPublishIso ? Date.parse(metaPublishIso) : NaN;
}

export function computeBackoffMs(attempts: number): number {
  const base = 15_000 * Math.pow(2, Math.max(0, attempts - 1));
  const capped = Math.min(base, 10 * 60_000);
  const jitter = Math.floor(Math.random() * 3_000);
  return capped + jitter;
}

export function formatErrorWithCause(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur; depth++) {
    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code;
      const piece =
        typeof code === "string" && code && !cur.message.includes(code)
          ? `${code}: ${cur.message}`
          : cur.message || cur.name;
      if (piece && !parts.includes(piece)) parts.push(piece);
      cur = (cur as { cause?: unknown }).cause;
    } else if (typeof cur === "object" && cur !== null) {
      const obj = cur as { code?: unknown; message?: unknown };
      const piece = [obj.code, obj.message].filter((v) => typeof v === "string" && v).join(": ");
      if (piece && !parts.includes(piece)) parts.push(piece);
      break;
    } else {
      const s = String(cur);
      if (s && !parts.includes(s)) parts.push(s);
      break;
    }
  }
  return parts.length > 1 ? `${parts[0]} (cause: ${parts.slice(1).join(" -> ")})` : parts[0] || String(err);
}

export function isTransientNetworkError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth++) {
    if (typeof cur !== "object" || cur === null) break;
    const e = cur as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    const msg = `${typeof e.name === "string" ? e.name : ""} ${typeof e.code === "string" ? e.code : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
    if (
      msg.includes("econnreset") ||
      msg.includes("econnrefused") ||
      msg.includes("epipe") ||
      msg.includes("etimedout") ||
      msg.includes("enotfound") ||
      msg.includes("eai_again") ||
      msg.includes("fetch failed") ||
      msg.includes("socket hang up") ||
      msg.includes("networkerror") ||
      msg.includes("timed out") ||
      msg.includes("aborterror") ||
      msg.includes("terminated") ||
      msg.includes("other side closed") ||
      msg.includes("premature close") ||
      msg.includes("und_err_socket") ||
      msg.includes("und_err_body_timeout") ||
      msg.includes("und_err_headers_timeout") ||
      msg.includes("und_err_connect_timeout") ||
      msg.includes("stream idle") ||
      msg.includes("buffer read idle") ||
      msg.includes("stream stalled")
    ) {
      return true;
    }
    cur = e.cause;
  }
  return false;
}

interface ClaimedJobRow {
  id: string;
  video_id: string;
  social_account_id: string;
  account_name?: string | null;
  account_username?: string | null;
  platform: Platform;
  metadata_json: Record<string, unknown>;
  status: PostStatus;
  upload_session_url: string | null;
  upload_offset: string | number;
  container_id: string | null;
  remote_id: string | null;
  attempts: number;
  poll_count: number;
  scheduled_for: Date | null;
  lock_token: string;
  storage_key: string;
  cover_key: string | null;
  mime_type: string;
  size_bytes: string | number;
  video_title: string | null;
}

async function claimNextJob(): Promise<ClaimedJobRow | null> {
  const lockToken = crypto.randomUUID();
  return withTransaction(async (client) => {
    // Unified UTC scheduler with fenced lock_token:
    // - Always honors next_attempt_at backoff (including for scheduled jobs).
    // - Native YouTube/Facebook scheduled jobs upload within 24h BEFORE scheduled_for
    //   when remote_id IS NULL, then wait until scheduled_for <= NOW() to verify & mark published.
    // - Local-scheduled jobs are claimed once scheduled_for <= NOW().
    const res = await client.query<ClaimedJobRow>(
      `WITH candidate AS (
         SELECT pp.id
         FROM platform_posts pp
         JOIN social_accounts sa ON sa.id = pp.social_account_id
         JOIN videos v ON v.id = pp.video_id
         WHERE sa.status = 'connected'
           AND v.upload_status = 'uploaded'
           AND (pp.next_attempt_at IS NULL OR pp.next_attempt_at <= NOW())
           AND (
             pp.status IN ('queued', 'uploading', 'processing')
             OR (
               pp.status = 'scheduled'
               AND (
                 pp.scheduled_for IS NULL
                 OR (
                   pp.remote_id IS NULL
                   AND pp.scheduled_for <= NOW() + interval '24 hours'
                   AND (
                     (pp.platform = 'youtube' AND COALESCE(pp.metadata_json->>'publishAt', '') <> '')
                     OR (pp.platform = 'facebook' AND pp.metadata_json->>'videoState' = 'SCHEDULED' AND COALESCE(pp.metadata_json->>'scheduledPublishTime', '') <> '')
                   )
                 )
                 OR pp.scheduled_for <= NOW()
               )
             )
           )
           AND (
             pp.locked_at IS NULL
             OR pp.locked_at < NOW() - ($1::text || ' minutes')::interval
           )
         ORDER BY COALESCE(pp.scheduled_for, pp.created_at) ASC
         LIMIT 1
         FOR UPDATE OF pp SKIP LOCKED
       )
       UPDATE platform_posts pp
       SET locked_at = NOW(),
           lock_token = $2,
           updated_at = NOW()
       FROM candidate c
       JOIN videos v ON v.id = (SELECT video_id FROM platform_posts WHERE id = c.id)
       JOIN social_accounts sa ON sa.id = (SELECT social_account_id FROM platform_posts WHERE id = c.id)
       WHERE pp.id = c.id
       RETURNING
         pp.id,
         pp.video_id,
         pp.social_account_id,
         sa.name AS account_name,
         sa.username AS account_username,
         pp.platform,
         pp.metadata_json,
         pp.status,
         pp.upload_session_url,
         pp.upload_offset,
         pp.container_id,
         pp.remote_id,
         pp.attempts,
         COALESCE(pp.poll_count, 0) AS poll_count,
         pp.scheduled_for,
         pp.lock_token,
         v.storage_key,
         v.cover_key,
         v.mime_type,
         v.size_bytes,
         COALESCE(v.title, v.original_filename) AS video_title`,
      [String(STALE_LOCK_MINUTES), lockToken]
    );
    return res.rows[0] ?? null;
  });
}

function dispatchToProvider(platform: Platform, ctx: PostJobContext): Promise<PublishOutcome> {
  switch (platform) {
    case "youtube":
      return publishToYouTube(ctx);
    case "instagram":
      return publishToInstagram(ctx);
    case "facebook":
      return publishToFacebook(ctx);
    case "tiktok":
      return publishToTikTok(ctx);
  }
}

async function safeRecordLog(
  level: "info" | "warn" | "error",
  scope: string,
  message: string,
  meta?: Record<string, unknown>
): Promise<void> {
  try {
    await recordLog(level, scope, message, meta);
  } catch (err) {
    console.warn(`[${scope}] Failed to record DB log:`, err instanceof Error ? err.message : err);
  }
}

async function safeNotify(input: Parameters<typeof createNotification>[0]): Promise<void> {
  try {
    await createNotification(input);
  } catch (err) {
    console.warn("[notify] Failed to create notification:", err instanceof Error ? err.message : err);
  }
}

export async function processSingleClaimedJob(job: ClaimedJobRow): Promise<void> {
  const lockToken = job.lock_token;
  const accountLabel = formatAccountCompactLabel({
    platform: job.platform,
    name: job.account_name,
    username: job.account_username
  });
  let lockLost = false;
  let consecutiveHeartbeatFailures = 0;
  let lastHeartbeatOkMs = Date.now();
  const lockAbort = new AbortController();

  // Heartbeat refreshes locked_at while long uploads are active; single-flight prevents pool pile-up
  // if DB hangs, and aborts in-flight work if lock is lost OR DB stays unreachable near stale reclaim.
  let heartbeatInFlight = false;
  const heartbeat = setInterval(() => {
    if (lockLost) return;
    const staleRiskMs = (STALE_LOCK_MINUTES - 1) * 60_000;
    if (heartbeatInFlight) {
      const msSinceOk = Date.now() - lastHeartbeatOkMs;
      if (msSinceOk >= staleRiskMs) {
        lockLost = true;
        lockAbort.abort(
          new Error("Job lock heartbeat hung near stale window; aborting to prevent duplicate publish.")
        );
      }
      return;
    }
    heartbeatInFlight = true;
    const hbStartedAtMs = Date.now();
    const hbQuery = getPool().query({
      text: `UPDATE platform_posts SET locked_at = NOW() WHERE id = $1 AND lock_token = $2`,
      values: [job.id, lockToken],
      query_timeout: 15_000
    } as unknown as string);

    let timedOut = false;
    let hbTimer: NodeJS.Timeout | undefined;
    hbTimer = setTimeout(() => {
      timedOut = true;
      if (lockLost) return;
      consecutiveHeartbeatFailures++;
      const msSinceOk = Date.now() - lastHeartbeatOkMs;
      console.warn(
        `[runner] Heartbeat timeout (${consecutiveHeartbeatFailures}/${MAX_HEARTBEAT_FAILURES}, ${Math.round(msSinceOk / 1000)}s since last ok) for post ${job.id}`
      );
      if (consecutiveHeartbeatFailures >= MAX_HEARTBEAT_FAILURES || msSinceOk >= staleRiskMs) {
        lockLost = true;
        lockAbort.abort(new Error("Job lock heartbeat failed repeatedly near stale window; aborting to prevent duplicate publish."));
      }
    }, 15_000);
    hbTimer.unref?.();

    void hbQuery
      .then((res) => {
        if (lockLost) return;
        consecutiveHeartbeatFailures = 0;
        lastHeartbeatOkMs = hbStartedAtMs;
        if (res.rowCount === 0) {
          lockLost = true;
          lockAbort.abort(new Error("Job lock was lost to another worker."));
        }
      })
      .catch((err) => {
        if (timedOut || lockLost) return;
        consecutiveHeartbeatFailures++;
        const msSinceOk = Date.now() - lastHeartbeatOkMs;
        console.warn(
          `[runner] Heartbeat error (${consecutiveHeartbeatFailures}/${MAX_HEARTBEAT_FAILURES}, ${Math.round(msSinceOk / 1000)}s since last ok) for post ${job.id}:`,
          err instanceof Error ? err.message : err
        );
        if (consecutiveHeartbeatFailures >= MAX_HEARTBEAT_FAILURES || msSinceOk >= staleRiskMs) {
          lockLost = true;
          lockAbort.abort(new Error("Job lock heartbeat failed repeatedly near stale window; aborting to prevent duplicate publish."));
        }
      })
      .finally(() => {
        if (hbTimer) clearTimeout(hbTimer);
        heartbeatInFlight = false;
      });
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();

  const saveProgress: PostJobContext["saveProgress"] = async (patch) => {
    const sets: string[] = ["updated_at = NOW()"];
    const values: unknown[] = [job.id, lockToken];
    let idx = 3;

    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      values.push(patch.status);
    }
    if (patch.uploadSessionUrl !== undefined) {
      sets.push(`upload_session_url = $${idx++}`);
      values.push(patch.uploadSessionUrl);
    }
    if (patch.uploadOffset !== undefined) {
      sets.push(`upload_offset = $${idx++}`);
      values.push(patch.uploadOffset);
    }
    if (patch.containerId !== undefined) {
      sets.push(`container_id = $${idx++}`);
      values.push(patch.containerId);
    }
    if (patch.remoteId !== undefined) {
      sets.push(`remote_id = $${idx++}`);
      values.push(patch.remoteId);
    }
    if (patch.publishedUrl !== undefined) {
      sets.push(`published_url = $${idx++}`);
      values.push(patch.publishedUrl);
    }
    if (patch.actualPrivacy !== undefined) {
      sets.push(`actual_privacy = $${idx++}`);
      values.push(patch.actualPrivacy);
    }
    if (patch.actualProcessingStatus !== undefined) {
      sets.push(`actual_processing_status = $${idx++}`);
      values.push(patch.actualProcessingStatus);
    }
    if (patch.aiLabelVerified !== undefined) {
      sets.push(`ai_label_verified = $${idx++}`);
      values.push(patch.aiLabelVerified);
    }
    if (patch.publishedAt !== undefined) {
      sets.push(`published_at = $${idx++}`);
      values.push(patch.publishedAt ? patch.publishedAt.toISOString() : null);
    }

    const updated = await query(
      `UPDATE platform_posts SET ${sets.join(", ")} WHERE id = $1 AND lock_token = $2`,
      values
    );
    if (updated.rowCount === 0) {
      lockLost = true;
      lockAbort.abort(new Error("Job lock was lost to another worker."));
      throw new ProviderError({
        code: "LOCK_LOST",
        message: "Job lock was lost to another worker; aborting stale write.",
        retryable: false
      });
    }
  };

  try {
    // Blocker #1 fix: Guard scheduled jobs with scheduled_for = NULL BEFORE any provider dispatch
    // so IG/TikTok/YT/FB can never publish or upload immediately when schedule time is missing.
    if (job.status === "scheduled" && !job.scheduled_for) {
      const recoveredMs = resolveScheduledTimeMs(null, job.metadata_json);
      if (!Number.isFinite(recoveredMs)) {
        const res = await query(
          `UPDATE platform_posts
           SET status = 'needs_check',
               error_code = 'MISSING_SCHEDULE_TIME',
               error_message = $3,
               next_attempt_at = NULL,
               locked_at = NULL,
               lock_token = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [
            job.id,
            lockToken,
            `Post is marked scheduled on ${job.platform}, but no scheduled publish time is saved locally. Verify before retrying.`
          ]
        );
        if (res.rowCount) {
          await safeNotify({
            kind: "needs_check",
            title: `Missing schedule time on ${job.platform}`,
            message: `"${job.video_title}" (${accountLabel}) was paused before dispatch because its scheduled time is missing.`,
            videoId: job.video_id
          });
        }
        return;
      }

      const recoveredIso = new Date(recoveredMs).toISOString();
      const isNativePreUpload =
        !job.remote_id &&
        ((job.platform === "youtube" &&
          typeof job.metadata_json.publishAt === "string" &&
          job.metadata_json.publishAt.length > 0) ||
          (job.platform === "facebook" &&
            job.metadata_json.videoState === "SCHEDULED" &&
            typeof job.metadata_json.scheduledPublishTime === "string" &&
            job.metadata_json.scheduledPublishTime.length > 0));
      const tooEarlyForPreUpload = recoveredMs > Date.now() + 24 * 60 * 60_000;
      const shouldPark = recoveredMs > Date.now() && (!isNativePreUpload || tooEarlyForPreUpload);

      const repairRes = await query(
        shouldPark
          ? `UPDATE platform_posts
             SET scheduled_for = $3,
                 next_attempt_at = $4,
                 locked_at = NULL,
                 lock_token = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND lock_token = $2`
          : `UPDATE platform_posts
             SET scheduled_for = $3,
                 updated_at = NOW()
             WHERE id = $1 AND lock_token = $2`,
        shouldPark
          ? [job.id, lockToken, recoveredIso, isNativePreUpload ? new Date(recoveredMs - 24 * 60 * 60_000).toISOString() : recoveredIso]
          : [job.id, lockToken, recoveredIso]
      );
      if (!repairRes.rowCount) {
        lockLost = true;
        return;
      }
      if (shouldPark) {
        return;
      }
      job.scheduled_for = new Date(recoveredMs);
    }

    let { account, accessToken } = await getValidToken(job.social_account_id, {
      signal: lockAbort.signal
    });

    const buildCtx = (token: string): PostJobContext => ({
      postId: job.id,
      videoId: job.video_id,
      storageKey: job.storage_key,
      coverKey: job.cover_key,
      mimeType: job.mime_type,
      sizeBytes: Number(job.size_bytes),
      accessToken: token,
      platformAccountId: account.platform_account_id,
      metadata: job.metadata_json,
      uploadSessionUrl: job.upload_session_url,
      uploadOffset: Number(job.upload_offset ?? 0),
      containerId: job.container_id,
      remoteId: job.remote_id,
      status: job.status,
      signal: lockAbort.signal,
      saveProgress,
      getRangeStream: async (start, endInclusive) => {
        const { stream } = await withAbortableTimeout(
          (signal) => getObjectRangeStream(job.storage_key, start, endInclusive, signal),
          STORAGE_OP_TIMEOUT_MS,
          "Backblaze B2 range stream open",
          lockAbort.signal
        );
        const onAbort = () => {
          (stream as { destroy?: (err?: Error) => void }).destroy?.(new Error("Job lock lost; aborting range stream."));
        };
        if (lockAbort.signal.aborted) {
          onAbort();
          throw new ProviderError({ code: "LOCK_LOST", message: "Job lock lost before stream read.", retryable: false });
        }
        lockAbort.signal.addEventListener("abort", onAbort, { once: true });
        stream.once("end", () => lockAbort.signal.removeEventListener("abort", onAbort));
        stream.once("close", () => lockAbort.signal.removeEventListener("abort", onAbort));
        return stream;
      },
      getSignedVideoUrl: (expiresInSec = 7200) =>
        getPresignedGetUrl(job.storage_key, expiresInSec),
      getSignedCoverUrl: async (expiresInSec = 7200) => {
        if (!job.cover_key) return null;
        try {
          const { headObject } = await import("../storage.js");
          await withAbortableTimeout(
            (signal) => headObject(job.cover_key!, signal),
            STORAGE_OP_TIMEOUT_MS,
            "Cover headObject",
            lockAbort.signal
          );
          return getPresignedGetUrl(job.cover_key, expiresInSec);
        } catch (err) {
          const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
          if (e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.Code === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) {
            return null;
          }
          throw err;
        }
      },
      getCoverBuffer: async () => {
        if (!job.cover_key) return null;
        try {
          return await withAbortableTimeout(
            (signal) => getObjectBuffer(job.cover_key!, signal),
            STORAGE_OP_TIMEOUT_MS,
            "Cover download",
            lockAbort.signal
          );
        } catch (err) {
          const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
          if (e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.Code === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) {
            return null;
          }
          throw err;
        }
      }
    });

    let outcome: PublishOutcome;
    try {
      outcome = await dispatchToProvider(job.platform, buildCtx(accessToken));
    } catch (firstErr) {
      // If a long upload crossed token expiry mid-flight (401 or Meta code 190/TikTok access_token_invalid),
      // refresh once (YT/TikTok) or re-read fresh token after reconnect (FB/IG) and resume cleanly once.
      if (
        firstErr instanceof ProviderError &&
        (firstErr.httpStatus === 401 || firstErr.needsReconnect) &&
        !lockAbort.signal.aborted
      ) {
        const stale = accessToken;
        const isMetaStatic = job.platform === "facebook" || job.platform === "instagram";
        const refreshed = await getValidToken(job.social_account_id, {
          forceRefresh: !isMetaStatic,
          staleAccessToken: stale,
          signal: lockAbort.signal
        });
        if (isMetaStatic && refreshed.accessToken === stale) {
          // No newer token was saved via reconnect; fail fast instead of duplicating/spamming Meta
          throw firstErr;
        }
        account = refreshed.account;
        accessToken = refreshed.accessToken;
        const latest = await query<{
          upload_session_url: string | null;
          upload_offset: string | number;
          container_id: string | null;
          remote_id: string | null;
          status: PostStatus;
        }>(
          `SELECT upload_session_url, upload_offset, container_id, remote_id, status
           FROM platform_posts WHERE id = $1 AND lock_token = $2`,
          [job.id, lockToken]
        );
        if (!latest.rows[0]) {
          lockLost = true;
          lockAbort.abort(new Error("Job lock lost before refresh retry."));
          throw new ProviderError({ code: "LOCK_LOST", message: "Job lock lost before refresh retry.", retryable: false });
        }
        job.upload_session_url = latest.rows[0].upload_session_url;
        job.upload_offset = latest.rows[0].upload_offset;
        job.container_id = latest.rows[0].container_id;
        job.remote_id = latest.rows[0].remote_id;
        job.status = latest.rows[0].status;
        outcome = await dispatchToProvider(job.platform, buildCtx(accessToken));
      } else {
        throw firstErr;
      }
    }

    // Enforce max processing poll count so stuck IG/FB/TikTok jobs never poll forever
    if (outcome.status === "processing") {
      const nextPollCount = job.poll_count + 1;
      if (nextPollCount >= MAX_PROCESSING_POLLS) {
        const res = await query(
          `UPDATE platform_posts
           SET status = 'needs_check',
               poll_count = $3,
               error_code = 'PROCESSING_TIMEOUT',
               error_message = $4,
               next_attempt_at = NULL,
               locked_at = NULL,
               lock_token = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [
            job.id,
            lockToken,
            nextPollCount,
            `Stopped polling after ${nextPollCount} checks (~20 min). Verify post status on ${job.platform}.`
          ]
        );
        if (!res.rowCount) {
          await safeRecordLog("warn", "runner", `Lost lock writing PROCESSING_TIMEOUT for post ${job.id}.`);
          return;
        }
        await safeRecordLog("warn", "runner", `${job.platform} (${accountLabel}) processing poll limit reached.`, {
          postId: job.id
        });
        await safeNotify({
          kind: "needs_check",
          title: `Check ${job.platform} (${accountLabel}) processing`,
          message: `"${job.video_title}" exceeded polling timeout on ${accountLabel}. Check before retrying.`,
          videoId: job.video_id
        });
        return;
      }

      const nextAttemptAt = new Date(Date.now() + (outcome.nextPollDelayMs ?? 10_000)).toISOString();
      const res = await query(
        `UPDATE platform_posts
         SET status = 'processing',
             remote_id = COALESCE($3, remote_id),
             published_url = COALESCE($4, published_url),
             actual_privacy = COALESCE($5, actual_privacy),
             actual_processing_status = COALESCE($6, actual_processing_status),
             ai_label_verified = COALESCE($7, ai_label_verified),
             poll_count = $8,
             processing_started_at = COALESCE(processing_started_at, NOW()),
             error_code = NULL,
             error_message = NULL,
             next_attempt_at = $9,
             locked_at = NULL,
             lock_token = NULL,
             updated_at = NOW()
         WHERE id = $1 AND lock_token = $2`,
        [
          job.id,
          lockToken,
          outcome.remoteId ?? null,
          outcome.publishedUrl ?? null,
          outcome.actualPrivacy ?? null,
          outcome.actualProcessingStatus ?? null,
          outcome.aiLabelVerified ?? null,
          nextPollCount,
          nextAttemptAt
        ]
      );
      if (!res.rowCount) {
        await safeRecordLog("warn", "runner", `Lost lock writing processing state for post ${job.id}.`);
      }
      return;
    }

    // Native provider scheduling: park at scheduled_for (or metadata publishAt/scheduledPublishTime) before checking live status
    let nextAttemptAt: string | null = null;
    let resetPollCount = false;
    let repairedScheduledFor: string | null = null;
    if (outcome.status === "scheduled") {
      const metaPublishIso =
        typeof job.metadata_json.publishAt === "string" && job.metadata_json.publishAt
          ? job.metadata_json.publishAt
          : typeof job.metadata_json.scheduledPublishTime === "string" && job.metadata_json.scheduledPublishTime
          ? job.metadata_json.scheduledPublishTime
          : null;
      const rawTargetMs = job.scheduled_for
        ? job.scheduled_for.getTime()
        : metaPublishIso
        ? Date.parse(metaPublishIso)
        : NaN;
      if (Number.isFinite(rawTargetMs) && rawTargetMs > Date.now()) {
        const iso = new Date(rawTargetMs).toISOString();
        nextAttemptAt = iso;
        if (!job.scheduled_for) repairedScheduledFor = iso;
        if (job.status !== "scheduled") resetPollCount = true;
      } else if (!Number.isFinite(rawTargetMs)) {
        // Both scheduled_for and metadata publish time are missing: surface needs_check instead of parking forever
        const res = await query(
          `UPDATE platform_posts
           SET status = 'needs_check',
               remote_id = COALESCE($3, remote_id),
               published_url = COALESCE($4, published_url),
               error_code = 'MISSING_SCHEDULE_TIME',
               error_message = $5,
               next_attempt_at = NULL,
               locked_at = NULL,
               lock_token = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [
            job.id,
            lockToken,
            outcome.remoteId ?? null,
            outcome.publishedUrl ?? null,
            `Post is marked scheduled on ${job.platform}, but no scheduled publish time is saved locally. Check the post in ${job.platform}.`
          ]
        );
        if (!res.rowCount) {
          lockLost = true;
          await safeRecordLog("warn", "runner", `Lost lock writing MISSING_SCHEDULE_TIME for post ${job.id}.`);
          return;
        }
        await safeNotify({
          kind: "needs_check",
          title: `Missing schedule time on ${job.platform}`,
          message: `"${job.video_title}" (${accountLabel}) needs manual confirmation because its scheduled time is missing.`,
          videoId: job.video_id
        });
        return;
      } else {
        // Past publishAt but provider hasn't flipped yet — use dedicated scheduled counter
        // (reset poll_count when entering scheduled from processing)
        const baseCount = job.status === "scheduled" ? job.poll_count : 0;
        const nextPollCount = baseCount + 1;
        if (nextPollCount >= 10) {
          const timeoutRes = await query(
            `UPDATE platform_posts
             SET status = 'needs_check',
                 poll_count = $3,
                 error_code = 'SCHEDULE_PROPAGATION_TIMEOUT',
                 error_message = $4,
                 next_attempt_at = NULL,
                 locked_at = NULL,
                 lock_token = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND lock_token = $2`,
            [
              job.id,
              lockToken,
              nextPollCount,
              `Scheduled publish time passed on ${job.platform} (${accountLabel}), but live status could not be confirmed yet. Check the post in ${job.platform}.`
            ]
          );
          if (!timeoutRes.rowCount) {
            lockLost = true;
            await safeRecordLog("warn", "runner", `Lost lock writing SCHEDULE_PROPAGATION_TIMEOUT for post ${job.id}.`);
            return;
          }
          await safeNotify({
            kind: "needs_check",
            title: `Check scheduled ${job.platform} (${accountLabel}) post`,
            message: `"${job.video_title}" passed its scheduled time on ${accountLabel}. Confirm it went live.`,
            videoId: job.video_id
          });
          return;
        }
        nextAttemptAt = new Date(Date.now() + (outcome.nextPollDelayMs ?? 120_000)).toISOString();
        const reparkRes = await query(
          `UPDATE platform_posts
           SET status = 'scheduled',
               scheduled_for = COALESCE(scheduled_for, $10),
               remote_id = COALESCE($3, remote_id),
               published_url = COALESCE($4, published_url),
               actual_privacy = COALESCE($5, actual_privacy),
               actual_processing_status = COALESCE($6, actual_processing_status),
               ai_label_verified = COALESCE($7, ai_label_verified),
               poll_count = $8,
               next_attempt_at = $9,
               locked_at = NULL,
               lock_token = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [
            job.id,
            lockToken,
            outcome.remoteId ?? null,
            outcome.publishedUrl ?? null,
            outcome.actualPrivacy ?? null,
            outcome.actualProcessingStatus ?? null,
            outcome.aiLabelVerified ?? null,
            nextPollCount,
            nextAttemptAt,
            new Date(rawTargetMs).toISOString()
          ]
        );
        if (!reparkRes.rowCount) {
          lockLost = true;
          await safeRecordLog("warn", "runner", `Lost lock while reparking scheduled post ${job.id}.`);
        }
        return;
      }
    }

    const isTerminalSuccess =
      outcome.status === "published" || outcome.status === "draft_sent";

    const finalUpdate = await query(
      `UPDATE platform_posts
       SET status = $3,
           remote_id = COALESCE($4, remote_id),
           published_url = COALESCE($5, published_url),
           actual_privacy = COALESCE($6, actual_privacy),
           actual_processing_status = COALESCE($7, actual_processing_status),
           ai_label_verified = COALESCE($8, ai_label_verified),
           error_code = NULL,
           error_message = NULL,
           next_attempt_at = $9,
           poll_count = CASE WHEN $11 THEN 0 ELSE poll_count END,
           scheduled_for = COALESCE($12, scheduled_for),
           locked_at = NULL,
           lock_token = NULL,
           published_at = CASE WHEN $10 THEN COALESCE(published_at, NOW()) ELSE published_at END,
           updated_at = NOW()
       WHERE id = $1 AND lock_token = $2`,
      [
        job.id,
        lockToken,
        outcome.status,
        outcome.remoteId ?? null,
        outcome.publishedUrl ?? null,
        outcome.actualPrivacy ?? null,
        outcome.actualProcessingStatus ?? null,
        outcome.aiLabelVerified ?? null,
        nextAttemptAt,
        isTerminalSuccess,
        resetPollCount,
        repairedScheduledFor
      ]
    );

    if (!finalUpdate.rowCount) {
      lockLost = true;
      await safeRecordLog("warn", "runner", `Lost lock before committing final status for post ${job.id}.`);
      return;
    }

    if (isTerminalSuccess) {
      await query(
        `UPDATE social_accounts
         SET status = 'connected', last_error = NULL, last_verified_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [job.social_account_id]
      ).catch(() => undefined);
    }

    if (outcome.status === "published") {
      await safeRecordLog("info", "runner", `Published "${job.video_title}" to ${job.platform} (${accountLabel}).`, {
        postId: job.id,
        remoteId: outcome.remoteId
      });
      await safeNotify({
        kind: "success",
        title: `Published to ${job.platform} (${accountLabel})`,
        message: `"${job.video_title}" is now live on ${accountLabel}.`,
        videoId: job.video_id
      });
    } else if (outcome.status === "draft_sent") {
      await safeRecordLog("info", "runner", `Sent "${job.video_title}" draft to ${job.platform} (${accountLabel}).`, {
        postId: job.id
      });
      await safeNotify({
        kind: job.platform === "tiktok" ? "tiktok_draft" : "success",
        title:
          job.platform === "tiktok"
            ? `TikTok draft ready (${accountLabel})`
            : `Draft sent to ${job.platform} (${accountLabel})`,
        message:
          job.platform === "tiktok"
            ? `Open TikTok (${accountLabel}) to finish posting "${job.video_title}". Copy caption from the status page.`
            : `"${job.video_title}" saved as draft on ${accountLabel}.`,
        videoId: job.video_id
      });
    } else if (outcome.status === "scheduled") {
      await safeRecordLog("info", "runner", `Uploaded and scheduled "${job.video_title}" on ${job.platform} (${accountLabel}).`, {
        postId: job.id,
        remoteId: outcome.remoteId,
        nextAttemptAt
      });
    }
  } catch (err) {
    if (lockAbort.signal.aborted || (err instanceof ProviderError && err.code === "LOCK_LOST")) {
      await safeRecordLog("warn", "runner", `Aborted stale worker write for post ${job.id}.`);
      return;
    }

    try {
      if (err instanceof NeedsReconnectError) {
        const res = await query(
          `UPDATE platform_posts
           SET error_code = 'NEEDS_RECONNECT',
               error_message = $3,
               locked_at = NULL,
               lock_token = NULL,
               next_attempt_at = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [job.id, lockToken, err.message]
        );
        if (res.rowCount) {
          await safeNotify({
            kind: "reconnect",
            title: `Reconnect ${job.platform} (${accountLabel})`,
            message: err.message,
            videoId: job.video_id
          });
        }
        return;
      }

      const pErr =
        err instanceof ProviderError
          ? err
          : err instanceof BodySizeExceededError
          ? new ProviderError({
              code: "UPSTREAM_BODY_TOO_LARGE",
              message: err.message,
              retryable: true
            })
          : new ProviderError({
              code: isTransientNetworkError(err) ? "NETWORK_ERROR" : "UNEXPECTED_ERROR",
              message: formatErrorWithCause(err),
              retryable: isTransientNetworkError(err)
            });

      if (pErr.needsReconnect) {
        await markAccountNeedsReconnect(job.social_account_id, pErr.message).catch(() => undefined);
        const res = await query(
          `UPDATE platform_posts
           SET error_code = $3,
               error_message = $4,
               locked_at = NULL,
               lock_token = NULL,
               next_attempt_at = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [job.id, lockToken, pErr.code, pErr.message]
        );
        if (res.rowCount) {
          await safeRecordLog("warn", "runner", `Auth expired for ${job.platform} (${accountLabel}): ${pErr.code}`, { postId: job.id });
          await safeNotify({
            kind: "reconnect",
            title: `Reconnect ${job.platform} (${accountLabel})`,
            message: pErr.message,
            videoId: job.video_id
          });
        }
        return;
      }

      if (pErr.needsCheck) {
        const res = await query(
          `UPDATE platform_posts
           SET status = 'needs_check',
               error_code = $3,
               error_message = $4,
               locked_at = NULL,
               lock_token = NULL,
               next_attempt_at = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [job.id, lockToken, pErr.code, pErr.message]
        );
        if (res.rowCount) {
          await safeRecordLog("warn", "runner", `${job.platform} (${accountLabel}) needs check (${pErr.code}): ${pErr.message}`, {
            postId: job.id
          });
          await safeNotify({
            kind: "needs_check",
            title: `Check ${job.platform} (${accountLabel}) before retry`,
            message: pErr.message,
            videoId: job.video_id
          });
        }
        return;
      }

      const nextAttempts = job.attempts + 1;
      if (pErr.retryable && nextAttempts < MAX_JOB_ATTEMPTS) {
        const delayMs = computeBackoffMs(nextAttempts);
        const nextAt = new Date(Date.now() + delayMs).toISOString();
        const res = await query(
          `UPDATE platform_posts
           SET attempts = $3,
               error_code = $4,
               error_message = $5,
               next_attempt_at = $6,
               locked_at = NULL,
               lock_token = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [job.id, lockToken, nextAttempts, pErr.code, pErr.message, nextAt]
        );
        if (res.rowCount) {
          await safeRecordLog(
            "warn",
            "runner",
            `Retrying ${job.platform} (${accountLabel}) job (attempt ${nextAttempts}/${MAX_JOB_ATTEMPTS}): ${pErr.code}`,
            { postId: job.id }
          );
        }
      } else {
        const res = await query(
          `UPDATE platform_posts
           SET status = 'failed',
               attempts = $3,
               error_code = $4,
               error_message = $5,
               next_attempt_at = NULL,
               locked_at = NULL,
               lock_token = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lock_token = $2`,
          [job.id, lockToken, nextAttempts, pErr.code, pErr.message]
        );
        if (res.rowCount) {
          await safeRecordLog("error", "runner", `Failed ${job.platform} (${accountLabel}) job (${pErr.code}): ${pErr.message}`, {
            postId: job.id
          });
          await safeNotify({
            kind: "failure",
            title: `${job.platform} (${accountLabel}) upload failed`,
            message: `${pErr.code}: ${pErr.message}`,
            videoId: job.video_id
          });
        }
      }
    } catch (dbErr) {
      // Best-effort log when DB write fails inside error handler
      console.error("[runner] DB error while recording job outcome:", dbErr instanceof Error ? dbErr.message : dbErr);
    }
  } finally {
    clearInterval(heartbeat);
  }
}

let runningTick = false;
let activeTickPromise: Promise<boolean> | null = null;
let timerHandle: NodeJS.Timeout | null = null;

async function failIneligibleQueuedPosts(): Promise<void> {
  // Surface posts that were queued/scheduled before an account disconnected or video became unready/deleted,
  // instead of silently skipping them in claimNextJob() forever.
  await query(
    `UPDATE platform_posts pp
     SET status = 'failed',
         error_code = CASE
           WHEN v.r2_deleted_at IS NOT NULL THEN 'VIDEO_DELETED'
           WHEN v.upload_status <> 'uploaded' THEN 'VIDEO_NOT_READY'
           ELSE 'ACCOUNT_NEEDS_RECONNECT'
         END,
         error_message = CASE
           WHEN v.r2_deleted_at IS NOT NULL THEN 'Video file was deleted from storage before publishing.'
           WHEN v.upload_status <> 'uploaded' THEN 'Video is not ready for publishing (status: ' || v.upload_status || ').'
           ELSE 'Account is disconnected or needs reconnect (' || sa.status || '). Reconnect it in Connections and retry.'
         END,
         next_attempt_at = NULL,
         updated_at = NOW()
     FROM social_accounts sa, videos v
     WHERE sa.id = pp.social_account_id
       AND v.id = pp.video_id
       AND pp.remote_id IS NULL
       AND pp.container_id IS NULL
       AND (pp.locked_at IS NULL OR pp.locked_at < NOW() - ($1::text || ' minutes')::interval)
       AND (
         pp.status = 'queued'
         OR (pp.status = 'scheduled' AND pp.scheduled_for IS NOT NULL AND pp.scheduled_for <= NOW())
       )
       AND (
         sa.status <> 'connected'
         OR v.r2_deleted_at IS NOT NULL
         OR v.upload_status <> 'uploaded'
       )`,
    [String(STALE_LOCK_MINUTES)]
  ).catch((err) => {
    console.warn("[runner] failIneligibleQueuedPosts error:", err instanceof Error ? err.message : err);
  });
}

export async function runJobTick(): Promise<boolean> {
  if (runningTick) return false;
  runningTick = true;
  const work = (async () => {
    try {
      await failIneligibleQueuedPosts();
      const job = await claimNextJob();
      if (!job) return false;
      await processSingleClaimedJob(job);
      return true;
    } catch (err) {
      await safeRecordLog("error", "runner", `Tick error: ${err instanceof Error ? err.message : err}`);
      return false;
    } finally {
      runningTick = false;
      activeTickPromise = null;
    }
  })();
  activeTickPromise = work;
  return work;
}

export async function waitForRunnerIdle(timeoutMs = 10_000): Promise<void> {
  if (!activeTickPromise) return;
  await Promise.race([
    activeTickPromise.catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

export function startJobRunner(intervalMs = 4000): void {
  if (timerHandle) return;
  console.log(`[runner] Started in-process single-concurrency runner (poll=${intervalMs}ms)`);
  void runJobTick();
  timerHandle = setInterval(() => {
    void runJobTick();
  }, intervalMs);
}

export function stopJobRunner(): void {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
}
