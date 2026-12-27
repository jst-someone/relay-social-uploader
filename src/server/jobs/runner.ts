import { query, withTransaction } from "../db.js";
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
import { ProviderError, type PostJobContext, type PublishOutcome } from "../providers/types.js";
import { publishToYouTube } from "../providers/youtube.js";
import { publishToInstagram } from "../providers/instagram.js";
import { publishToFacebook } from "../providers/facebook.js";
import { publishToTikTok } from "../providers/tiktok.js";

export const MAX_JOB_ATTEMPTS = 5;
export const STALE_LOCK_MINUTES = 5;

export function computeBackoffMs(attempts: number): number {
  const base = 15_000 * Math.pow(2, Math.max(0, attempts - 1));
  const capped = Math.min(base, 10 * 60_000);
  const jitter = Math.floor(Math.random() * 3_000);
  return capped + jitter;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = `${err.name} ${err.message}`.toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("enotfound") ||
    msg.includes("eai_again") ||
    msg.includes("fetch failed") ||
    msg.includes("socket hang up") ||
    msg.includes("networkerror")
  );
}

interface ClaimedJobRow {
  id: string;
  video_id: string;
  social_account_id: string;
  platform: Platform;
  metadata_json: Record<string, unknown>;
  status: PostStatus;
  upload_session_url: string | null;
  upload_offset: string | number;
  container_id: string | null;
  remote_id: string | null;
  attempts: number;
  storage_key: string;
  cover_key: string | null;
  mime_type: string;
  size_bytes: string | number;
  video_title: string | null;
}

