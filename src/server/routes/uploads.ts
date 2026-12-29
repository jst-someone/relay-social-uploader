import crypto from "node:crypto";
import path from "node:path";
import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { getPool, query, withAdvisoryLock } from "../db.js";
import { FfprobeUnavailableError, probeVideoUrl } from "../media.js";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  DEFAULT_PART_SIZE_BYTES,
  deleteObject,
  getPresignedGetUrl,
  getPresignedPutUrl,
  headObject,
  isR2Configured,
  signMultipartPartUrls
} from "../storage.js";
import { validateVideoForPlatforms } from "../../shared/validation.js";

export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const ALLOWED_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-m4v",
  "video/mpeg",
  "video/3gpp",
  "video/x-matroska"
]);
const ALLOWED_EXTS = new Set([".mp4", ".mov", ".webm", ".m4v", ".mpeg", ".mpg", ".3gp", ".mkv"]);

const initSchema = z.object({
  filename: z.string().min(1).max(255),
  sizeBytes: z.number().int().positive().max(MAX_UPLOAD_BYTES),
  mimeType: z.string().min(1).max(100).default("video/mp4"),
  folderId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string()).optional(),
  fileHash: z.string().max(128).nullable().optional(),
  keep: z.boolean().optional(),
  title: z.string().max(255).nullable().optional(),
  defaultCaption: z.string().max(5000).nullable().optional()
});

const MIME_TO_EXTS: Record<string, string[]> = {
  "video/mp4": [".mp4", ".m4v"],
  "video/quicktime": [".mov", ".mp4"],
  "video/webm": [".webm"],
  "video/x-m4v": [".m4v", ".mp4"],
  "video/mpeg": [".mpeg", ".mpg"],
  "video/3gpp": [".3gp"],
  "video/x-matroska": [".mkv"]
};

function safeExt(filename: string, normalizedMime: string): string {
  const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, "");
  const allowedForMime = MIME_TO_EXTS[normalizedMime];
  if (ext && ALLOWED_EXTS.has(ext) && (!allowedForMime || allowedForMime.includes(ext))) {
    return ext;
  }
  return allowedForMime?.[0] ?? ".mp4";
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
  const normalizedMime = mimeType.toLowerCase().split(";")[0].trim();
  if (!ALLOWED_VIDEO_MIMES.has(normalizedMime)) {
    res.status(400).json({ error: `Unsupported video MIME type "${mimeType}". Use MP4, MOV, or WebM.` });
    return;
  }
  const rawExt = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, "");
  if (rawExt && !ALLOWED_EXTS.has(rawExt)) {
    res.status(400).json({ error: `Unsupported file extension "${rawExt}". Use MP4, MOV, or WebM.` });
    return;
  }
  const allowedForMime = MIME_TO_EXTS[normalizedMime];
  if (rawExt && allowedForMime && !allowedForMime.includes(rawExt)) {
    res.status(400).json({ error: `File extension "${rawExt}" does not match MIME type "${normalizedMime}".` });
    return;
  }

  const videoId = crypto.randomUUID();
  const datePrefix = new Date().toISOString().slice(0, 10);
  const storageKey = `videos/${datePrefix}/${videoId}${safeExt(filename, normalizedMime)}`;

  const partSize = DEFAULT_PART_SIZE_BYTES;
  const partCount = Math.max(1, Math.ceil(sizeBytes / partSize));
  const initialPartCount = Math.min(partCount, 50); // Batch sign first 50 parts (500 MB)

  const uploadId = await withRouteB2Timeout(
    (signal) => createMultipartUpload(storageKey, normalizedMime, signal),
    "createMultipartUpload"
  );
  try {
    const partNumbers = Array.from({ length: initialPartCount }, (_, i) => i + 1);
    const parts = await signMultipartPartUrls(storageKey, uploadId, partNumbers, 3600);

    await query(
      `INSERT INTO videos (
         id, title, default_caption, original_filename, storage_key, mime_type, size_bytes,
         part_size_bytes, multipart_upload_id, upload_status, folder_id, tags, file_hash, keep
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'uploading',$10,$11::text[],$12,$13)`,
      [
        videoId,
        title ?? null,
        defaultCaption ?? null,
        filename,
        storageKey,
        normalizedMime,
        sizeBytes,
        partSize,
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
  } catch (err) {
    // Prevent orphaned multipart uploads in Backblaze B2 when DB insert or signing fails
    await withRouteB2Timeout(
      (signal) => abortMultipartUpload(storageKey, uploadId, signal),
      "abortMultipartUpload(initRollback)"
    ).catch(() => undefined);
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === "23503") {
      res.status(400).json({ error: "Selected folder does not exist." });
      return;
    }
    throw err;
  }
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

  const rowRes = await query<{
    storage_key: string;
    multipart_upload_id: string | null;
    size_bytes: string | number;
    part_size_bytes: string | number | null;
  }>(
    `SELECT storage_key, multipart_upload_id, size_bytes, part_size_bytes
     FROM videos WHERE id = $1 AND upload_status = 'uploading'`,
    [String(req.params.id)]
  );
  if (rowRes.rowCount === 0 || !rowRes.rows[0].multipart_upload_id) {
    res.status(404).json({ error: "Active multipart upload not found." });
    return;
  }

  const row = rowRes.rows[0];
  if (!row.multipart_upload_id) {
    res.status(404).json({ error: "Active multipart upload not found." });
    return;
  }
  const effectivePartSize =
    row.part_size_bytes && Number(row.part_size_bytes) > 0
      ? Number(row.part_size_bytes)
      : DEFAULT_PART_SIZE_BYTES;
  const maxPart = Math.max(1, Math.ceil(Number(row.size_bytes) / effectivePartSize));
  if (parsed.data.partNumbers.some((n) => n > maxPart)) {
    res.status(400).json({ error: `Part numbers must be between 1 and ${maxPart}.` });
    return;
  }

  const parts = await signMultipartPartUrls(
    row.storage_key,
    row.multipart_upload_id,
    parsed.data.partNumbers,
    3600
  );
  await query(
    `UPDATE videos SET updated_at = NOW() WHERE id = $1 AND upload_status = 'uploading'`,
    [String(req.params.id)]
  ).catch(() => undefined);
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
    .min(1),
  clientProbe: z
    .object({
      durationSec: z.number().positive().max(86_400).nullable().optional(),
      width: z.number().int().positive().max(16_384).nullable().optional(),
      height: z.number().int().positive().max(16_384).nullable().optional()
    })
    .optional()
});

