import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { recordLog } from "../logger.js";
import { deleteObject, isR2Configured } from "../storage.js";

/**
 * Optional Backblaze B2 cleanup respecting app_settings.autoCleanupEnabled and
 * app_settings.autoCleanupDays. NEVER deletes videos marked keep = TRUE or
 * videos with any pending, scheduled, paused, failed, or needs_check posts.
 * Re-checks eligibility under a row-level FOR UPDATE lock before deleting to
 * prevent racing with a user toggling Keep or scheduling a new post.
 */
export async function runR2Cleanup(): Promise<number> {
  if (!isR2Configured()) return 0;

  const settingsRes = await query<{
    value_json: { autoCleanupEnabled?: boolean; autoCleanupDays?: number };
  }>(`SELECT value_json FROM app_settings WHERE key = 'general'`);
  const settings = settingsRes.rows[0]?.value_json;

  // Per spec: auto-cleanup is optional (off by default unless enabled)
  if (!settings?.autoCleanupEnabled) {
    return 0;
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
      // Atomically re-verify eligibility and mark row deleted before external B2 deletion
      const claimed = await withTransaction(async (client) => {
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
        if (lockRes.rowCount === 0) return null;
        const row = lockRes.rows[0];
        await client.query(
          `UPDATE videos
           SET r2_deleted_at = NOW(), upload_status = 'deleted', updated_at = NOW()
           WHERE id = $1`,
          [row.id]
        );
        return row;
      });

      if (!claimed) continue;

      await deleteObject(claimed.storage_key);
      if (claimed.cover_key) {
        await deleteObject(claimed.cover_key).catch(() => undefined);
      }
      cleaned++;
      await recordLog("info", "cleanup", `Auto-cleaned Backblaze B2 media for video ${claimed.id}.`);
    } catch (err) {
      await recordLog(
        "error",
        "cleanup",
        `Failed to delete Backblaze B2 objects for video ${candidate.id}: ${err instanceof Error ? err.message : err}`
      );
    }
  }
  return cleaned;
}