async function claimNextJob(): Promise<ClaimedJobRow | null> {
  return withTransaction(async (client) => {
    // Unified UTC scheduler: claims queued/uploading/processing jobs AND any due 'scheduled' job across ALL platforms
    const res = await client.query<ClaimedJobRow>(
      `WITH candidate AS (
         SELECT pp.id
         FROM platform_posts pp
         JOIN social_accounts sa ON sa.id = pp.social_account_id
         JOIN videos v ON v.id = pp.video_id
         WHERE sa.status = 'connected'
           AND v.upload_status = 'uploaded'
           AND (
             (pp.status IN ('queued', 'uploading', 'processing')
               AND (pp.next_attempt_at IS NULL OR pp.next_attempt_at <= NOW()))
             OR
             (pp.status = 'scheduled'
               AND pp.scheduled_for IS NOT NULL
               AND pp.scheduled_for <= NOW())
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
           updated_at = NOW()
       FROM candidate c
       JOIN videos v ON v.id = (SELECT video_id FROM platform_posts WHERE id = c.id)
       WHERE pp.id = c.id
       RETURNING
         pp.id,
         pp.video_id,
         pp.social_account_id,
         pp.platform,
         pp.metadata_json,
         pp.status,
         pp.upload_session_url,
         pp.upload_offset,
         pp.container_id,
         pp.remote_id,
         pp.attempts,
         v.storage_key,
         v.cover_key,
         v.mime_type,
         v.size_bytes,
         COALESCE(v.title, v.original_filename) AS video_title`,
      [String(STALE_LOCK_MINUTES)]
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

export async function processSingleClaimedJob(job: ClaimedJobRow): Promise<void> {
  const saveProgress: PostJobContext["saveProgress"] = async (patch) => {
    const sets: string[] = ["updated_at = NOW()"];
    const values: unknown[] = [job.id];
    let idx = 2;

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

    await query(`UPDATE platform_posts SET ${sets.join(", ")} WHERE id = $1`, values);
  };

  try {
    const { account, accessToken } = await getValidToken(job.social_account_id);

    const ctx: PostJobContext = {
      postId: job.id,
      videoId: job.video_id,
      storageKey: job.storage_key,
      coverKey: job.cover_key,
      mimeType: job.mime_type,
      sizeBytes: Number(job.size_bytes),
      accessToken,
      platformAccountId: account.platform_account_id,
      metadata: job.metadata_json,
      uploadSessionUrl: job.upload_session_url,
      uploadOffset: Number(job.upload_offset ?? 0),
      containerId: job.container_id,
      remoteId: job.remote_id,
      status: job.status,
      saveProgress,
      getRangeStream: async (start, endInclusive) => {
        const { stream } = await getObjectRangeStream(job.storage_key, start, endInclusive);
        return stream;
      },
      getSignedVideoUrl: (expiresInSec = 7200) =>
        getPresignedGetUrl(job.storage_key, expiresInSec),
      getSignedCoverUrl: async (expiresInSec = 7200) =>
        job.cover_key ? getPresignedGetUrl(job.cover_key, expiresInSec) : null,
      getCoverBuffer: async () => (job.cover_key ? getObjectBuffer(job.cover_key) : null)
    };

    const outcome = await dispatchToProvider(job.platform, ctx);
    const nextAttemptAt =
      outcome.status === "processing"
        ? new Date(Date.now() + (outcome.nextPollDelayMs ?? 10_000)).toISOString()
        : null;
    const isTerminalSuccess =
      outcome.status === "published" || outcome.status === "draft_sent";

    await query(
      `UPDATE platform_posts
       SET status = $2,
           remote_id = COALESCE($3, remote_id),
           published_url = COALESCE($4, published_url),
           actual_privacy = COALESCE($5, actual_privacy),
           actual_processing_status = COALESCE($6, actual_processing_status),
           ai_label_verified = COALESCE($7, ai_label_verified),
           error_code = NULL,
           error_message = NULL,
           next_attempt_at = $8,
           locked_at = NULL,
           published_at = CASE WHEN $9 THEN COALESCE(published_at, NOW()) ELSE published_at END,
           updated_at = NOW()
       WHERE id = $1`,
      [
        job.id,
        outcome.status,
        outcome.remoteId ?? null,
        outcome.publishedUrl ?? null,
        outcome.actualPrivacy ?? null,
        outcome.actualProcessingStatus ?? null,
        outcome.aiLabelVerified ?? null,
        nextAttemptAt,
        isTerminalSuccess
      ]
    );

    if (outcome.status === "published") {
      await recordLog("info", "runner", `Published "${job.video_title}" to ${job.platform}.`, {
        postId: job.id,
        remoteId: outcome.remoteId
      });
      await createNotification({
        kind: "success",
        title: `Published to ${job.platform}`,
        message: `"${job.video_title}" is now live.`,
        videoId: job.video_id
      });
    } else if (outcome.status === "draft_sent") {
      await recordLog("info", "runner", `Sent "${job.video_title}" draft to ${job.platform}.`, {
        postId: job.id
      });
      await createNotification({
        kind: job.platform === "tiktok" ? "tiktok_draft" : "success",
        title: job.platform === "tiktok" ? "TikTok draft ready in inbox" : `Draft sent to ${job.platform}`,
        message:
          job.platform === "tiktok"
            ? `Open TikTok to finish posting "${job.video_title}". Copy caption from the status page.`
            : `"${job.video_title}" saved as draft.`,
        videoId: job.video_id
      });
    }
  } catch (err) {
    if (err instanceof NeedsReconnectError) {
      await query(
        `UPDATE platform_posts
         SET error_code = 'NEEDS_RECONNECT',
             error_message = $2,
             locked_at = NULL,
             next_attempt_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [job.id, err.message]
      );
      await createNotification({
        kind: "reconnect",
        title: `Reconnect ${job.platform}`,
        message: err.message,
        videoId: job.video_id
      });
      return;
    }

    const pErr =
      err instanceof ProviderError
        ? err
        : new ProviderError({
            code: isTransientNetworkError(err) ? "NETWORK_ERROR" : "UNEXPECTED_ERROR",
            message: err instanceof Error ? err.message : String(err),
            retryable: isTransientNetworkError(err)
          });

    if (pErr.needsReconnect) {
      await markAccountNeedsReconnect(job.social_account_id, pErr.message);
      await query(
        `UPDATE platform_posts
         SET error_code = $2,
             error_message = $3,
             locked_at = NULL,
             next_attempt_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [job.id, pErr.code, pErr.message]
      );
      await recordLog("warn", "runner", `Auth expired for ${job.platform}: ${pErr.code}`, { postId: job.id });
      await createNotification({
        kind: "reconnect",
        title: `Reconnect ${job.platform}`,
        message: pErr.message,
        videoId: job.video_id
      });
      return;
    }

    if (pErr.needsCheck) {
      await query(
        `UPDATE platform_posts
         SET status = 'needs_check',
             error_code = $2,
             error_message = $3,
             locked_at = NULL,
             next_attempt_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [job.id, pErr.code, pErr.message]
      );
      await recordLog("warn", "runner", `${job.platform} needs check (${pErr.code}): ${pErr.message}`, {
        postId: job.id
      });
      await createNotification({
        kind: "needs_check",
        title: `Check ${job.platform} before retry`,
        message: pErr.message,
        videoId: job.video_id
      });
      return;
    }

    const nextAttempts = job.attempts + 1;
    if (pErr.retryable && nextAttempts < MAX_JOB_ATTEMPTS) {
      const delayMs = computeBackoffMs(nextAttempts);
      const nextAt = new Date(Date.now() + delayMs).toISOString();
      await query(
        `UPDATE platform_posts
         SET attempts = $2,
             error_code = $3,
             error_message = $4,
             next_attempt_at = $5,
             locked_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [job.id, nextAttempts, pErr.code, pErr.message, nextAt]
      );
      await recordLog(
        "warn",
        "runner",
        `Retrying ${job.platform} job (attempt ${nextAttempts}/${MAX_JOB_ATTEMPTS}): ${pErr.code}`,
        { postId: job.id }
      );
    } else {
      await query(
        `UPDATE platform_posts
         SET status = 'failed',
             attempts = $2,
             error_code = $3,
             error_message = $4,
             next_attempt_at = NULL,
             locked_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [job.id, nextAttempts, pErr.code, pErr.message]
      );
      await recordLog("error", "runner", `Failed ${job.platform} job (${pErr.code}): ${pErr.message}`, {
        postId: job.id
      });
      await createNotification({
        kind: "failure",
        title: `${job.platform} upload failed`,
        message: `${pErr.code}: ${pErr.message}`,
        videoId: job.video_id
      });
    }
  }
}

let runningTick = false;
let timerHandle: NodeJS.Timeout | null = null;

export async function runJobTick(): Promise<boolean> {
  if (runningTick) return false;
  runningTick = true;
  try {
    const job = await claimNextJob();
    if (!job) return false;
    await processSingleClaimedJob(job);
    return true;
  } catch (err) {
    await recordLog("error", "runner", `Tick error: ${err instanceof Error ? err.message : err}`);
    return false;
  } finally {
    runningTick = false;
  }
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
