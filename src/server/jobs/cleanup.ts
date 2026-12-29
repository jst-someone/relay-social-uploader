import { config } from "../config.js";
import { query, withSharedSessionLockClient } from "../db.js";
import { recordLog } from "../logger.js";
import {
  deleteObject,
  headObject,
  isR2Configured,
  listMultipartUploads,
  listObjectsPageByPrefix
} from "../storage.js";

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

async function withB2Abortable<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  label: string,
  ms = 30_000
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`${label} timed out after ${ms}ms.`));
  }, ms);
  timer.unref?.();
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(controller.signal.reason ?? new Error(`${label} timed out after ${ms}ms.`)),
          { once: true }
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recovers rows stranded in upload_status='deleting' after a crash or DB blip:
 * - If r2_deleted_at is already set, normalize upload_status to 'deleted'.
 * - Otherwise reconcile against B2 via headObject so we never restore a dangling
 *   'uploaded' row pointing at an already-deleted object.
 * - On transient B2 errors, leave the row in 'deleting' to retry next cycle.
 */
export async function recoverStrandedDeletingVideos(): Promise<void> {
  await query(
    `UPDATE videos
     SET upload_status = 'deleted', updated_at = NOW()
     WHERE upload_status = 'deleting'
       AND r2_deleted_at IS NOT NULL
       AND updated_at < NOW() - interval '30 minutes'`
  ).catch(() => undefined);

  if (!isR2Configured()) return;

  const stranded = await query<{
    id: string;
    storage_key: string;
    video_codec: string | null;
    width: number | null;
    height: number | null;
    duration_sec: string | number | null;
  }>(
    `SELECT id, storage_key, video_codec, width, height, duration_sec
     FROM videos
     WHERE upload_status = 'deleting'
       AND r2_deleted_at IS NULL
       AND updated_at < NOW() - interval '30 minutes'
     LIMIT 50`
  ).catch(() => ({
    rows: [] as Array<{
      id: string;
      storage_key: string;
      video_codec: string | null;
      width: number | null;
      height: number | null;
      duration_sec: string | number | null;
    }>
  }));

  for (const row of stranded.rows) {
    try {
      await withB2Abortable(
        (signal) => headObject(row.storage_key, signal),
        `headObject(recover ${row.id})`,
        15_000
      );
      const hasCompleteProbe =
        Boolean(row.video_codec) && Boolean(row.width) && Boolean(row.height) && row.duration_sec != null;
      const targetStatus = hasCompleteProbe ? "uploaded" : "needs_probe";
      // Object still exists in B2 -> restore preserving needs_probe quarantine
      await query(
        `UPDATE videos
         SET upload_status = $2, updated_at = NOW()
         WHERE id = $1 AND upload_status = 'deleting' AND r2_deleted_at IS NULL`,
        [row.id, targetStatus]
      ).catch(() => undefined);
    } catch (err) {
      if (isNotFoundError(err)) {
        // Object is already gone from B2 -> mark deleted instead of dangling 'uploaded'
        await query(
          `UPDATE videos
           SET upload_status = 'deleted', r2_deleted_at = NOW(), cover_key = NULL, updated_at = NOW()
           WHERE id = $1 AND upload_status = 'deleting'`,
          [row.id]
        ).catch(() => undefined);
        await recordLog(
          "warn",
          "cleanup",
          `Recovered stranded deleting video ${row.id} as deleted (B2 object no longer exists).`
        ).catch(() => undefined);
      } else {
        console.warn(
          `[cleanup] Could not verify B2 existence for stranded deleting video ${row.id}; will retry:`,
          err instanceof Error ? err.message : err
        );
      }
    }
  }
}

/**
 * Optional Backblaze B2 cleanup respecting app_settings.autoCleanupEnabled and
 * app_settings.autoCleanupDays. NEVER deletes videos marked keep = TRUE or
 * videos with any pending, scheduled, paused, failed, or needs_check posts.
 *
 * Always recovers stranded 'deleting' rows (crash/DB blip recovery) and purges
 * expired temporary OAuth/FB selection records.
 * Rechecks eligibility BEFORE cover delete and again BEFORE main delete,
 * clears cover_key strictly (logging failures), and guards the final 'deleted' UPDATE.
 */
