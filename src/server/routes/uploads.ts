import crypto from "node:crypto";
import path from "node:path";
import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { query } from "../db.js";
import { probeVideoUrl } from "../media.js";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  DEFAULT_PART_SIZE_BYTES,
  getPresignedGetUrl,
  getPresignedPutUrl,
  headObject,
  isR2Configured,
  signMultipartPartUrls
} from "../storage.js";
import { validateVideoForPlatforms } from "../../shared/validation.js";

export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);

const initSchema = z.object({
  filename: z.string().min(1).max(255),
  sizeBytes: z.number().int().positive().max(4 * 1024 * 1024 * 1024),
  mimeType: z.string().min(1).max(100).default("video/mp4"),
  folderId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string()).optional(),
  fileHash: z.string().max(128).nullable().optional(),
  keep: z.boolean().optional(),
  title: z.string().max(255).nullable().optional(),
  defaultCaption: z.string().max(5000).nullable().optional()
});

function safeExt(filename: string): string {
  const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, "");
  return ext && ext.length <= 8 ? ext : ".mp4";
}

uploadsRouter.post("/", async (req, res) => {
  if (!isR2Configured()) {
    res.status(503).json({
      error: "Backblaze B2 is not configured. Set B2_ENDPOINT, B2_REGION, B2_KEY_ID, B2_APP_KEY, and B2_BUCKET environment variables first."
    });
    return;
  }

  const parsed = initSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid upload metadata.", details: parsed.error.flatten() });
    return;
  }

  const { filename, sizeBytes, mimeType, folderId, tags, fileHash, keep, title, defaultCaption } = parsed.data;
  const videoId = crypto.randomUUID();
  const datePrefix = new Date().toISOString().slice(0, 10);
  const storageKey = `videos/${datePrefix}/${videoId}${safeExt(filename)}`;

  const partSize = DEFAULT_PART_SIZE_BYTES;
  const partCount = Math.max(1, Math.ceil(sizeBytes / partSize));
  const initialPartCount = Math.min(partCount, 50); // Batch sign first 50 parts (500 MB)

  const uploadId = await createMultipartUpload(storageKey, mimeType);
  const partNumbers = Array.from({ length: initialPartCount }, (_, i) => i + 1);
  const parts = await signMultipartPartUrls(storageKey, uploadId, partNumbers, 3600);

  await query(
    `INSERT INTO videos (
       id, title, default_caption, original_filename, storage_key, mime_type, size_bytes,
       multipart_upload_id, upload_status, folder_id, tags, file_hash, keep
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'uploading',$9,$10::text[],$11,$12)`,
    [
      videoId,
      title ?? null,
      defaultCaption ?? null,
      filename,
      storageKey,
      mimeType,
      sizeBytes,
      uploadId,
      folderId ?? null,
      (tags ?? []).map((t) => t.trim()).filter(Boolean),
      fileHash ?? null,
      Boolean(keep)
    ]
  );

  res.status(201).json({
    videoId,
    storageKey,
    uploadId,
    partSize,
    partCount,
    parts
  });
});

const signPartsSchema = z.object({
  partNumbers: z.array(z.number().int().min(1).max(10000)).min(1).max(100)
});

uploadsRouter.post("/:id/parts", async (req, res) => {
  const parsed = signPartsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid partNumbers." });
    return;
  }

  const rowRes = await query<{ storage_key: string; multipart_upload_id: string | null }>(
    `SELECT storage_key, multipart_upload_id FROM videos WHERE id = $1 AND upload_status = 'uploading'`,
    [String(req.params.id)]
  );
  if (rowRes.rowCount === 0 || !rowRes.rows[0].multipart_upload_id) {
    res.status(404).json({ error: "Active multipart upload not found." });
    return;
  }

  const parts = await signMultipartPartUrls(
    rowRes.rows[0].storage_key,
    rowRes.rows[0].multipart_upload_id,
    parsed.data.partNumbers,
    3600
  );
  res.json({ parts });
});

