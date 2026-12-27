import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { recordLog } from "../logger.js";
import { deleteObject, isR2Configured } from "../storage.js";

/**
 * Checks whether an S3/B2 error means the object is already gone (idempotent delete).
 */
function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

/**
 * Optional Backblaze B2 cleanup respecting app_settings.autoCleanupEnabled and
 * app_settings.autoCleanupDays. NEVER deletes videos marked keep = TRUE or
 * videos with any pending, scheduled, paused, failed, or needs_check posts.
 *
 * Uses DELETE-THEN-MARK while holding a row lock (FOR UPDATE SKIP LOCKED) inside
 * the transaction so:
 *  - A concurrent Keep toggle or new post cannot race cleanup.
 *  - A failed B2 delete rolls back cleanly, leaving the row eligible to retry
 *    instead of permanently orphaning the object in Backblaze B2.
 */
export async function runR2Cleanup(): Promise<number> {
  // Always purge expired temporary OAuth/FB selection records regardless of B2 auto-cleanup setting
  await query(`DELETE FROM pending_fb_selections WHERE expires_at < NOW()`).catch(() => undefined);
  await query(`DELETE FROM oauth_states WHERE expires_at < NOW()`).catch(() => undefined);

  if (!isR2Configured()) return 0;

  const settingsRes = await query<{
    value_json: { autoCleanupEnabled?: boolean; autoCleanupDays?: number };
  }>(`SELECT value_json FROM app_settings WHERE key = 'general'`);
  const settings = settingsRes.rows[0]?.value_json;

  // Per spec: auto-cleanup is optional (off by default unless enabled)
  if (!settings?.autoCleanupEnabled) {
    return 0;
  }

  // Reap abandoned multipart uploads inactive for >24 hours (only when auto-cleanup is enabled)
  const abandoned = await query<{ id: string }>(
    `SELECT id
     FROM videos
     WHERE upload_status = 'uploading'
       AND multipart_upload_id IS NOT NULL
       AND updated_at < NOW() - interval '24 hours'
     LIMIT 20`
  ).catch(() => ({ rows: [] as Array<{ id: string }> }));

  for (const candidate of abandoned.rows) {
    try {
      await withTransaction(async (client) => {
        const lockRes = await client.query<{
          id: string;
          storage_key: string;
          multipart_upload_id: string;
        }>(
          `SELECT id, storage_key, multipart_upload_id
           FROM videos
           WHERE id = $1
             AND upload_status = 'uploading'
             AND multipart_upload_id IS NOT NULL
             AND updated_at < NOW() - interval '24 hours'
           FOR UPDATE SKIP LOCKED`,
          [candidate.id]
        );
        if (lockRes.rowCount === 0) return;
        const row = lockRes.rows[0];

        const { abortMultipartUpload } = await import("../storage.js");
        try {
          await abortMultipartUpload(row.storage_key, row.multipart_upload_id);
        } catch (err) {
          const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
          const alreadyGone =
            e?.name === "NoSuchUpload" ||
            e?.Code === "NoSuchUpload" ||
            e?.$metadata?.httpStatusCode === 404;
          if (!alreadyGone) {
            throw err;
          }
        }

        await client.query(
          `UPDATE videos
           SET upload_status = 'failed', multipart_upload_id = NULL, probe_error = 'Upload expired after 24 hours of inactivity.', updated_at = NOW()
           WHERE id = $1 AND upload_status = 'uploading'`,
          [row.id]
        );
      });
      await recordLog("info", "cleanup", `Reaped abandoned multipart upload for video ${candidate.id}.`).catch(() => undefined);
    } catch (err) {
      await recordLog(
        "warn",
        "cleanup",
        `Failed to reap abandoned multipart upload for video ${candidate.id} (will retry next cycle): ${
          err instanceof Error ? err.message : err
        }`
      ).catch(() => undefined);
    }
  }

  const rawDays = Number(settings.autoCleanupDays || config.r2CleanupDays);
  const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.floor(rawDays) : 7;

  const eligible = await query<{ id: string }>(
    `SELECT v.id
     FROM videos v
     WHERE v.r2_deleted_at IS NULL
       AND v.keep = FALSE
       AND v.upload_status = 'uploaded'
       AND EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = v.id)
       AND NOT EXISTS (
         SELECT 1 FROM platform_posts pp
         WHERE pp.video_id = v.id
           AND pp.status NOT IN ('published', 'draft_sent')
       )
       AND (
         SELECT MAX(COALESCE(pp.published_at, pp.updated_at))
         FROM platform_posts pp
         WHERE pp.video_id = v.id
       ) <= NOW() - ($1::text || ' days')::interval
     LIMIT 20`,
    [String(days)]
  );

  let cleaned = 0;
  for (const candidate of eligible.rows) {
    try {
      const deleted = await withTransaction(async (client) => {
        const lockRes = await client.query<{
          id: string;
          storage_key: string;
          cover_key: string | null;
        }>(
          `SELECT v.id, v.storage_key, v.cover_key
           FROM videos v
           WHERE v.id = $1
             AND v.r2_deleted_at IS NULL
             AND v.keep = FALSE
             AND v.upload_status = 'uploaded'
             AND EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = v.id)
             AND NOT EXISTS (
               SELECT 1 FROM platform_posts pp
               WHERE pp.video_id = v.id
                 AND pp.status NOT IN ('published', 'draft_sent')
             )
             AND (
               SELECT MAX(COALESCE(pp.published_at, pp.updated_at))
               FROM platform_posts pp
               WHERE pp.video_id = v.id
             ) <= NOW() - ($2::text || ' days')::interval
           FOR UPDATE SKIP LOCKED`,
          [candidate.id, String(days)]
        );
        if (lockRes.rowCount === 0) return false;
        const row = lockRes.rows[0];

        // Delete from Backblaze B2 FIRST; if this throws, transaction rolls back and retries next cycle
        try {
          await deleteObject(row.storage_key);
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
        if (row.cover_key) {
          try {
            await deleteObject(row.cover_key);
          } catch (err) {
            if (!isNotFoundError(err)) throw err;
          }
        }

        await client.query(
          `UPDATE videos
           SET r2_deleted_at = NOW(), upload_status = 'deleted', updated_at = NOW()
           WHERE id = $1`,
          [row.id]
        );
        return true;
      });

      if (!deleted) continue;
      cleaned++;
      await recordLog("info", "cleanup", `Auto-cleaned Backblaze B2 media for video ${candidate.id}.`).catch(
        () => undefined
      );
    } catch (err) {
      await recordLog(
        "error",
        "cleanup",
        `Failed to delete Backblaze B2 objects for video ${candidate.id} (will retry next cycle): ${
          err instanceof Error ? err.message : err
        }`
      ).catch(() => undefined);
    }
  }
  return cleaned;
}