export async function runR2Cleanup(): Promise<number> {
  // Always purge expired temporary OAuth/FB selection records & stale login lockouts
  await query(`DELETE FROM pending_fb_selections WHERE expires_at < NOW()`).catch(() => undefined);
  await query(`DELETE FROM oauth_states WHERE expires_at < NOW()`).catch(() => undefined);
  await query(
    `DELETE FROM login_attempts WHERE window_started_at < NOW() - interval '1 day' AND (locked_until IS NULL OR locked_until < NOW())`
  ).catch(() => undefined);

  await recoverStrandedDeletingVideos();

  if (!isR2Configured()) return 0;

  // Always reap abandoned multipart uploads inactive for >24 hours,
  // reusing ONE dedicated lock connection across the batch (always destroyed after)
  // so cleanup never opens 50 sequential Neon connections.
  const abandoned = await query<{ id: string; storage_key: string; multipart_upload_id: string }>(
    `SELECT id, storage_key, multipart_upload_id
     FROM videos
     WHERE upload_status = 'uploading'
       AND multipart_upload_id IS NOT NULL
       AND updated_at < NOW() - interval '24 hours'
     LIMIT 50`
  ).catch(() => ({ rows: [] as Array<{ id: string; storage_key: string; multipart_upload_id: string }> }));

  if (abandoned.rows.length > 0) {
    try {
      await withSharedSessionLockClient(async (withLock) => {
        const { abortMultipartUpload } = await import("../storage.js");
        for (const row of abandoned.rows) {
          try {
            await withLock(
              `upload:${row.id}`,
              { kind: "text", value: `upload:${row.id}` },
              async () => {
                try {
                  await withB2Abortable(
                    (signal) => abortMultipartUpload(row.storage_key, row.multipart_upload_id, signal),
                    `abortMultipartUpload(${row.id})`
                  );
                } catch (err) {
                  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
                  const alreadyGone =
                    e?.name === "NoSuchUpload" ||
                    e?.Code === "NoSuchUpload" ||
                    e?.$metadata?.httpStatusCode === 404;
                  if (!alreadyGone) throw err;
                }

                const upd = await query(
                  `UPDATE videos
                   SET upload_status = 'failed', multipart_upload_id = NULL, probe_error = 'Upload expired after 24 hours of inactivity.', updated_at = NOW()
                   WHERE id = $1 AND upload_status = 'uploading' AND multipart_upload_id = $2`,
                  [row.id, row.multipart_upload_id]
                );
                if (upd.rowCount) {
                  await recordLog("info", "cleanup", `Reaped abandoned multipart upload for video ${row.id}.`).catch(() => undefined);
                }
              }
            );
          } catch (err) {
            await recordLog(
              "warn",
              "cleanup",
              `Failed to reap abandoned multipart upload for video ${row.id} (will retry next cycle): ${
                err instanceof Error ? err.message : err
              }`
            ).catch(() => undefined);
          }
        }
      });
    } catch (lockErr) {
      const msg = `Skipped abandoned multipart sweep (lock client unavailable): ${lockErr instanceof Error ? lockErr.message : lockErr}`;
      await recordLog("warn", "cleanup", msg).catch(() => undefined);
      const { createNotification } = await import("../notifications.js");
      await createNotification({
        kind: "failure",
        title: "Cleanup lock unavailable",
        message: msg
      }).catch(() => undefined);
    }
  }

  // Sweep B2 directly for untracked orphan multipart uploads (e.g. createMultipartUpload timed out then landed)
  try {
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
    const activeUploads = await withB2Abortable(
      (signal) => listMultipartUploads("videos/", 100, signal),
      "listMultipartUploads(videos/)"
    );
    const staleUploads = activeUploads.filter(
      (u) => u.initiated && u.initiated.getTime() < cutoffMs
    );
    if (staleUploads.length > 0) {
      const uploadIds = staleUploads.map((u) => u.uploadId);
      const trackedRes = await query<{ multipart_upload_id: string }>(
        `SELECT multipart_upload_id FROM videos WHERE multipart_upload_id = ANY($1::text[])`,
        [uploadIds]
      );
      const trackedIds = new Set(trackedRes.rows.map((r) => r.multipart_upload_id));
      const { abortMultipartUpload } = await import("../storage.js");
      for (const orphan of staleUploads) {
        if (trackedIds.has(orphan.uploadId)) continue;
        try {
          await withB2Abortable(
            (signal) => abortMultipartUpload(orphan.key, orphan.uploadId, signal),
            `abortMultipartUpload(untracked ${orphan.key})`
          );
          await recordLog(
            "info",
            "cleanup",
            `Aborted untracked orphan multipart upload for key ${orphan.key}.`
          ).catch(() => undefined);
        } catch (err) {
          const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
          if (e?.name !== "NoSuchUpload" && e?.Code !== "NoSuchUpload" && e?.$metadata?.httpStatusCode !== 404) {
            console.warn(
              `[cleanup] Failed to abort untracked multipart upload ${orphan.key}:`,
              err instanceof Error ? err.message : err
            );
          }
        }
      }
    }
  } catch (err) {
    console.warn("[cleanup] Untracked multipart sweep skipped:", err instanceof Error ? err.message : err);
  }

  // Always reap orphaned cover images (>24h old and not referenced by any video.cover_key), paginating across all pages
  try {
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
    let continuationToken: string | undefined;
    let pageCount = 0;
    do {
      pageCount++;
      const page = await withB2Abortable(
        (signal) => listObjectsPageByPrefix("covers/", 200, continuationToken, signal),
        `listObjectsPageByPrefix(covers/ p${pageCount})`
      );
      const staleKeys = page.items
        .filter((o) => o.lastModified && o.lastModified.getTime() < cutoffMs)
        .map((o) => o.key);
      if (staleKeys.length > 0) {
        const refRes = await query<{ cover_key: string }>(
          `SELECT cover_key FROM videos WHERE cover_key = ANY($1::text[])`,
          [staleKeys]
        );
        const referenced = new Set(refRes.rows.map((r) => r.cover_key));
        for (const orphanKey of staleKeys) {
          if (referenced.has(orphanKey)) continue;
          try {
            await withB2Abortable(
              (signal) => deleteObject(orphanKey, signal),
              `deleteObject(orphanCover)`
            );
          } catch (err) {
            if (!isNotFoundError(err)) {
              console.warn(
                `[cleanup] Failed to reap orphan cover ${orphanKey}:`,
                err instanceof Error ? err.message : err
              );
            }
          }
        }
      }
      continuationToken = page.nextContinuationToken;
    } while (continuationToken && pageCount < 25);
  } catch (err) {
    console.warn("[cleanup] Orphan cover sweep skipped:", err instanceof Error ? err.message : err);
  }

  const settingsRes = await query<{
    value_json: { autoCleanupEnabled?: boolean; autoCleanupDays?: number };
  }>(`SELECT value_json FROM app_settings WHERE key = 'general'`);
  const settings = settingsRes.rows[0]?.value_json;

  // Per spec: main video auto-cleanup is optional (off by default unless enabled)
  if (!settings?.autoCleanupEnabled) {
    return 0;
  }

  const rawDays = Number(settings.autoCleanupDays || config.r2CleanupDays);
  const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.floor(rawDays) : 7;

  const eligible = await query<{ id: string; storage_key: string; cover_key: string | null }>(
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
  for (const candidate of eligible.rows) {
    try {
      // Atomically claim eligibility by transitioning upload_status='uploaded' -> 'deleting'
      const claimed = await query<{ id: string; storage_key: string; cover_key: string | null }>(
        `UPDATE videos v
         SET upload_status = 'deleting', updated_at = NOW()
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
         RETURNING v.id, v.storage_key, v.cover_key`,
        [candidate.id, String(days)]
      );
      if (claimed.rowCount === 0) continue;
      const row = claimed.rows[0];

      const isStillEligible = async () => {
        const check = await query(
          `SELECT 1 FROM videos v
           WHERE v.id = $1
             AND v.keep = FALSE
             AND v.upload_status = 'deleting'
             AND NOT EXISTS (
               SELECT 1 FROM platform_posts pp
               WHERE pp.video_id = v.id AND pp.status NOT IN ('published', 'draft_sent')
             )`,
          [row.id]
        );
        return Boolean(check.rowCount);
      };

      // Recheck Keep / new-post race BEFORE deleting cover
      if (!(await isStillEligible())) {
        await query(
          `UPDATE videos SET upload_status = 'uploaded', updated_at = NOW() WHERE id = $1 AND upload_status = 'deleting'`,
          [row.id]
        );
        continue;
      }

      // Delete cover FIRST so a cover-delete error never leaves the main video deleted while row says 'uploaded'
      let coverFailed = false;
      if (row.cover_key) {
        try {
          await withB2Abortable(
            (signal) => deleteObject(row.cover_key!, signal),
            `deleteObject(cover ${row.id})`
          );
          await query(`UPDATE videos SET cover_key = NULL, updated_at = NOW() WHERE id = $1 AND cover_key = $2`, [row.id, row.cover_key]).catch(
            (clearErr) => {
              console.warn(`[cleanup] Failed to clear cover_key for ${row.id}:`, clearErr instanceof Error ? clearErr.message : clearErr);
            }
          );
        } catch (err) {
          if (!isNotFoundError(err)) {
            coverFailed = true;
            await recordLog(
              "warn",
              "cleanup",
              `Cover delete failed for ${row.id}; restoring video status to retry next cycle: ${
                err instanceof Error ? err.message : err
              }`
            ).catch(() => undefined);
          } else {
            await query(`UPDATE videos SET cover_key = NULL, updated_at = NOW() WHERE id = $1 AND cover_key = $2`, [row.id, row.cover_key]).catch(
              (clearErr) => {
                console.warn(`[cleanup] Failed to clear missing cover_key for ${row.id}:`, clearErr instanceof Error ? clearErr.message : clearErr);
              }
            );
          }
        }
      }
      if (coverFailed) {
        await query(
          `UPDATE videos SET upload_status = 'uploaded', updated_at = NOW() WHERE id = $1 AND upload_status = 'deleting'`,
          [row.id]
        );
        continue;
      }

      // Recheck Keep / new-post race right before deleting the main video object
      if (!(await isStillEligible())) {
        await query(
          `UPDATE videos SET upload_status = 'uploaded', updated_at = NOW() WHERE id = $1 AND upload_status = 'deleting'`,
          [row.id]
        );
        continue;
      }

      try {
        await withB2Abortable(
          (signal) => deleteObject(row.storage_key, signal),
          `deleteObject(video ${row.id})`
        );
      } catch (err) {
        if (!isNotFoundError(err)) {
          // Leave row as 'deleting' so recoverStrandedDeletingVideos reconciles via headObject
          // rather than restoring 'uploaded' over a timed-out delete that may have landed on B2.
          throw err;
        }
      }

      const finalDel = await query(
        `UPDATE videos v
         SET r2_deleted_at = NOW(), upload_status = 'deleted', cover_key = NULL, updated_at = NOW()
         WHERE v.id = $1
           AND v.upload_status = 'deleting'
           AND v.keep = FALSE
           AND NOT EXISTS (
             SELECT 1 FROM platform_posts pp
             WHERE pp.video_id = v.id AND pp.status NOT IN ('published', 'draft_sent')
           )`,
        [row.id]
      );
      if (finalDel.rowCount) {
        cleaned++;
        await recordLog("info", "cleanup", `Auto-cleaned Backblaze B2 media for video ${row.id}.`).catch(
          () => undefined
        );
      } else {
        // NEVER override keep=TRUE or newly created active posts (#13). Leave in 'deleting' and alert.
        await recordLog(
          "error",
          "cleanup",
          `CRITICAL: Video ${row.id} changed eligibility (keep=TRUE or new post) while its B2 object was being deleted. Left in deleting state for manual reconciliation instead of force-marking deleted.`
        ).catch(() => undefined);
        const { createNotification } = await import("../notifications.js");
        await createNotification({
          kind: "failure",
          title: "Cleanup conflict — check video",
          message: `Video ${row.id} was pinned or re-queued during auto-cleanup. Verify its B2 object before publishing or deleting.`,
          videoId: row.id
        }).catch(() => undefined);
      }
    } catch (err) {
      await recordLog(
        "error",
        "cleanup",
        `Failed to delete Backblaze B2 objects for video ${candidate.id} (will reconcile via headObject): ${
          err instanceof Error ? err.message : err
        }`
      ).catch(() => undefined);
    }
  }
  return cleaned;
}
