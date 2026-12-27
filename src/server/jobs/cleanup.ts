import { config } from "../config.js";
import { query } from "../db.js";
import { recordLog } from "../logger.js";
import { deleteObject, isR2Configured } from "../storage.js";

/**
 * Optional Backblaze B2 cleanup respecting app_settings.autoCleanupEnabled and
 * app_settings.autoCleanupDays. NEVER deletes videos marked keep = TRUE or
 * videos with any pending, scheduled, paused, failed, or needs_check posts.
 */
export async function runR2Cleanup(): Promise<number> {
  if (!isR2Configured()) return 0;

  const settingsRes = await query<{
    value_json: { autoCleanupEnabled?: boolean; autoCleanupDays?: number };
  }>(`SELECT value_json FROM app_settings WHERE key = 'general'`);
  const settings = settingsRes.rows[0]?.value_json;

  // Per Section 8b: auto-cleanup is optional (off by default unless enabled)
  if (!settings?.autoCleanupEnabled) {
    return 0;
  }

  const days = Math.max(1, Number(settings.autoCleanupDays || config.r2CleanupDays));
  const eligible = await query<{
    id: string;
    storage_key: string;
    cover_key: string | null;
  }>(
    `SELECT v.id, v.storage_key, v.cover_key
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
      await recordLog("info", "cleanup", `Auto-cleaned Backblaze B2 media for video ${row.id}.`);
    } catch (err) {
      await recordLog(
        "error",
        "cleanup",
        `Failed to delete Backblaze B2 objects for video ${row.id}: ${err instanceof Error ? err.message : err}`
      );
    }
  }
  return cleaned;
}
