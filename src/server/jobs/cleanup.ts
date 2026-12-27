import { config } from "../config.js";
import { query } from "../db.js";
import { deleteObject, isR2Configured } from "../storage.js";

/**
 * Deletes R2 video and cover files once ALL associated platform_posts have
 * reached a terminal finished state ('published' or 'draft_sent') and at least
 * R2_CLEANUP_DAYS (default 7) have passed since the last post finished.
 * Never deletes files while any post is queued, uploading, processing,
 * scheduled, failed, or needs_check.
 */
export async function runR2Cleanup(): Promise<number> {
  if (!isR2Configured()) return 0;

  const days = config.r2CleanupDays;
  const eligible = await query<{
    id: string;
    storage_key: string;
    cover_key: string | null;
  }>(
    `SELECT v.id, v.storage_key, v.cover_key
     FROM videos v
     WHERE v.r2_deleted_at IS NULL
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
  for (const row of eligible.rows) {
    try {
      await deleteObject(row.storage_key);
      if (row.cover_key) {
        await deleteObject(row.cover_key).catch(() => undefined);
      }
      await query(
        `UPDATE videos
         SET r2_deleted_at = NOW(), upload_status = 'deleted', updated_at = NOW()
         WHERE id = $1`,
        [row.id]
      );
      cleaned++;
      console.log(`[cleanup] Deleted R2 objects for video ${row.id}`);
    } catch (err) {
      console.error(
        `[cleanup] Failed to delete R2 objects for video ${row.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
  return cleaned;
}
