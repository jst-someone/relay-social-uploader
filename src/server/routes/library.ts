import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { query } from "../db.js";
import type { FolderDTO } from "../../shared/types.js";

export const libraryRouter = Router();
libraryRouter.use(requireAuth);

// Folders list with video counts
libraryRouter.get("/folders", async (_req, res) => {
  const result = await query<{
    id: string;
    name: string;
    description: string | null;
    color: string;
    video_count: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT f.*, COUNT(v.id)::text AS video_count
     FROM folders f
     LEFT JOIN videos v ON v.folder_id = f.id AND v.r2_deleted_at IS NULL AND v.upload_status IN ('uploaded', 'needs_probe', 'delete_failed')
     GROUP BY f.id
     ORDER BY f.name ASC`
  );
  const folders: FolderDTO[] = result.rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    color: r.color,
    videoCount: Number(r.video_count),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString()
  }));
  res.json({ folders });
});

const folderSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(240).nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#6B7280")
});

libraryRouter.post("/folders", async (req, res) => {
  const parsed = folderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid folder name." });
    return;
  }
  try {
    const ins = await query<{
      id: string;
      name: string;
      description: string | null;
      color: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO folders (name, description, color) VALUES ($1, $2, $3) RETURNING *`,
      [parsed.data.name.trim(), parsed.data.description ?? null, parsed.data.color]
    );
    const r = ins.rows[0];
    res.status(201).json({
      folder: {
        id: r.id,
        name: r.name,
        description: r.description,
        color: r.color,
        videoCount: 0,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString()
      }
    });
  } catch {
    res.status(409).json({ error: "A folder with that name already exists." });
  }
});

libraryRouter.delete("/folders/:id", async (req, res) => {
  await query(`DELETE FROM folders WHERE id = $1`, [String(req.params.id)]);
  res.json({ ok: true });
});