export async function withUploadVideoLock(videoId: string, fn: () => Promise<void>): Promise<boolean> {
  const result = await withAdvisoryLock(
    {
      name: `upload:${videoId}`,
      key: { kind: "text", value: `upload:${videoId}` },
      mode: "session",
      tryOnly: true
    },
    async () => {
      await fn();
    }
  );
  return result.acquired;
}

uploadsRouter.post("/:id/complete", async (req, res) => {
  const id = String(req.params.id);
  const parsed = completeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide uploaded part ETags." });
    return;
  }

  const locked = await withUploadVideoLock(id, async () => {
    const rowRes = await query<{
    id: string;
    storage_key: string;
    multipart_upload_id: string | null;
    upload_status: string;
    mime_type: string;
    size_bytes: string | number;
    part_size_bytes: string | number | null;
    duration_sec: string | number | null;
    width: number | null;
    height: number | null;
    fps: string | number | null;
    video_codec: string | null;
    audio_codec: string | null;
    probe_error: string | null;
    validation_json: Record<string, unknown>;
  }>(
    `SELECT id, storage_key, multipart_upload_id, upload_status, mime_type, size_bytes, part_size_bytes,
            duration_sec, width, height, fps, video_codec, audio_codec, probe_error, validation_json
     FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video record not found." });
    return;
  }
  const row = rowRes.rows[0];

  // Idempotent replay: if upload already completed (or quarantined for probing), return stored result
  if ((row.upload_status === "uploaded" || row.upload_status === "needs_probe") && !row.multipart_upload_id) {
    res.json({
      ok: true,
      videoId: id,
      uploadStatus: row.upload_status,
      probe: {
        durationSec: row.duration_sec !== null ? Number(row.duration_sec) : null,
        width: row.width,
        height: row.height,
        fps: row.fps !== null ? Number(row.fps) : null,
        videoCodec: row.video_codec,
        audioCodec: row.audio_codec,
        sizeBytes: Number(row.size_bytes),
        mimeType: row.mime_type
      },
      probeError: row.probe_error,
      validation: row.validation_json
    });
    return;
  }

  if (!row.multipart_upload_id) {
    res.status(400).json({ error: "Upload is already finalized or aborted." });
    return;
  }

  // Verify part contiguity (1..N with no duplicates or gaps) using stored per-upload part_size_bytes
  const effectivePartSize =
    row.part_size_bytes && Number(row.part_size_bytes) > 0
      ? Number(row.part_size_bytes)
      : DEFAULT_PART_SIZE_BYTES;
  const expectedParts = Math.max(1, Math.ceil(Number(row.size_bytes) / effectivePartSize));
  const sortedNums = parsed.data.parts.map((p) => p.partNumber).sort((a, b) => a - b);
  if (sortedNums.length !== expectedParts) {
    res.status(400).json({
      error: `Expected ${expectedParts} uploaded part(s), received ${sortedNums.length}.`
    });
    return;
  }
  for (let i = 0; i < sortedNums.length; i++) {
    if (sortedNums[i] !== i + 1) {
      res.status(400).json({ error: `Missing or duplicate part number around part ${i + 1}.` });
      return;
    }
  }

  // Complete multipart upload on B2 (tolerating already-completed retries by verifying headObject)
  try {
    await withRouteB2Timeout(
      (signal) => completeMultipartUpload(row.storage_key, row.multipart_upload_id!, parsed.data.parts, signal),
      "completeMultipartUpload",
      30_000
    );
  } catch (err) {
    const exists = await withRouteB2Timeout(
      (signal) => headObject(row.storage_key, signal),
      "headObject(completeRetry)"
    ).catch(() => null);
    if (!exists || exists.sizeBytes <= 0) {
      throw err;
    }
  }

  const meta = await withRouteB2Timeout(
    (signal) => headObject(row.storage_key, signal),
    "headObject(complete)"
  );
  const actualSize = meta.sizeBytes;
  const declaredSize = Number(row.size_bytes);
  if (actualSize <= 0 || actualSize > MAX_UPLOAD_BYTES || actualSize !== declaredSize) {
    const msg =
      actualSize !== declaredSize
        ? `Uploaded size (${actualSize} bytes) does not match declared size (${declaredSize} bytes).`
        : "Uploaded file size is invalid or exceeds 4 GB limit.";
    const failRes = await query(
      `UPDATE videos
       SET upload_status = 'failed', multipart_upload_id = NULL, probe_error = $2, updated_at = NOW()
       WHERE id = $1 AND upload_status = 'uploading'`,
      [id, msg]
    );
    if (failRes.rowCount && failRes.rowCount > 0) {
      await withRouteB2Timeout(
        (signal) => deleteObject(row.storage_key, signal),
        "deleteObject(sizeMismatch)"
      ).catch((delErr) => {
        console.warn(`[uploads] Failed to delete size-mismatched object ${row.storage_key}:`, delErr instanceof Error ? delErr.message : delErr);
      });
    }
    res.status(400).json({ error: msg });
    return;
  }

  // Server-side inspection (pure-JS MP4/MOV probe first, then FFprobe) straight from private Backblaze B2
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
  let needsProbe = false;

  try {
    const signedUrl = await getPresignedGetUrl(row.storage_key, 900);
    probeInfo = await probeVideoUrl(signedUrl, actualSize, row.mime_type);
    if (!probeInfo.videoCodec || !probeInfo.width || !probeInfo.height || probeInfo.durationSec == null) {
      probeError = "File does not appear to contain a valid video stream.";
      needsProbe = true;
    }
  } catch (err) {
    const { redactSecrets } = await import("../logger.js");
    const msg = redactSecrets(err instanceof Error ? err.message : "Failed to inspect video metadata.");
    probeError = msg;
    needsProbe = true;
    if (err instanceof FfprobeUnavailableError) {
      const cp = parsed.data.clientProbe;
      if (cp) {
        if (cp.durationSec != null) probeInfo.durationSec = Number(cp.durationSec.toFixed(2));
        if (cp.width != null) probeInfo.width = cp.width;
        if (cp.height != null) probeInfo.height = cp.height;
      }
      console.warn(`[probe] Video ${id} quarantined as needs_probe (server probe unavailable):`, msg);
    } else {
      console.warn(`[probe] Video ${id} probe error:`, msg);
    }
  }

  const validation = validateVideoForPlatforms(probeInfo, probeError);
  const nextUploadStatus = needsProbe ? "needs_probe" : "uploaded";

  const updRes = await query(
    `UPDATE videos
     SET upload_status = $11,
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
     WHERE id = $1 AND upload_status = 'uploading'`,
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
      JSON.stringify(validation),
      nextUploadStatus
    ]
  );

  if (!updRes.rowCount) {
    const latest = await query<{ upload_status: string }>(`SELECT upload_status FROM videos WHERE id = $1`, [id]);
    if (latest.rows[0]?.upload_status !== "uploaded" && latest.rows[0]?.upload_status !== "needs_probe") {
      res.status(409).json({
        error: "Upload was aborted or expired before completion could be recorded."
      });
      return;
    }
    res.json({
      ok: true,
      videoId: id,
      uploadStatus: latest.rows[0]?.upload_status ?? nextUploadStatus,
      probe: probeInfo,
      probeError,
      validation
    });
    return;
  }

  res.json({
    ok: true,
    videoId: id,
    uploadStatus: nextUploadStatus,
    probe: probeInfo,
    probeError,
    validation
  });
  });
  if (!locked) {
    res.status(409).json({ error: "Upload completion or abort is already in progress for this video." });
  }
});

uploadsRouter.post("/:id/abort", async (req, res) => {
  const id = String(req.params.id);
  const locked = await withUploadVideoLock(id, async () => {
    const rowRes = await query<{
      storage_key: string;
      multipart_upload_id: string | null;
      upload_status: string;
      size_bytes: string | number;
    }>(
      `SELECT storage_key, multipart_upload_id, upload_status, size_bytes FROM videos WHERE id = $1`,
      [id]
    );
    if (rowRes.rowCount === 0) {
      res.status(404).json({ error: "Video not found." });
      return;
    }
    const row = rowRes.rows[0];
    // Never destroy an already-uploaded or quarantined video on a stray abort request
    if (row.upload_status !== "uploading") {
      res.json({ ok: true, skipped: true, uploadStatus: row.upload_status });
      return;
    }
    // Check if B2 already completed the object before aborting — FAIL CLOSED on transient error (#7)
    if (isR2Configured()) {
      let existingObj: { sizeBytes: number; contentType: string | null } | null = null;
      try {
        existingObj = await withRouteB2Timeout(
          (signal) => headObject(row.storage_key, signal),
          "headObject(abortGuard)"
        );
      } catch (err) {
        if (!isNotFoundB2Error(err)) {
          res.status(503).json({
            error: "Could not verify whether Backblaze B2 already stored this upload. Refusing to abort — retry or check Library shortly."
          });
          return;
        }
      }
      if (existingObj && existingObj.sizeBytes > 0 && existingObj.sizeBytes === Number(row.size_bytes)) {
        res.status(409).json({
          error: "Upload already finished storing in Backblaze B2; refusing to abort."
        });
        return;
      }
    }
    if (row.multipart_upload_id) {
      try {
        await withRouteB2Timeout(
          (signal) => abortMultipartUpload(row.storage_key, row.multipart_upload_id!, signal),
          "abortMultipartUpload"
        );
      } catch (err) {
        const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
        const alreadyGone =
          e?.name === "NoSuchUpload" ||
          e?.Code === "NoSuchUpload" ||
          e?.$metadata?.httpStatusCode === 404;
        if (!alreadyGone) {
          console.warn(`[uploads] Abort multipart failed for ${id}; keeping multipart_upload_id for reaper retry:`, err instanceof Error ? err.message : err);
          res.status(503).json({
            error: "Could not cancel the Backblaze B2 multipart upload right now; it remains scheduled for automatic cleanup retry."
          });
          return;
        }
      }
    }
    await query(
      `UPDATE videos
       SET upload_status = 'failed', multipart_upload_id = NULL, updated_at = NOW()
       WHERE id = $1 AND upload_status = 'uploading'`,
      [id]
    );
    res.json({ ok: true });
  });
  if (!locked) {
    res.status(409).json({ error: "Upload completion or abort is already in progress for this video." });
  }
});

// Sniff video container magic bytes so extensionless files aren't blindly trusted from declared MIME (#6)
export function detectVideoContainerFromMagic(buf: Buffer): "mp4" | "webm" | "avi" | null {
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    return "mp4";
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return "webm";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "AVI "
  ) {
    return "avi";
  }
  return null;
}

// Re-probe endpoint so quarantined needs_probe videos can recover without re-uploading (#6)
uploadsRouter.post("/:id/reprobe", async (req, res) => {
  const id = String(req.params.id);
  const locked = await withUploadVideoLock(id, async () => {
    const rowRes = await query<{
      storage_key: string;
      mime_type: string;
      size_bytes: string | number;
      upload_status: string;
      original_filename: string;
      r2_deleted_at: Date | null;
    }>(
      `SELECT storage_key, mime_type, size_bytes, upload_status, original_filename, r2_deleted_at
       FROM videos WHERE id = $1`,
      [id]
    );
    if (rowRes.rowCount === 0) {
      res.status(404).json({ error: "Video not found." });
      return;
    }
    const row = rowRes.rows[0];
    if (row.r2_deleted_at || !["needs_probe", "uploaded"].includes(row.upload_status)) {
      res.status(409).json({ error: `Cannot re-probe video in status "${row.upload_status}".` });
      return;
    }
    if (!isR2Configured()) {
      res.status(503).json({ error: "Backblaze B2 is not configured." });
      return;
    }

    let meta: { sizeBytes: number; contentType: string | null };
    try {
      meta = await withRouteB2Timeout((signal) => headObject(row.storage_key, signal), "headObject(reprobe)");
    } catch (err) {
      if (isNotFoundB2Error(err)) {
        res.status(404).json({ error: "Video object not found in Backblaze B2." });
        return;
      }
      res.status(503).json({ error: "Temporary Backblaze B2 error while re-probing. Please retry." });
      return;
    }

    let sniffedMime = row.mime_type;
    let probeError: string | null = null;
    let needsProbe = false;
    try {
      const { getObjectRangeStream } = await import("../storage.js");
      const header = await withRouteB2Timeout(async (signal) => {
        const { stream } = await getObjectRangeStream(row.storage_key, 0, Math.min(31, Math.max(0, meta.sizeBytes - 1)), signal);
        const chunks: Buffer[] = [];
        for await (const ch of stream) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        return Buffer.concat(chunks);
      }, "reprobe magic-byte read");
      const detected = detectVideoContainerFromMagic(header);
      if (!path.extname(row.original_filename) && !detected) {
        probeError = "Extensionless file did not match a recognized video container header (MP4/MOV, WebM/MKV, or AVI).";
        needsProbe = true;
      } else if (detected === "webm") {
        sniffedMime = "video/webm";
      } else if (detected === "mp4" && sniffedMime !== "video/quicktime") {
        sniffedMime = "video/mp4";
      }
    } catch (err) {
      console.warn(`[reprobe] Magic-byte sniff failed for ${id}:`, err instanceof Error ? err.message : err);
    }

    let probeInfo = {
      durationSec: null as number | null,
      width: null as number | null,
      height: null as number | null,
      fps: null as number | null,
      videoCodec: null as string | null,
      audioCodec: null as string | null,
      sizeBytes: meta.sizeBytes,
      mimeType: sniffedMime
    };

    if (!probeError) {
      try {
        const signedUrl = await getPresignedGetUrl(row.storage_key, 900);
        probeInfo = await probeVideoUrl(signedUrl, meta.sizeBytes, sniffedMime);
        if (!probeInfo.videoCodec || !probeInfo.width || !probeInfo.height || probeInfo.durationSec == null) {
          probeError = "File does not appear to contain a valid video stream.";
          needsProbe = true;
        }
      } catch (err) {
        const { redactSecrets } = await import("../logger.js");
        probeError = redactSecrets(err instanceof Error ? err.message : "Failed to inspect video metadata.");
        needsProbe = true;
      }
    }

    const validation = validateVideoForPlatforms(probeInfo, probeError);
    const nextUploadStatus = needsProbe ? "needs_probe" : "uploaded";
    await query(
      `UPDATE videos
       SET upload_status = $11,
           mime_type = $12,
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
        meta.sizeBytes,
        probeInfo.durationSec,
        probeInfo.width,
        probeInfo.height,
        probeInfo.fps,
        probeInfo.videoCodec,
        probeInfo.audioCodec,
        probeError,
        JSON.stringify(validation),
        nextUploadStatus,
        sniffedMime
      ]
    );

    res.json({
      ok: true,
      videoId: id,
      uploadStatus: nextUploadStatus,
      probe: probeInfo,
      probeError,
      validation
    });
  });
  if (!locked) {
    res.status(409).json({ error: "Upload completion, abort, or re-probe is already in progress for this video." });
  }
});

