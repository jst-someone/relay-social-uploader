import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { runJobTick } from "../jobs/runner.js";
import { deleteObject, getPresignedGetUrl, isR2Configured } from "../storage.js";
import type {
  Platform,
  PlatformPostDTO,
  ValidationMap,
  VideoDTO
} from "../../shared/types.js";
import {
  validateFacebookMetadata,
  validateInstagramMetadata,
  validateTikTokMetadata,
  validateYouTubeMetadata
} from "../../shared/validation.js";

export const videosRouter = Router();
videosRouter.use(requireAuth);

interface VideoDbRow {
  id: string;
  title: string | null;
  original_filename: string;
  storage_key: string;
  cover_key: string | null;
  mime_type: string;
  size_bytes: string | number;
  upload_status: VideoDTO["uploadStatus"];
  duration_sec: string | number | null;
  width: number | null;
  height: number | null;
  fps: string | number | null;
  video_codec: string | null;
  audio_codec: string | null;
  probe_error: string | null;
  validation_json: Partial<ValidationMap>;
  r2_deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface PostDbRow {
  id: string;
  video_id: string;
  social_account_id: string;
  platform: Platform;
  metadata_json: Record<string, unknown>;
  status: PlatformPostDTO["status"];
  upload_session_url: string | null;
  upload_offset: string | number;
  container_id: string | null;
  remote_id: string | null;
  published_url: string | null;
  actual_privacy: string | null;
  actual_processing_status: string | null;
  ai_label_verified: boolean | null;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  next_attempt_at: Date | null;
  scheduled_for: Date | null;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function postToDto(row: PostDbRow): PlatformPostDTO {
  return {
    id: row.id,
    videoId: row.video_id,
    socialAccountId: row.social_account_id,
    platform: row.platform,
    metadata: row.metadata_json,
    status: row.status,
    uploadOffset: Number(row.upload_offset ?? 0),
    hasUploadSession: Boolean(row.upload_session_url),
    containerId: row.container_id,
    remoteId: row.remote_id,
    publishedUrl: row.published_url,
    actualPrivacy: row.actual_privacy,
    actualProcessingStatus: row.actual_processing_status,
    aiLabelVerified: row.ai_label_verified,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at ? row.next_attempt_at.toISOString() : null,
    scheduledFor: row.scheduled_for ? row.scheduled_for.toISOString() : null,
    publishedAt: row.published_at ? row.published_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

function computeCleanupEligibleAt(video: VideoDbRow, posts: PlatformPostDTO[]): string | null {
  if (video.r2_deleted_at || posts.length === 0) return null;
  const allDone = posts.every((p) => p.status === "published" || p.status === "draft_sent");
  if (!allDone) return null;
  const latestMs = Math.max(
    ...posts.map((p) => Date.parse(p.publishedAt || p.updatedAt))
  );
  return new Date(latestMs + config.r2CleanupDays * 24 * 60 * 60 * 1000).toISOString();
}

async function hydrateVideo(row: VideoDbRow, posts: PostDbRow[], includeDownloadUrl = false): Promise<VideoDTO> {
  const postDtos = posts.map(postToDto);
  const canSign = isR2Configured() && row.upload_status === "uploaded" && !row.r2_deleted_at;
  const coverUrl = canSign && row.cover_key ? await getPresignedGetUrl(row.cover_key, 3600).catch(() => null) : null;
  const downloadUrl =
    canSign && includeDownloadUrl
      ? await getPresignedGetUrl(row.storage_key, 3600, row.original_filename).catch(() => null)
      : null;

  return {
    id: row.id,
    title: row.title,
    originalFilename: row.original_filename,
    storageKey: row.storage_key,
    coverKey: row.cover_key,
    coverUrl,
    downloadUrl,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    uploadStatus: row.upload_status,
    durationSec: row.duration_sec != null ? Number(row.duration_sec) : null,
    width: row.width,
    height: row.height,
    fps: row.fps != null ? Number(row.fps) : null,
    videoCodec: row.video_codec,
    audioCodec: row.audio_codec,
    probeError: row.probe_error,
    validation: row.validation_json ?? {},
    r2DeletedAt: row.r2_deleted_at ? row.r2_deleted_at.toISOString() : null,
    cleanupEligibleAt: computeCleanupEligibleAt(row, postDtos),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    posts: postDtos
  };
}

videosRouter.get("/", async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50)));
  const videosRes = await query<VideoDbRow>(
    `SELECT * FROM videos ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );

  if (videosRes.rows.length === 0) {
    res.json({ videos: [] });
    return;
  }

  const ids = videosRes.rows.map((v) => v.id);
  const postsRes = await query<PostDbRow>(
    `SELECT * FROM platform_posts WHERE video_id = ANY($1::uuid[]) ORDER BY platform ASC`,
    [ids]
  );

  const grouped = new Map<string, PostDbRow[]>();
  for (const p of postsRes.rows) {
    const arr = grouped.get(p.video_id) ?? [];
    arr.push(p);
    grouped.set(p.video_id, arr);
  }

  const videos = await Promise.all(
    videosRes.rows.map((v) => hydrateVideo(v, grouped.get(v.id) ?? [], false))
  );
  res.json({ videos });
});

videosRouter.get("/:id", async (req, res) => {
  const id = String(req.params.id);
  const videoRes = await query<VideoDbRow>(`SELECT * FROM videos WHERE id = $1`, [id]);
  if (videoRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const postsRes = await query<PostDbRow>(
    `SELECT * FROM platform_posts WHERE video_id = $1 ORDER BY platform ASC`,
    [id]
  );
  const video = await hydrateVideo(videoRes.rows[0], postsRes.rows, true);
  res.json({ video });
});

const publishSchema = z.object({
  title: z.string().max(255).optional(),
  platforms: z.object({
    youtube: z
      .object({
        enabled: z.boolean(),
        accountId: z.string().uuid(),
        metadata: z.object({
          title: z.string(),
          description: z.string(),
          tags: z.array(z.string()),
          categoryId: z.string(),
          defaultLanguage: z.string(),
          privacyStatus: z.enum(["public", "unlisted", "private"]),
          selfDeclaredMadeForKids: z.boolean(),
          containsSyntheticMedia: z.boolean(),
          hasPaidProductPlacement: z.boolean(),
          license: z.enum(["youtube", "creativeCommon"]),
          embeddable: z.boolean(),
          notifySubscribers: z.boolean(),
          publishAt: z.string().nullable()
        })
      })
      .optional(),
    instagram: z
      .object({
        enabled: z.boolean(),
        accountId: z.string().uuid(),
        metadata: z.object({
          caption: z.string(),
          shareToFeed: z.boolean(),
          thumbOffsetMs: z.number().nullable(),
          coverUrl: z.string().nullable(),
          collaborators: z.array(z.string()),
          userTags: z.array(z.string()),
          locationId: z.string().nullable(),
          audioName: z.string().nullable(),
          isAiGenerated: z.boolean(),
          paidPromotionNote: z.boolean()
        })
      })
      .optional(),
    facebook: z
      .object({
        enabled: z.boolean(),
        accountId: z.string().uuid(),
        metadata: z.object({
          title: z.string(),
          description: z.string(),
          videoState: z.enum(["PUBLISHED", "DRAFT", "SCHEDULED"]),
          scheduledPublishTime: z.string().nullable(),
          place: z.string().nullable(),
          isAiGenerated: z.boolean(),
          paidPromotionNote: z.boolean()
        })
      })
      .optional(),
    tiktok: z
      .object({
        enabled: z.boolean(),
        accountId: z.string().uuid(),
        metadata: z.object({
          mode: z.enum(["draft", "direct"]),
          caption: z.string(),
          privacyLevel: z.enum([
            "",
            "PUBLIC_TO_EVERYONE",
            "MUTUAL_FOLLOW_FRIENDS",
            "FOLLOWER_OF_CREATOR",
            "SELF_ONLY"
          ]),
          allowComment: z.boolean(),
          allowDuet: z.boolean(),
          allowStitch: z.boolean(),
          isAigc: z.boolean(),
          brandContentToggle: z.boolean(),
          brandOrganicToggle: z.boolean(),
          musicUsageConsent: z.boolean(),
          videoCoverTimestampMs: z.number().nullable()
        })
      })
      .optional()
  })
});

videosRouter.post("/:id/publish", async (req, res) => {
  const videoId = String(req.params.id);
  const parsed = publishSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid publish request.", details: parsed.error.flatten() });
    return;
  }

  const videoRes = await query<VideoDbRow>(`SELECT * FROM videos WHERE id = $1`, [videoId]);
  if (videoRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const video = videoRes.rows[0];
  if (video.upload_status !== "uploaded") {
    res.status(400).json({ error: "Video upload is not complete yet." });
    return;
  }

  const entries: Array<{
    platform: Platform;
    accountId: string;
    metadata: Record<string, unknown>;
    scheduledFor: string | null;
  }> = [];
  const validationErrors: string[] = [];

  const { platforms } = parsed.data;
  if (platforms.youtube?.enabled) {
    const compat = video.validation_json?.youtube;
    if (compat && !compat.compatible) validationErrors.push(...compat.blockers);
    const metaCheck = validateYouTubeMetadata(platforms.youtube.metadata);
    if (!metaCheck.valid) validationErrors.push(...metaCheck.errors);
    entries.push({
      platform: "youtube",
      accountId: platforms.youtube.accountId,
      metadata: platforms.youtube.metadata as unknown as Record<string, unknown>,
      scheduledFor: platforms.youtube.metadata.publishAt
    });
  }
  if (platforms.instagram?.enabled) {
    const compat = video.validation_json?.instagram;
    if (compat && !compat.compatible) validationErrors.push(...compat.blockers);
    const metaCheck = validateInstagramMetadata(platforms.instagram.metadata);
    if (!metaCheck.valid) validationErrors.push(...metaCheck.errors);
    entries.push({
      platform: "instagram",
      accountId: platforms.instagram.accountId,
      metadata: platforms.instagram.metadata as unknown as Record<string, unknown>,
      scheduledFor: null
    });
  }
  if (platforms.facebook?.enabled) {
    const compat = video.validation_json?.facebook;
    if (compat && !compat.compatible) validationErrors.push(...compat.blockers);
    const metaCheck = validateFacebookMetadata(platforms.facebook.metadata);
    if (!metaCheck.valid) validationErrors.push(...metaCheck.errors);
    entries.push({
      platform: "facebook",
      accountId: platforms.facebook.accountId,
      metadata: platforms.facebook.metadata as unknown as Record<string, unknown>,
      scheduledFor: platforms.facebook.metadata.scheduledPublishTime
    });
  }
  if (platforms.tiktok?.enabled) {
    const compat = video.validation_json?.tiktok;
    if (compat && !compat.compatible) validationErrors.push(...compat.blockers);
    const metaCheck = validateTikTokMetadata(
      platforms.tiktok.metadata,
      config.tiktok.directPostEnabled
    );
    if (!metaCheck.valid) validationErrors.push(...metaCheck.errors);
    entries.push({
      platform: "tiktok",
      accountId: platforms.tiktok.accountId,
      metadata: platforms.tiktok.metadata as unknown as Record<string, unknown>,
      scheduledFor: null
    });
  }

  if (entries.length === 0) {
    res.status(400).json({ error: "Select at least one enabled platform to publish." });
    return;
  }
  if (validationErrors.length > 0) {
    res.status(400).json({ error: validationErrors[0], errors: validationErrors });
    return;
  }

  // Verify every selected account exists and is currently connected
  const accountIds = entries.map((e) => e.accountId);
  const accRes = await query<{ id: string; platform: Platform; status: string }>(
    `SELECT id, platform, status FROM social_accounts WHERE id = ANY($1::uuid[])`,
    [accountIds]
  );
  const accMap = new Map(accRes.rows.map((a) => [a.id, a]));
  for (const e of entries) {
    const acc = accMap.get(e.accountId);
    if (!acc || acc.platform !== e.platform) {
      res.status(400).json({ error: `Connected ${e.platform} account not found.` });
      return;
    }
    if (acc.status !== "connected") {
      res.status(400).json({
        error: `Your ${e.platform} account needs reconnection before publishing.`
      });
      return;
    }
  }

  const createdPosts = await withTransaction(async (client) => {
    if (parsed.data.title) {
      await client.query(`UPDATE videos SET title = $2, updated_at = NOW() WHERE id = $1`, [
        videoId,
        parsed.data.title
      ]);
    }
    const rows: PostDbRow[] = [];
    for (const e of entries) {
      // UNIQUE (video_id, social_account_id) prevents double posting
      const ins = await client.query<PostDbRow>(
        `INSERT INTO platform_posts (
           video_id, social_account_id, platform, metadata_json, status, scheduled_for
         ) VALUES ($1, $2, $3, $4::jsonb, 'queued', $5)
         ON CONFLICT (video_id, social_account_id) DO NOTHING
         RETURNING *`,
        [videoId, e.accountId, e.platform, JSON.stringify(e.metadata), e.scheduledFor]
      );
      if (ins.rows[0]) rows.push(ins.rows[0]);
    }
    return rows;
  });

  // Trigger runner immediately in background without blocking HTTP response
  setImmediate(() => {
    void runJobTick();
  });

  res.status(201).json({
    ok: true,
    createdCount: createdPosts.length,
    posts: createdPosts.map(postToDto)
  });
});

videosRouter.delete("/:id", async (req, res) => {
  const id = String(req.params.id);
  const existing = await query<{ storage_key: string; cover_key: string | null; r2_deleted_at: Date | null }>(
    `SELECT storage_key, cover_key, r2_deleted_at FROM videos WHERE id = $1`,
    [id]
  );
  if (existing.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const row = existing.rows[0];
  if (isR2Configured() && !row.r2_deleted_at) {
    await deleteObject(row.storage_key).catch(() => undefined);
    if (row.cover_key) await deleteObject(row.cover_key).catch(() => undefined);
  }
  await query(`DELETE FROM videos WHERE id = $1`, [id]);
  res.json({ ok: true });
});