const completeSchema = z.object({
  parts: z
    .array(
      z.object({
        partNumber: z.number().int().min(1),
        etag: z.string().min(1)
      })
    )
    .min(1)
});

uploadsRouter.post("/:id/complete", async (req, res) => {
  const id = String(req.params.id);
  const parsed = completeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide uploaded part ETags." });
    return;
  }

  const rowRes = await query<{
    id: string;
    storage_key: string;
    multipart_upload_id: string | null;
    mime_type: string;
    size_bytes: string | number;
  }>(
    `SELECT id, storage_key, multipart_upload_id, mime_type, size_bytes
     FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video record not found." });
    return;
  }
  const row = rowRes.rows[0];
  if (!row.multipart_upload_id) {
    res.status(400).json({ error: "Upload is already finalized." });
    return;
  }

  await completeMultipartUpload(row.storage_key, row.multipart_upload_id, parsed.data.parts);
  const meta = await headObject(row.storage_key);
  const actualSize = meta.sizeBytes || Number(row.size_bytes);

  // Server-side FFprobe validation streaming straight from Backblaze B2 presigned GET URL
  let probeInfo = {
    durationSec: null as number | null,
    width: null as number | null,
    height: null as number | null,
    fps: null as number | null,
    videoCodec: null as string | null,
    audioCodec: null as string | null,
    sizeBytes: actualSize,
    mimeType: row.mime_type
  };
  let probeError: string | null = null;

  try {
    const signedUrl = await getPresignedGetUrl(row.storage_key, 900);
    probeInfo = await probeVideoUrl(signedUrl, actualSize, row.mime_type);
  } catch (err) {
    probeError = err instanceof Error ? err.message : "Failed to inspect video metadata.";
    console.warn(`[probe] Video ${id} probe warning:`, probeError);
  }

  const validation = validateVideoForPlatforms(probeInfo);

  await query(
    `UPDATE videos
     SET upload_status = 'uploaded',
         multipart_upload_id = NULL,
         size_bytes = $2,
         duration_sec = $3,
         width = $4,
         height = $5,
         fps = $6,
         video_codec = $7,
         audio_codec = $8,
         probe_error = $9,
         validation_json = $10::jsonb,
         updated_at = NOW()
     WHERE id = $1`,
    [
      id,
      actualSize,
      probeInfo.durationSec,
      probeInfo.width,
      probeInfo.height,
      probeInfo.fps,
      probeInfo.videoCodec,
      probeInfo.audioCodec,
      probeError,
      JSON.stringify(validation)
    ]
  );

  res.json({
    ok: true,
    videoId: id,
    probe: probeInfo,
    probeError,
    validation
  });
});

uploadsRouter.post("/:id/abort", async (req, res) => {
  const id = String(req.params.id);
  const rowRes = await query<{ storage_key: string; multipart_upload_id: string | null }>(
    `SELECT storage_key, multipart_upload_id FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const row = rowRes.rows[0];
  if (row.multipart_upload_id) {
    await abortMultipartUpload(row.storage_key, row.multipart_upload_id).catch(() => undefined);
  }
  await query(
    `UPDATE videos SET upload_status = 'failed', multipart_upload_id = NULL, updated_at = NOW() WHERE id = $1`,
    [id]
  );
  res.json({ ok: true });
});

const coverSchema = z.object({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]).default("image/jpeg")
});

uploadsRouter.post("/:id/cover", async (req, res) => {
  const id = String(req.params.id);
  const parsed = coverSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Cover must be JPEG, PNG, or WebP." });
    return;
  }

  const rowRes = await query<{ id: string }>(`SELECT id FROM videos WHERE id = $1`, [id]);
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }

  const ext = parsed.data.contentType === "image/png" ? "png" : parsed.data.contentType === "image/webp" ? "webp" : "jpg";
  const coverKey = `covers/${id}.${ext}`;
  const uploadUrl = await getPresignedPutUrl(coverKey, parsed.data.contentType, 900);

  await query(`UPDATE videos SET cover_key = $2, updated_at = NOW() WHERE id = $1`, [id, coverKey]);
  res.json({ coverKey, uploadUrl });
});