// Storage monitor & Backblaze B2 budget
libraryRouter.get("/storage", async (_req, res) => {
  const stats = await query<{
    total_bytes: string;
    video_count: string;
    kept_bytes: string;
    incomplete_count: string;
    incomplete_bytes: string;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN r2_deleted_at IS NULL AND upload_status IN ('uploaded', 'needs_probe', 'delete_failed') THEN size_bytes ELSE 0 END), 0)::text AS total_bytes,
       COUNT(CASE WHEN r2_deleted_at IS NULL AND upload_status IN ('uploaded', 'needs_probe', 'delete_failed') THEN 1 END)::text AS video_count,
       COALESCE(SUM(CASE WHEN r2_deleted_at IS NULL AND upload_status IN ('uploaded', 'needs_probe', 'delete_failed') AND keep = TRUE THEN size_bytes ELSE 0 END), 0)::text AS kept_bytes,
       COUNT(CASE WHEN r2_deleted_at IS NULL
         AND upload_status IN ('uploading', 'failed')
         AND NOT EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = videos.id)
         AND (upload_status = 'failed' OR updated_at < NOW() - interval '30 minutes')
         THEN 1 END)::text AS incomplete_count,
       COALESCE(SUM(CASE WHEN r2_deleted_at IS NULL
         AND upload_status IN ('uploading', 'failed')
         AND NOT EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = videos.id)
         AND (upload_status = 'failed' OR updated_at < NOW() - interval '30 minutes')
         THEN size_bytes ELSE 0 END), 0)::text AS incomplete_bytes
     FROM videos`
  );
  const [settingsRes, schedRes] = await Promise.all([
    query<{ value_json: { r2BudgetGb?: number; autoCleanupEnabled?: boolean; autoCleanupDays?: number } }>(
      `SELECT value_json FROM app_settings WHERE key = 'general'`
    ),
    query<{ value_json: { lastCleanupAt?: string | null } }>(
      `SELECT value_json FROM app_settings WHERE key = 'scheduler_status'`
    )
  ]);
  const row = stats.rows[0];
  const s = settingsRes.rows[0]?.value_json ?? {};
  const autoCleanupDays = Number(s.autoCleanupDays ?? 7);
  const autoCleanupEnabled = Boolean(s.autoCleanupEnabled) && autoCleanupDays > 0;
  res.json({
    usedBytes: Number(row.total_bytes),
    keptBytes: Number(row.kept_bytes),
    activeVideos: Number(row.video_count),
    incompleteCount: Number(row.incomplete_count),
    incompleteBytes: Number(row.incomplete_bytes),
    budgetGb: Number(s.r2BudgetGb ?? 10),
    autoCleanupEnabled,
    autoCleanupDays,
    lastCleanupAt: schedRes.rows[0]?.value_json?.lastCleanupAt ?? null
  });
});

function isB2NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.name === "NoSuchUpload" ||
    e.Code === "NoSuchKey" ||
    e.Code === "NoSuchUpload" ||
    e.$metadata?.httpStatusCode === 404
  );
}

// Recover completed-but-stuck stale uploading rows (as needs_probe) or abort/remove unfinished ones.
// Safe against active uploads: requires upload_status='failed' OR updated_at > 30 min old, AND takes
// the per-video upload advisory lock before touching B2 or deleting DB rows.
libraryRouter.post("/incomplete-uploads/cleanup", async (_req, res) => {
  const { abortMultipartUpload, deleteObject, headObject, isR2Configured } = await import("../storage.js");
  const { withUploadVideoLock } = await import("./uploads.js");
  const rowsRes = await query<{
    id: string;
    storage_key: string;
    cover_key: string | null;
    multipart_upload_id: string | null;
    upload_status: string;
    size_bytes: string | number;
  }>(
    `SELECT id, storage_key, cover_key, multipart_upload_id, upload_status, size_bytes
     FROM videos
     WHERE r2_deleted_at IS NULL
       AND upload_status IN ('uploading', 'failed')
       AND NOT EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = videos.id)
       AND (upload_status = 'failed' OR updated_at < NOW() - interval '30 minutes')
     ORDER BY created_at DESC
     LIMIT 50`
  );

  let recovered = 0;
  let removed = 0;
  let skipped = 0;
  const b2Ready = isR2Configured();

  for (const row of rowsRes.rows) {
    try {
      const acquired = await withUploadVideoLock(row.id, async () => {
        // Re-check row status AND staleness under lock so we never race active slow uploads
        const freshRes = await query<{
          storage_key: string;
          cover_key: string | null;
          multipart_upload_id: string | null;
          upload_status: string;
          size_bytes: string | number;
          r2_deleted_at: Date | null;
          has_posts: boolean;
          is_stale: boolean;
        }>(
          `SELECT v.storage_key, v.cover_key, v.multipart_upload_id, v.upload_status, v.size_bytes, v.r2_deleted_at,
                  EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = v.id) AS has_posts,
                  (v.upload_status = 'failed' OR v.updated_at < NOW() - interval '30 minutes') AS is_stale
           FROM videos v
           WHERE v.id = $1`,
          [row.id]
        );
        const fresh = freshRes.rows[0];
        if (
          !fresh ||
          fresh.r2_deleted_at ||
          fresh.has_posts ||
          !fresh.is_stale ||
          !["uploading", "failed"].includes(fresh.upload_status)
        ) {
          skipped += 1;
          return;
        }

        if (b2Ready) {
          let existing: { sizeBytes: number; contentType: string | null } | null = null;
          try {
            existing = await headObject(fresh.storage_key, AbortSignal.timeout(15_000));
          } catch (err) {
            if (!isB2NotFoundError(err)) {
              skipped += 1;
              return;
            }
          }

          if (existing && existing.sizeBytes > 0 && existing.sizeBytes === Number(fresh.size_bytes)) {
            if (fresh.multipart_upload_id) {
              await abortMultipartUpload(fresh.storage_key, fresh.multipart_upload_id, AbortSignal.timeout(15_000)).catch(
                () => undefined
              );
            }
            const upd = await query(
              `UPDATE videos
               SET upload_status = 'needs_probe',
                   multipart_upload_id = NULL,
                   probe_error = 'Recovered from interrupted upload; click Re-probe to inspect.',
                   updated_at = NOW()
               WHERE id = $1 AND upload_status IN ('uploading', 'failed') AND r2_deleted_at IS NULL`,
              [row.id]
            );
            if (upd.rowCount && upd.rowCount > 0) recovered += 1;
            return;
          }

          if (existing && existing.sizeBytes > 0) {
            try {
              await deleteObject(fresh.storage_key, AbortSignal.timeout(15_000));
            } catch (err) {
              if (!isB2NotFoundError(err)) {
                skipped += 1;
                return;
              }
            }
          }

          if (fresh.cover_key) {
            try {
              await deleteObject(fresh.cover_key, AbortSignal.timeout(15_000));
            } catch (err) {
              if (!isB2NotFoundError(err)) {
                skipped += 1;
                return;
              }
            }
          }

          if (fresh.multipart_upload_id) {
            try {
              await abortMultipartUpload(fresh.storage_key, fresh.multipart_upload_id, AbortSignal.timeout(15_000));
            } catch (err) {
              if (!isB2NotFoundError(err)) {
                skipped += 1;
                return;
              }
            }
          }
        } else if (fresh.upload_status !== "failed" || fresh.multipart_upload_id) {
          skipped += 1;
          return;
        }

        const del = await query(
          `DELETE FROM videos
           WHERE id = $1
             AND r2_deleted_at IS NULL
             AND upload_status IN ('uploading', 'failed')
             AND NOT EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = videos.id)`,
          [row.id]
        );
        if (del.rowCount && del.rowCount > 0) removed += 1;
      });
      if (!acquired) skipped += 1;
    } catch {
      skipped += 1;
    }
  }

  res.json({ recovered, removed, skipped });
});

// Check duplicate video by SHA-256 hash
libraryRouter.get("/duplicates", async (req, res) => {
  const hash = typeof req.query.hash === "string" ? req.query.hash.trim() : "";
  if (!hash) {
    res.json({ matches: [] });
    return;
  }
  const matches = await query<{
    id: string;
    title: string | null;
    original_filename: string;
    created_at: Date;
    account_ids: string[] | null;
  }>(
    `SELECT v.id, v.title, v.original_filename, v.created_at,
            ARRAY_REMOVE(ARRAY_AGG(pp.social_account_id), NULL) AS account_ids
     FROM videos v
     LEFT JOIN platform_posts pp ON pp.video_id = v.id
     WHERE v.file_hash = $1 AND v.upload_status = 'uploaded'
     GROUP BY v.id
     ORDER BY v.created_at DESC`,
    [hash]
  );
  res.json({
    matches: matches.rows.map((m) => ({
      id: m.id,
      title: m.title || m.original_filename,
      createdAt: m.created_at.toISOString(),
      postedAccountIds: m.account_ids ?? []
    }))
  });
});

// Update library metadata on a video (folder, tags, keep, title, defaultCaption)
const patchVideoSchema = z.object({
  folderId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string()).optional(),
  keep: z.boolean().optional(),
  title: z.string().max(255).nullable().optional(),
  defaultCaption: z.string().max(5000).nullable().optional()
});

libraryRouter.patch("/videos/:id", async (req, res) => {
  const parsed = patchVideoSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid video library metadata." });
    return;
  }
  const id = String(req.params.id);
  const sets: string[] = ["updated_at = NOW()"];
  const params: unknown[] = [id];

  if (parsed.data.folderId !== undefined) {
    params.push(parsed.data.folderId);
    sets.push(`folder_id = $${params.length}`);
  }
  if (parsed.data.tags !== undefined) {
    params.push(parsed.data.tags.map((t) => t.trim()).filter(Boolean));
    sets.push(`tags = $${params.length}::text[]`);
  }
  if (parsed.data.keep !== undefined) {
    params.push(parsed.data.keep);
    sets.push(`keep = $${params.length}`);
  }
  if (parsed.data.title !== undefined) {
    params.push(parsed.data.title);
    sets.push(`title = $${params.length}`);
  }
  if (parsed.data.defaultCaption !== undefined) {
    params.push(parsed.data.defaultCaption);
    sets.push(`default_caption = $${params.length}`);
  }

  const updated = await query(
    `UPDATE videos SET ${sets.join(", ")} WHERE id = $1 AND upload_status <> 'deleting' RETURNING id`,
    params
  );
  if (updated.rowCount === 0) {
    const check = await query<{ upload_status: string }>(`SELECT upload_status FROM videos WHERE id = $1`, [id]);
    if (check.rowCount === 0) {
      res.status(404).json({ error: "Video not found." });
      return;
    }
    res.status(409).json({
      error: "Video is currently being cleaned up and cannot be modified right now."
    });
    return;
  }
  res.json({ ok: true });
});

// Presigned download URL for any non-deleted video in Library (uses renamed title + original extension)
libraryRouter.get("/videos/:id/download", async (req, res) => {
  const id = String(req.params.id);
  const { getPresignedGetUrl, isR2Configured } = await import("../storage.js");
  if (!isR2Configured()) {
    res.status(503).json({ error: "Backblaze B2 is not configured." });
    return;
  }
  const rowRes = await query<{
    storage_key: string;
    title: string | null;
    original_filename: string;
    r2_deleted_at: Date | null;
    upload_status: string;
  }>(
    `SELECT storage_key, title, original_filename, r2_deleted_at, upload_status
     FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const row = rowRes.rows[0];
  if (row.r2_deleted_at || row.upload_status === "deleted") {
    res.status(410).json({ error: "Video file has already been deleted from Backblaze B2." });
    return;
  }
  if (row.upload_status === "uploading") {
    res.status(409).json({ error: "Video upload is still in progress." });
    return;
  }
  const extMatch = row.original_filename.match(/(\.[a-zA-Z0-9]{1,8})$/);
  const ext = extMatch ? extMatch[1] : ".mp4";
  const baseName = (row.title || row.original_filename.replace(/\.[^.]+$/, "") || "video")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .trim()
    .slice(0, 120);
  const filename = baseName.toLowerCase().endsWith(ext.toLowerCase()) ? baseName : `${baseName}${ext}`;
  const url = await getPresignedGetUrl(row.storage_key, 3600, filename);
  res.json({ url, filename });
});