const MAX_COVER_BYTES = 10 * 1024 * 1024;
const ALLOWED_COVER_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export function isValidCoverKeyForVideo(videoId: string, key: string): boolean {
  const escaped = videoId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^covers/${escaped}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png|webp)$`,
    "i"
  ).test(key);
}

export function detectImageMimeFromMagic(buf: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

const COVER_TOKEN_TTL_MS = 15 * 60 * 1000;
const STORAGE_ROUTE_TIMEOUT_MS = 15_000;

const EXT_TO_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
};

async function withRouteB2Timeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  label: string,
  timeoutMs = STORAGE_ROUTE_TIMEOUT_MS
): Promise<T> {
  const controller = new AbortController();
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
          () => reject(controller.signal.reason ?? new Error(`${label} timed out.`)),
          { once: true }
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const MAX_TRACKED_COVER_TOKENS = 2000;
const latestCoverJtiByVideo = new Map<string, string>();
const consumedCoverJtis = new Map<string, number>();

function trackLatestCoverJti(videoId: string, jti: string): void {
  if (latestCoverJtiByVideo.size >= MAX_TRACKED_COVER_TOKENS) {
    const oldest = latestCoverJtiByVideo.keys().next().value;
    if (oldest) latestCoverJtiByVideo.delete(oldest);
  }
  latestCoverJtiByVideo.set(videoId, jti);
}

function consumeCoverJti(videoId: string, jti: string, expiresAtMs: number): void {
  if (consumedCoverJtis.size >= MAX_TRACKED_COVER_TOKENS) {
    const now = Date.now();
    for (const [k, exp] of consumedCoverJtis) {
      if (exp < now) consumedCoverJtis.delete(k);
    }
    if (consumedCoverJtis.size >= MAX_TRACKED_COVER_TOKENS) {
      const oldest = consumedCoverJtis.keys().next().value;
      if (oldest) consumedCoverJtis.delete(oldest);
    }
  }
  consumedCoverJtis.set(jti, expiresAtMs);
  if (latestCoverJtiByVideo.get(videoId) === jti) {
    latestCoverJtiByVideo.delete(videoId);
  }
}

export function signCoverToken(
  videoId: string,
  coverKey: string,
  contentType: string,
  secret: string,
  expiresAtMs = Date.now() + COVER_TOKEN_TTL_MS,
  jti?: string
): string {
  const payloadObj: { v: string; k: string; t: string; e: number; j?: string } = {
    v: videoId,
    k: coverKey,
    t: contentType,
    e: expiresAtMs
  };
  if (jti) payloadObj.j = jti;
  const payload = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyCoverToken(
  token: string,
  videoId: string,
  coverKey: string,
  secret: string,
  nowMs = Date.now()
): { valid: boolean; contentType?: string; jti?: string; expiresAtMs?: number; reason?: string } {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "Malformed cover confirmation token." };
  }
  const expectedSig = crypto.createHmac("sha256", secret).update(parts[0]).digest("base64url");
  const a = Buffer.from(parts[1], "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: "Invalid cover confirmation token." };
  }
  try {
    const parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
      v?: string;
      k?: string;
      t?: string;
      e?: number;
      j?: string;
    };
    if (parsed.v !== videoId || parsed.k !== coverKey || typeof parsed.t !== "string") {
      return { valid: false, reason: "Cover token does not match this video or key." };
    }
    if (typeof parsed.e !== "number" || nowMs > parsed.e) {
      return { valid: false, reason: "Cover upload token expired. Please upload the cover again." };
    }
    return {
      valid: true,
      contentType: parsed.t,
      jti: typeof parsed.j === "string" ? parsed.j : undefined,
      expiresAtMs: parsed.e
    };
  } catch {
    return { valid: false, reason: "Unreadable cover confirmation token." };
  }
}

function isNotFoundB2Error(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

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

  const rowRes = await query<{ id: string; upload_status: string }>(
    `SELECT id, upload_status FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  if (["deleting", "deleted", "failed"].includes(rowRes.rows[0].upload_status)) {
    res.status(409).json({ error: "Cannot attach a cover to a video that is deleting, deleted, or failed." });
    return;
  }

  const { config } = await import("../config.js");
  const ext = parsed.data.contentType === "image/png" ? "png" : parsed.data.contentType === "image/webp" ? "webp" : "jpg";
  // Use a unique UUID key per upload + HMAC-signed expiring single-use latest-only token;
  // never overwrite DB or delete the previous cover until POST /:id/cover/confirm verifies bytes and token.
  const coverKey = `covers/${id}-${crypto.randomUUID()}.${ext}`;
  const jti = crypto.randomUUID();
  const coverToken = signCoverToken(id, coverKey, parsed.data.contentType, config.sessionSecret, undefined, jti);
  trackLatestCoverJti(id, jti);
  const uploadUrl = await getPresignedPutUrl(coverKey, parsed.data.contentType, 300);

  res.json({ coverKey, coverToken, uploadUrl });
});

const confirmCoverSchema = z.object({
  coverKey: z.string().min(1).max(300),
  coverToken: z.string().min(1).max(1000)
});

uploadsRouter.post("/:id/cover/confirm", async (req, res) => {
  const id = String(req.params.id);
  const parsed = confirmCoverSchema.safeParse(req.body ?? {});
  if (!parsed.success || !isValidCoverKeyForVideo(id, parsed.data.coverKey)) {
    res.status(400).json({ error: "Invalid coverKey or confirmation token for this video." });
    return;
  }

  const { config } = await import("../config.js");
  const newKey = parsed.data.coverKey;
  const tokCheck = verifyCoverToken(parsed.data.coverToken, id, newKey, config.sessionSecret);
  if (!tokCheck.valid) {
    res.status(400).json({ error: tokCheck.reason || "Invalid cover confirmation token." });
    return;
  }
  if (tokCheck.jti) {
    const consumedExp = consumedCoverJtis.get(tokCheck.jti);
    if (consumedExp && consumedExp > Date.now()) {
      res.status(409).json({ error: "This cover confirmation token has already been used." });
      return;
    }
    const latest = latestCoverJtiByVideo.get(id);
    if (latest && latest !== tokCheck.jti) {
      res.status(409).json({ error: "A newer cover upload has started for this video. Confirm the latest cover instead." });
      return;
    }
  }

  const rowRes = await query<{ cover_key: string | null; upload_status: string }>(
    `SELECT cover_key, upload_status FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  if (["deleting", "deleted", "failed"].includes(rowRes.rows[0].upload_status)) {
    res.status(409).json({ error: "Cannot confirm a cover on a video that is deleting, deleted, or failed." });
    return;
  }
  const currentKey = rowRes.rows[0].cover_key;

  let meta: { sizeBytes: number; contentType: string | null };
  try {
    meta = await withRouteB2Timeout((signal) => headObject(newKey, signal), "cover headObject");
  } catch (err) {
    if (isNotFoundB2Error(err)) {
      res.status(400).json({ error: "Uploaded cover image was not found in storage." });
      return;
    }
    res.status(503).json({ error: "Temporary storage error verifying cover image. Please retry." });
    return;
  }

  if (meta.sizeBytes <= 0 || meta.sizeBytes > MAX_COVER_BYTES) {
    if (meta.sizeBytes > MAX_COVER_BYTES && newKey !== currentKey) {
      await withRouteB2Timeout((signal) => deleteObject(newKey, signal), "deleteObject(oversizedCover)").catch(() => undefined);
    }
    res.status(400).json({ error: "Uploaded cover image is empty or exceeds 10 MB." });
    return;
  }

  const ct = (meta.contentType || "").toLowerCase().split(";")[0].trim();
  const keyExt = newKey.split(".").pop()?.toLowerCase() ?? "";
  const expectedMimeForExt = EXT_TO_MIME[keyExt];
  if (!ct || !ALLOWED_COVER_TYPES.has(ct) || ct !== tokCheck.contentType || ct !== expectedMimeForExt) {
    if (newKey !== currentKey) {
      await withRouteB2Timeout((signal) => deleteObject(newKey, signal), "deleteObject(badCoverType)").catch(() => undefined);
    }
    res.status(400).json({
      error: `Cover Content-Type "${ct || "empty"}" does not match issued key extension (.${keyExt}).`
    });
    return;
  }

  // Verify actual image magic bytes with abortable timeout
  try {
    const { getObjectRangeStream } = await import("../storage.js");
    const header = await withRouteB2Timeout(async (signal) => {
      const { stream } = await getObjectRangeStream(newKey, 0, Math.min(15, meta.sizeBytes - 1), signal);
      const onAbort = () => (stream as { destroy?: (err?: Error) => void }).destroy?.();
      signal.addEventListener("abort", onAbort, { once: true });
      const chunks: Buffer[] = [];
      try {
        for await (const ch of stream) {
          chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      return Buffer.concat(chunks);
    }, "cover magic-byte read");
    const detected = detectImageMimeFromMagic(header);
    if (!detected || detected !== ct) {
      if (newKey !== currentKey) {
        await withRouteB2Timeout((signal) => deleteObject(newKey, signal), "deleteObject(badCoverMagic)").catch(() => undefined);
      }
      res.status(400).json({
        error: detected
          ? `Cover image bytes (${detected}) do not match Content-Type (${ct}).`
          : "Uploaded cover file is not a valid JPEG, PNG, or WebP image."
      });
      return;
    }
  } catch (err) {
    if (isNotFoundB2Error(err)) {
      res.status(400).json({ error: "Uploaded cover image disappeared before verification." });
      return;
    }
    res.status(503).json({ error: "Temporary storage error reading cover bytes. Please retry." });
    return;
  }

  // Serialize concurrent cover confirms & reject status transitions inside FOR UPDATE transaction
  const { withTransaction } = await import("../db.js");
  const prevKey = await withTransaction(async (client) => {
    const locked = await client.query<{ cover_key: string | null; upload_status: string }>(
      `SELECT cover_key, upload_status FROM videos WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (locked.rowCount === 0) {
      throw Object.assign(new Error("Video not found."), { httpStatus: 404 });
    }
    if (["deleting", "deleted", "failed"].includes(locked.rows[0].upload_status)) {
      throw Object.assign(new Error("Video changed state while confirming cover."), { httpStatus: 409 });
    }
    const old = locked.rows[0].cover_key ?? null;
    await client.query(`UPDATE videos SET cover_key = $2, updated_at = NOW() WHERE id = $1`, [id, newKey]);
    return old;
  }).catch((err: { httpStatus?: number; message?: string }) => {
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message || "Conflict." });
      return Symbol("handled");
    }
    throw err;
  });
  if (typeof prevKey === "symbol") return;

  if (tokCheck.jti && tokCheck.expiresAtMs) {
    consumeCoverJti(id, tokCheck.jti, tokCheck.expiresAtMs);
  }

  if (prevKey && prevKey !== newKey && isR2Configured()) {
    await withRouteB2Timeout((signal) => deleteObject(prevKey, signal), "deleteObject(prevCover)").catch(() => undefined);
  }
  res.json({ ok: true, coverKey: newKey, sizeBytes: meta.sizeBytes });
});

uploadsRouter.delete("/:id/cover", async (req, res) => {
  const id = String(req.params.id);
  const { withTransaction } = await import("../db.js");
  const cleared = await withTransaction(async (client) => {
    const locked = await client.query<{ cover_key: string | null }>(
      `SELECT cover_key FROM videos WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (locked.rowCount === 0) return { found: false as const, coverKey: null };
    const key = locked.rows[0].cover_key;
    await client.query(`UPDATE videos SET cover_key = NULL, updated_at = NOW() WHERE id = $1`, [id]);
    return { found: true as const, coverKey: key };
  });
  if (!cleared.found) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  latestCoverJtiByVideo.delete(id);
  if (cleared.coverKey && isR2Configured()) {
    await withRouteB2Timeout((signal) => deleteObject(cleared.coverKey!, signal), "deleteObject(clearCover)").catch(() => undefined);
  }
  res.json({ ok: true });
});
