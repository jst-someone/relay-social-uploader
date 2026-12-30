import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { runJobTick } from "../jobs/runner.js";
import { checkInstagramPublishingLimit } from "../providers/instagram.js";
import { deleteObject, getPresignedGetUrl, isR2Configured } from "../storage.js";
import { getValidToken } from "../tokens.js";
import type {
  FacebookMetadata,
  InstagramMetadata,
  Platform,
  PlatformPostDTO,
  PublishTargetResult,
  TikTokMetadata,
  ValidationMap,
  VideoDTO,
  YouTubeMetadata
} from "../../shared/types.js";
import {
  checkTokenExpiryForSchedule,
  composePlatformCaption,
  ensureYouTubeShortHashtag,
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
  default_caption: string | null;
  original_filename: string;
  storage_key: string;
  cover_key: string | null;
  mime_type: string;
  size_bytes: string | number;
  upload_status: VideoDTO["uploadStatus"];
  folder_id: string | null;
  tags: string[] | null;
  file_hash: string | null;
  keep: boolean | null;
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
  account_name?: string | null;
  account_username?: string | null;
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
    accountName: row.account_name ?? null,
    accountUsername: row.account_username ?? null,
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

function computeCleanupEligibleAt(
  video: VideoDbRow,
  posts: PlatformPostDTO[],
  autoCleanupEnabled: boolean,
  autoCleanupDays: number
): string | null {
  if (!autoCleanupEnabled || video.keep || video.r2_deleted_at || posts.length === 0) return null;
  const allDone = posts.every((p) => p.status === "published" || p.status === "draft_sent");
  if (!allDone) return null;
  const latestMs = Math.max(...posts.map((p) => Date.parse(p.publishedAt || p.updatedAt)));
  return new Date(latestMs + autoCleanupDays * 24 * 60 * 60 * 1000).toISOString();
}

async function getCleanupSettings(): Promise<{ enabled: boolean; days: number }> {
  const r = await query<{ value_json: { autoCleanupEnabled?: boolean; autoCleanupDays?: number } }>(
    `SELECT value_json FROM app_settings WHERE key = 'general'`
  );
  const s = r.rows[0]?.value_json;
  return {
    enabled: Boolean(s?.autoCleanupEnabled),
    days: Math.max(1, Number(s?.autoCleanupDays ?? config.r2CleanupDays))
  };
}

async function hydrateVideo(
  row: VideoDbRow,
  posts: PostDbRow[],
  cleanupCfg: { enabled: boolean; days: number },
  includeDownloadUrl = false
): Promise<VideoDTO> {
  const postDtos = posts.map(postToDto);
  const canSign = isR2Configured() && row.upload_status === "uploaded" && !row.r2_deleted_at;
  const coverUrl =
    canSign && row.cover_key ? await getPresignedGetUrl(row.cover_key, 3600).catch(() => null) : null;
  const downloadUrl =
    canSign && (includeDownloadUrl || !row.cover_key)
      ? await getPresignedGetUrl(row.storage_key, 3600, row.original_filename).catch(() => null)
      : null;

  return {
    id: row.id,
    title: row.title,
    defaultCaption: row.default_caption,
    originalFilename: row.original_filename,
    storageKey: row.storage_key,
    coverKey: row.cover_key,
    coverUrl,
    downloadUrl,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    uploadStatus: row.upload_status,
    folderId: row.folder_id,
    tags: row.tags ?? [],
    fileHash: row.file_hash,
    keep: Boolean(row.keep),
    durationSec: row.duration_sec != null ? Number(row.duration_sec) : null,
    width: row.width,
    height: row.height,
    fps: row.fps != null ? Number(row.fps) : null,
    videoCodec: row.video_codec,
    audioCodec: row.audio_codec,
    probeError: row.probe_error,
    validation: row.validation_json ?? {},
    r2DeletedAt: row.r2_deleted_at ? row.r2_deleted_at.toISOString() : null,
    cleanupEligibleAt: computeCleanupEligibleAt(row, postDtos, cleanupCfg.enabled, cleanupCfg.days),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    posts: postDtos
  };
}

videosRouter.get("/", async (req, res) => {
  const rawLimit = Number(req.query.limit ?? 100);
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 100;
  const folderId = typeof req.query.folderId === "string" && req.query.folderId ? req.query.folderId : null;
  const uploadedOnly = req.query.uploadedOnly === "1" || req.query.uploadedOnly === "true";
  const cleanupCfg = await getCleanupSettings();

  const statusFilter = uploadedOnly
    ? `upload_status IN ('uploaded', 'needs_probe', 'delete_failed')`
    : `(upload_status IN ('uploaded', 'needs_probe', 'delete_failed') OR (upload_status IN ('uploading', 'failed', 'deleting', 'deleted') AND EXISTS (SELECT 1 FROM platform_posts pp WHERE pp.video_id = videos.id)))`;

  const videosRes = folderId
    ? await query<VideoDbRow>(
        `SELECT * FROM videos WHERE folder_id = $1 AND ${statusFilter} ORDER BY created_at DESC LIMIT $2`,
        [folderId, limit + 1]
      )
    : await query<VideoDbRow>(
        `SELECT * FROM videos WHERE ${statusFilter} ORDER BY created_at DESC LIMIT $1`,
        [limit + 1]
      );

  if (videosRes.rows.length === 0) {
    res.json({ videos: [], hasMore: false });
    return;
  }

  const hasMore = videosRes.rows.length > limit;
  const pageRows = hasMore ? videosRes.rows.slice(0, limit) : videosRes.rows;

  const ids = pageRows.map((v) => v.id);
  const postsRes = await query<PostDbRow>(
    `SELECT pp.*, sa.name AS account_name, sa.username AS account_username
     FROM platform_posts pp
     LEFT JOIN social_accounts sa ON sa.id = pp.social_account_id
     WHERE pp.video_id = ANY($1::uuid[])
     ORDER BY pp.platform ASC, pp.created_at DESC`,
    [ids]
  );

  const grouped = new Map<string, PostDbRow[]>();
  for (const p of postsRes.rows) {
    const arr = grouped.get(p.video_id) ?? [];
    arr.push(p);
    grouped.set(p.video_id, arr);
  }

  const videos = await Promise.all(
    pageRows.map((v) => hydrateVideo(v, grouped.get(v.id) ?? [], cleanupCfg, false))
  );
  res.json({ videos, hasMore });
});

videosRouter.get("/:id", async (req, res) => {
  const id = String(req.params.id);
  const [videoRes, cleanupCfg] = await Promise.all([
    query<VideoDbRow>(`SELECT * FROM videos WHERE id = $1`, [id]),
    getCleanupSettings()
  ]);
  if (videoRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const postsRes = await query<PostDbRow>(
    `SELECT pp.*, sa.name AS account_name, sa.username AS account_username
     FROM platform_posts pp
     LEFT JOIN social_accounts sa ON sa.id = pp.social_account_id
     WHERE pp.video_id = $1
     ORDER BY pp.platform ASC, pp.created_at DESC`,
    [id]
  );
  const video = await hydrateVideo(videoRes.rows[0], postsRes.rows, cleanupCfg, true);
  res.json({ video });
});

const ytMetaSchema = z.object({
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
  publishAt: z.string().nullable(),
  uploadMode: z.enum(["short", "video"]).optional()
});

const igMetaSchema = z.object({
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
});

const fbMetaSchema = z.object({
  title: z.string(),
  description: z.string(),
  videoState: z.enum(["PUBLISHED", "DRAFT", "SCHEDULED"]),
  scheduledPublishTime: z.string().nullable(),
  place: z.string().nullable(),
  isAiGenerated: z.boolean(),
  paidPromotionNote: z.boolean()
});

const ttMetaSchema = z.object({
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
});

const publishSchema = z.object({
  title: z.string().max(255).optional(),
  defaultCaption: z.string().max(5000).optional(),
  folderId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string()).optional(),
  keep: z.boolean().optional(),
  scheduledFor: z.string().datetime().nullable().optional(),
  saveAsDraft: z.boolean().optional(),
  allowRepublish: z.boolean().optional(),
  confirmNeedsCheckRepublish: z.boolean().optional(),
  targets: z
    .array(
      z.object({
        platform: z.enum(["youtube", "instagram", "facebook", "tiktok"]),
        accountId: z.string().uuid(),
        scheduledFor: z.string().datetime().nullable().optional(),
        isCaptionOverride: z.boolean().optional(),
        metadata: z.record(z.unknown())
      })
    )
    .optional(),
  platforms: z
    .object({
      youtube: z.object({ enabled: z.boolean(), accountId: z.string().uuid(), metadata: ytMetaSchema }).optional(),
      instagram: z.object({ enabled: z.boolean(), accountId: z.string().uuid(), metadata: igMetaSchema }).optional(),
      facebook: z.object({ enabled: z.boolean(), accountId: z.string().uuid(), metadata: fbMetaSchema }).optional(),
      tiktok: z.object({ enabled: z.boolean(), accountId: z.string().uuid(), metadata: ttMetaSchema }).optional()
    })
    .optional()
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
  if (video.upload_status === "needs_probe") {
    res.status(400).json({
      error: "Video inspection could not verify codec/duration/resolution (quarantined as needs_probe). Re-upload or inspect before publishing."
    });
    return;
  }
  if (video.upload_status !== "uploaded") {
    res.status(400).json({ error: "Video upload is not complete yet." });
    return;
  }

  // Normalize targets[] or legacy platforms{}
  const rawTargets: Array<{
    platform: Platform;
    accountId: string;
    metadata: Record<string, unknown>;
    scheduledFor: string | null;
    isCaptionOverride: boolean;
  }> = [];

  if (parsed.data.targets && parsed.data.targets.length > 0) {
    for (const t of parsed.data.targets) {
      rawTargets.push({
        platform: t.platform,
        accountId: t.accountId,
        metadata: { ...t.metadata },
        scheduledFor: t.scheduledFor ?? parsed.data.scheduledFor ?? null,
        isCaptionOverride: Boolean(t.isCaptionOverride)
      });
    }
  } else if (parsed.data.platforms) {
    const p = parsed.data.platforms;
    if (p.youtube?.enabled) {
      rawTargets.push({
        platform: "youtube",
        accountId: p.youtube.accountId,
        metadata: { ...(p.youtube.metadata as unknown as Record<string, unknown>) },
        scheduledFor: parsed.data.scheduledFor ?? p.youtube.metadata.publishAt ?? null,
        isCaptionOverride: false
      });
    }
    if (p.instagram?.enabled) {
      rawTargets.push({
        platform: "instagram",
        accountId: p.instagram.accountId,
        metadata: { ...(p.instagram.metadata as unknown as Record<string, unknown>) },
        scheduledFor: parsed.data.scheduledFor ?? null,
        isCaptionOverride: false
      });
    }
    if (p.facebook?.enabled) {
      rawTargets.push({
        platform: "facebook",
        accountId: p.facebook.accountId,
        metadata: { ...(p.facebook.metadata as unknown as Record<string, unknown>) },
        scheduledFor: parsed.data.scheduledFor ?? p.facebook.metadata.scheduledPublishTime ?? null,
        isCaptionOverride: false
      });
    }
    if (p.tiktok?.enabled) {
      rawTargets.push({
        platform: "tiktok",
        accountId: p.tiktok.accountId,
        metadata: { ...(p.tiktok.metadata as unknown as Record<string, unknown>) },
        scheduledFor: parsed.data.scheduledFor ?? null,
        isCaptionOverride: false
      });
    }
  }

  if (rawTargets.length === 0) {
    res.status(400).json({ error: "Select at least one enabled account to publish." });
    return;
  }

  // Deduplicate identical accountId entries within the same request
  const seenAccountIds = new Set<string>();
  const dedupedTargets = rawTargets.filter((t) => {
    if (seenAccountIds.has(t.accountId)) return false;
    seenAccountIds.add(t.accountId);
    return true;
  });

  // Apply shared per-platform hashtag trimming so server matches Compose & automation
  const warnings: string[] = [];
  for (const t of dedupedTargets) {
    if (t.platform === "instagram" && typeof t.metadata.caption === "string") {
      const trimmed = composePlatformCaption(t.metadata.caption, [], "instagram", {
        isExplicitOverride: t.isCaptionOverride
      });
      t.metadata.caption = trimmed.caption;
      if (trimmed.droppedHashtags > 0) {
        warnings.push(`Instagram will use ${trimmed.usedHashtags} of ${trimmed.totalHashtags} hashtags.`);
      }
      if (Array.isArray(t.metadata.collaborators)) {
        t.metadata.collaborators = t.metadata.collaborators.map((c) =>
          typeof c === "string" ? c.trim().replace(/^@/, "") : c
        );
      }
      if (Array.isArray(t.metadata.userTags)) {
        t.metadata.userTags = t.metadata.userTags.map((u) =>
          typeof u === "string" ? u.trim().replace(/^@/, "") : u
        );
      }
    } else if (t.platform === "youtube") {
      const isYouTubeOnly = dedupedTargets.every((item) => item.platform === "youtube");
      const requestedMode = t.metadata.uploadMode === "video" ? "video" : "short";
      const isVerticalOrSquare =
        video.width != null && video.height != null ? video.height >= video.width : true;
      const under3Min = video.duration_sec == null || Number(video.duration_sec) <= 180;
      const qualifiesForShort = isVerticalOrSquare && under3Min;
      let effectiveMode: "short" | "video" = isYouTubeOnly ? requestedMode : "short";
      if (!qualifiesForShort && effectiveMode === "short") {
        effectiveMode = "video";
        warnings.push(
          !isVerticalOrSquare
            ? "YouTube will publish as a regular video (landscape aspect ratio does not qualify as a Short)."
            : "YouTube will publish as a regular video (over 3 minutes does not qualify as a Short)."
        );
      } else if (requestedMode === "video" && !isYouTubeOnly && qualifiesForShort) {
        warnings.push("YouTube was switched to Shorts because other platforms are also selected.");
      }
      t.metadata.uploadMode = effectiveMode;
      if (typeof t.metadata.description === "string") {
        let nextDesc = t.metadata.description;
        if (!t.isCaptionOverride) {
          const maxYtTags = effectiveMode === "short" && !/#shorts?\b/i.test(nextDesc) ? 14 : 15;
          const trimmed = composePlatformCaption(nextDesc, [], "youtube", {
            maxHashtagsOverride: maxYtTags
          });
          nextDesc = trimmed.caption;
          if (trimmed.droppedHashtags > 0) {
            warnings.push(`YouTube will use ${trimmed.usedHashtags} of ${trimmed.totalHashtags} hashtags.`);
          }
        }
        if (effectiveMode === "short") {
          nextDesc = ensureYouTubeShortHashtag(nextDesc);
        }
        t.metadata.description = nextDesc;
      }
    } else if (t.platform === "tiktok" && typeof t.metadata.caption === "string") {
      const origLen = t.metadata.caption.trim().length;
      const trimmed = composePlatformCaption(t.metadata.caption, [], "tiktok");
      t.metadata.caption = trimmed.caption;
      if (trimmed.droppedHashtags > 0) {
        warnings.push(
          `TikTok caption limit (2200 chars): kept ${trimmed.usedHashtags} of ${trimmed.totalHashtags} hashtags.`
        );
      } else if (trimmed.caption.length < origLen) {
        warnings.push("TikTok caption was trimmed to fit the 2200-character limit.");
      }
    }
  }

  const validationErrors: string[] = [];
  for (const t of dedupedTargets) {
    const compat = video.validation_json?.[t.platform];
    if (compat && !compat.compatible) validationErrors.push(...compat.blockers);

    if (t.platform === "youtube") {
      const check = validateYouTubeMetadata(t.metadata as unknown as YouTubeMetadata);
      if (!check.valid) validationErrors.push(...check.errors);
      warnings.push(...check.warnings);
    } else if (t.platform === "instagram") {
      const check = validateInstagramMetadata(t.metadata as unknown as InstagramMetadata);
      if (!check.valid) validationErrors.push(...check.errors);
      warnings.push(...check.warnings);
    } else if (t.platform === "facebook") {
      const check = validateFacebookMetadata(t.metadata as unknown as FacebookMetadata);
      if (!check.valid) validationErrors.push(...check.errors);
      warnings.push(...check.warnings);
    } else if (t.platform === "tiktok") {
      const check = validateTikTokMetadata(
        t.metadata as unknown as TikTokMetadata,
        config.tiktok.directPostEnabled
      );
      if (!check.valid) validationErrors.push(...check.errors);
      warnings.push(...check.warnings);
    }
  }

  if (validationErrors.length > 0) {
    res.status(400).json({ error: validationErrors[0], errors: Array.from(new Set(validationErrors)) });
    return;
  }

  const accountIds = dedupedTargets.map((e) => e.accountId);
  const accRes = await query<{
    id: string;
    name: string;
    username: string | null;
    platform: Platform;
    platform_account_id: string;
    status: string;
    expires_at: Date | null;
    refresh_expires_at: Date | null;
  }>(
    `SELECT id, name, username, platform, platform_account_id, status, expires_at, refresh_expires_at
     FROM social_accounts
     WHERE id = ANY($1::uuid[])`,
    [accountIds]
  );
  const accMap = new Map(accRes.rows.map((a) => [a.id, a]));
  const nowMs = Date.now();
  for (const e of dedupedTargets) {
    const acc = accMap.get(e.accountId);
    if (!acc || acc.platform !== e.platform) {
      res.status(400).json({ error: `Connected ${e.platform} account not found.` });
      return;
    }
    if (acc.status !== "connected") {
      res.status(400).json({ error: `Your ${e.platform} account (${acc.username || acc.name}) needs reconnection before publishing.` });
      return;
    }
    const metaExpiredNow =
      (e.platform === "facebook" || e.platform === "instagram") &&
      acc.expires_at !== null &&
      acc.expires_at.getTime() <= nowMs;
    if (metaExpiredNow) {
      res.status(400).json({ error: `Your ${e.platform} token for ${acc.username || acc.name} has expired. Reconnect it in Connections before publishing.` });
      return;
    }
    if (e.scheduledFor != null) {
      const schedMs = Date.parse(e.scheduledFor);
      if (Number.isNaN(schedMs) || schedMs < nowMs - 60_000) {
        res.status(400).json({ error: "Scheduled time must be in the future." });
        return;
      }
      if (schedMs > nowMs) {
        const expiryCheck = checkTokenExpiryForSchedule({
          platform: e.platform,
          accountName: acc.username || acc.name,
          expiresAt: acc.expires_at ? acc.expires_at.toISOString() : null,
          refreshExpiresAt: acc.refresh_expires_at ? acc.refresh_expires_at.toISOString() : null,
          scheduledFor: e.scheduledFor
        });
        if (!expiryCheck.ok && expiryCheck.blocker) {
          res.status(400).json({ error: expiryCheck.blocker });
          return;
        }
      }
    }
  }

  const allowRepublish = Boolean(parsed.data.allowRepublish);
  const confirmNeedsCheckRepublish = Boolean(parsed.data.confirmNeedsCheckRepublish);

  // Check existing posts before running external IG quota calls so already-published
  // targets don't get falsely blocked by quota when merely reporting "already_published".
  const existingRes = await query<PostDbRow>(
    `SELECT DISTINCT ON (social_account_id) *
     FROM platform_posts
     WHERE video_id = $1 AND social_account_id = ANY($2::uuid[])
     ORDER BY social_account_id,
       CASE WHEN status IN ('queued','uploading','processing','scheduled','paused') THEN 0 ELSE 1 END,
       created_at DESC`,
    [videoId, accountIds]
  );
  const existingByAccount = new Map(existingRes.rows.map((r) => [r.social_account_id, r]));

  // Preflight: query Instagram content_publishing_limit ONLY for targets we are about to queue now.
  // A quota 429 or token failure blocks only that IG account (not the other platforms in the batch).
  const blockedIgAccountIds = new Set<string>();
  const blockedErrors: string[] = [];
  const blockedResults: PublishTargetResult[] = [];
  for (const e of dedupedTargets) {
    if (parsed.data.saveAsDraft) break;
    if (e.platform !== "instagram") continue;
    const isFutureScheduled = e.scheduledFor != null && Date.parse(e.scheduledFor) > Date.now();
    if (isFutureScheduled) continue;
    const existing = existingByAccount.get(e.accountId);
    const existingIsActive =
      existing != null &&
      ["queued", "uploading", "processing", "scheduled", "paused"].includes(existing.status);
    if (existingIsActive) continue;
    if (existing && !allowRepublish) continue;
    const acc = accMap.get(e.accountId)!;
    const accLabel = acc.username || acc.name;
    try {
      const token = await getValidToken(acc.id);
      const quota = await checkInstagramPublishingLimit(acc.platform_account_id, token.accessToken);
      if (quota.warning) {
        warnings.push(`${accLabel}: ${quota.warning}`);
      } else if (quota.exhausted) {
        const windowHours = quota.quotaDurationSec
          ? Math.max(1, Math.round(quota.quotaDurationSec / 3600))
          : 24;
        const msg = `Instagram publishing limit reached for ${accLabel} (${quota.quotaUsage}/${quota.quotaTotal} used in the rolling ${windowHours}-hour window). Wait for a slot to roll off or schedule later.`;
        blockedIgAccountIds.add(e.accountId);
        blockedErrors.push(msg);
        warnings.push(msg);
        blockedResults.push({
          accountId: e.accountId,
          platform: e.platform,
          accountName: acc.name,
          accountUsername: acc.username,
          status: "blocked",
          postId: null,
          postStatus: null,
          publishedUrl: null,
          error: msg
        });
      }
    } catch (err) {
      const msg = `${accLabel}: Instagram account token or connection check failed (${err instanceof Error ? err.message : "error"}). Reconnect it before publishing.`;
      blockedIgAccountIds.add(e.accountId);
      blockedErrors.push(msg);
      warnings.push(msg);
      blockedResults.push({
        accountId: e.accountId,
        platform: e.platform,
        accountName: acc.name,
        accountUsername: acc.username,
        status: "blocked",
        postId: null,
        postStatus: null,
        publishedUrl: null,
        error: msg
      });
    }
  }

  const eligibleTargets = dedupedTargets.filter((t) => !blockedIgAccountIds.has(t.accountId));
  if (eligibleTargets.length === 0 && blockedErrors.length > 0) {
    const isQuota = blockedErrors.some((m) => m.includes("publishing limit reached"));
    res.status(isQuota ? 429 : 400).json({
      error: blockedErrors[0],
      errors: blockedErrors,
      results: blockedResults,
      code: isQuota ? "IG_PUBLISHING_LIMIT_REACHED" : "IG_ACCOUNT_BLOCKED"
    });
    return;
  }

  const txResult = await withTransaction(async (client) => {
    const lockedVideoRes = await client.query<{
      id: string;
      file_hash: string | null;
      title: string | null;
    }>(`SELECT id, file_hash, title FROM videos WHERE id = $1 FOR UPDATE`, [videoId]);
    const lockedVideo = lockedVideoRes.rows[0] ?? null;

    const createdRows: PostDbRow[] = [];
    const results: PublishTargetResult[] = [...blockedResults];

    for (const e of eligibleTargets) {
      const acc = accMap.get(e.accountId)!;
      const isFutureScheduled = e.scheduledFor != null && Date.parse(e.scheduledFor) > Date.now();
      const initialStatus = parsed.data.saveAsDraft
        ? "paused"
        : isFutureScheduled
        ? "scheduled"
        : "queued";

      // Serialize concurrent publish attempts for the same (video, account) or same file_hash+account
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `publish:${videoId}:${e.accountId}`
      ]);
      if (lockedVideo?.file_hash) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `publish_hash:${lockedVideo.file_hash}:${e.accountId}`
        ]);
      }

      // Lock latest existing row for this (video, account) inside transaction
      const priorRes = await client.query<PostDbRow>(
        `SELECT * FROM platform_posts
         WHERE video_id = $1 AND social_account_id = $2
         ORDER BY
           CASE WHEN status IN ('queued','uploading','processing','scheduled','paused') THEN 0 ELSE 1 END,
           created_at DESC
         LIMIT 1`,
        [videoId, e.accountId]
      );
      const prior = priorRes.rows[0] ?? null;
      const priorIsActive =
        prior != null &&
        ["queued", "uploading", "processing", "scheduled", "paused"].includes(prior.status);

      if (priorIsActive) {
        if (
          parsed.data.saveAsDraft &&
          prior.status === "paused" &&
          !prior.remote_id &&
          !prior.container_id
        ) {
          const upd = await client.query<PostDbRow>(
            `UPDATE platform_posts
             SET metadata_json = $2::jsonb,
                 scheduled_for = $3,
                 updated_at = NOW()
             WHERE id = $1 AND status = 'paused' AND remote_id IS NULL AND container_id IS NULL
             RETURNING *`,
            [prior.id, JSON.stringify(e.metadata), isFutureScheduled ? e.scheduledFor : null]
          );
          if (upd.rows[0]) {
            createdRows.push({
              ...upd.rows[0],
              account_name: acc.name,
              account_username: acc.username
            });
            results.push({
              accountId: e.accountId,
              platform: e.platform,
              accountName: acc.name,
              accountUsername: acc.username,
              status: "created",
              postId: upd.rows[0].id,
              postStatus: upd.rows[0].status,
              publishedUrl: upd.rows[0].published_url
            });
            continue;
          }
        }
        results.push({
          accountId: e.accountId,
          platform: e.platform,
          accountName: acc.name,
          accountUsername: acc.username,
          status: "active_exists",
          postId: prior.id,
          postStatus: prior.status,
          publishedUrl: prior.published_url,
          publishedAt: prior.published_at ? prior.published_at.toISOString() : null
        });
        continue;
      }

      if (prior && !allowRepublish) {
        const priorStatus: PublishTargetResult["status"] =
          prior.status === "failed"
            ? "previously_failed"
            : prior.status === "draft_sent"
            ? "draft_exists"
            : prior.status === "needs_check"
            ? "needs_check_exists"
            : "already_published";
        results.push({
          accountId: e.accountId,
          platform: e.platform,
          accountName: acc.name,
          accountUsername: acc.username,
          status: priorStatus,
          postId: prior.id,
          postStatus: prior.status,
          publishedUrl: prior.published_url,
          publishedAt: prior.published_at ? prior.published_at.toISOString() : prior.created_at.toISOString(),
          matchedBy: "same_video"
        });
        continue;
      }

      // Cross-video duplicate protection: block publishing the same file_hash or same title to the
      // same platform/account unless user explicitly passes allowRepublish=true.
      if (!allowRepublish && !parsed.data.saveAsDraft) {
        const targetTitle = ((parsed.data.title ?? lockedVideo?.title ?? "") || "").trim();
        const dupCrossRes = await client.query<{
          id: string;
          status: PostDbRow["status"];
          published_url: string | null;
          published_at: Date | null;
          created_at: Date;
          matched_by: "file_hash" | "title";
        }>(
          `SELECT pp.id, pp.status, pp.published_url, pp.published_at, pp.created_at,
                  CASE WHEN $2::text IS NOT NULL AND v.file_hash = $2::text THEN 'file_hash' ELSE 'title' END AS matched_by
           FROM platform_posts pp
           JOIN videos v ON v.id = pp.video_id
           WHERE pp.social_account_id = $1
             AND pp.video_id <> $4
             AND pp.status IN ('published', 'queued', 'uploading', 'processing', 'scheduled')
             AND (
               ($2::text IS NOT NULL AND v.file_hash = $2::text)
               OR ($3::text <> '' AND LOWER(COALESCE(v.title, '')) = LOWER($3::text))
             )
           ORDER BY pp.published_at DESC NULLS LAST, pp.created_at DESC
           LIMIT 1`,
          [e.accountId, lockedVideo?.file_hash ?? null, targetTitle, videoId]
        );
        const dupCross = dupCrossRes.rows[0];
        if (dupCross) {
          results.push({
            accountId: e.accountId,
            platform: e.platform,
            accountName: acc.name,
            accountUsername: acc.username,
            status: "duplicate_published",
            postId: dupCross.id,
            postStatus: dupCross.status,
            publishedUrl: dupCross.published_url,
            publishedAt: (dupCross.published_at ?? dupCross.created_at).toISOString(),
            matchedBy: dupCross.matched_by
          });
          continue;
        }
      }

      if (prior?.status === "needs_check" && !confirmNeedsCheckRepublish) {
        results.push({
          accountId: e.accountId,
          platform: e.platform,
          accountName: acc.name,
          accountUsername: acc.username,
          status: "needs_check_exists",
          postId: prior.id,
          postStatus: prior.status,
          publishedUrl: prior.published_url
        });
        continue;
      }

      // Partial unique index idx_platform_posts_active_unique guards against concurrent double-submit
      const ins = await client.query<PostDbRow>(
        `INSERT INTO platform_posts (
           video_id, social_account_id, platform, metadata_json, status, scheduled_for
         ) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (video_id, social_account_id)
           WHERE status IN ('queued', 'uploading', 'processing', 'scheduled', 'paused')
           DO NOTHING
         RETURNING *`,
        [
          videoId,
          e.accountId,
          e.platform,
          JSON.stringify(e.metadata),
          initialStatus,
          isFutureScheduled ? e.scheduledFor : null
        ]
      );
      if (ins.rows[0]) {
        createdRows.push({
          ...ins.rows[0],
          account_name: acc.name,
          account_username: acc.username
        });
        results.push({
          accountId: e.accountId,
          platform: e.platform,
          accountName: acc.name,
          accountUsername: acc.username,
          status: "created",
          postId: ins.rows[0].id,
          postStatus: ins.rows[0].status,
          publishedUrl: ins.rows[0].published_url
        });
      } else {
        // Concurrent request won the race to insert an active row
        results.push({
          accountId: e.accountId,
          platform: e.platform,
          accountName: acc.name,
          accountUsername: acc.username,
          status: "active_exists",
          postId: prior?.id ?? null,
          postStatus: prior?.status ?? null,
          publishedUrl: prior?.published_url ?? null
        });
      }
    }
    if (createdRows.length > 0) {
      const vSets: string[] = ["updated_at = NOW()"];
      const vParams: unknown[] = [videoId];
      if (parsed.data.title !== undefined) {
        vParams.push(parsed.data.title);
        vSets.push(`title = $${vParams.length}`);
      }
      if (parsed.data.defaultCaption !== undefined) {
        vParams.push(parsed.data.defaultCaption);
        vSets.push(`default_caption = $${vParams.length}`);
      }
      if (parsed.data.folderId !== undefined) {
        vParams.push(parsed.data.folderId);
        vSets.push(`folder_id = $${vParams.length}`);
      }
      if (parsed.data.tags !== undefined) {
        vParams.push(parsed.data.tags.map((t) => t.trim()).filter(Boolean));
        vSets.push(`tags = $${vParams.length}::text[]`);
      }
      if (parsed.data.keep !== undefined) {
        vParams.push(parsed.data.keep);
        vSets.push(`keep = $${vParams.length}`);
      }
      await client.query(`UPDATE videos SET ${vSets.join(", ")} WHERE id = $1`, vParams);
    }
    return { createdRows, results };
  }).catch((err: { httpStatus?: number; message?: string }) => {
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message || "Conflict." });
      return null;
    }
    throw err;
  });
  if (!txResult) return;

  if (txResult.createdRows.some((p) => p.status === "queued")) {
    setImmediate(() => {
      void runJobTick();
    });
  }

  res.status(201).json({
    ok: true,
    createdCount: txResult.createdRows.length,
    results: txResult.results,
    warnings: Array.from(new Set(warnings)),
    posts: txResult.createdRows.map(postToDto)
  });
});

async function deleteObjectWithTimeout(key: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("B2 delete timed out.")), 15_000);
  timer.unref?.();
  try {
    await Promise.race([
      deleteObject(key, controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isB2NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

videosRouter.delete("/:id", async (req, res) => {
  const id = String(req.params.id);
  const lockedRow = await withTransaction(async (client) => {
    const existing = await client.query<{
      storage_key: string;
      cover_key: string | null;
      r2_deleted_at: Date | null;
      keep: boolean;
      upload_status: string;
    }>(
      `SELECT storage_key, cover_key, r2_deleted_at, keep, upload_status FROM videos WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rowCount === 0) return { kind: "not_found" as const };
    const active = await client.query<{ status: string }>(
      `SELECT status
       FROM platform_posts
       WHERE video_id = $1
         AND (
           status IN ('queued', 'scheduled', 'uploading', 'processing', 'paused')
           OR (locked_at IS NOT NULL AND locked_at >= NOW() - interval '6 minutes')
         )`,
      [id]
    );
    if ((active.rowCount ?? 0) > 0) {
      return {
        kind: "busy" as const,
        states: Array.from(new Set(active.rows.map((r) => r.status))).join(", ")
      };
    }
    // Mark deleting under lock so new publish/auto-cleanup cannot race during B2 removal
    await client.query(
      `UPDATE videos SET upload_status = 'deleting', updated_at = NOW() WHERE id = $1`,
      [id]
    );
    return { kind: "ok" as const, row: existing.rows[0] };
  });

  if (lockedRow.kind === "not_found") {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  if (lockedRow.kind === "busy") {
    res.status(409).json({
      error: `Cannot delete while posts are active or paused (${lockedRow.states}). Cancel those posts first.`
    });
    return;
  }

  const row = lockedRow.row;
  if (isR2Configured() && !row.r2_deleted_at) {
    // Delete COVER FIRST so a cover-delete error never deletes the main video or sets r2_deleted_at (#5)
    if (row.cover_key) {
      try {
        await deleteObjectWithTimeout(row.cover_key);
      } catch (err) {
        if (!isB2NotFoundError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          await query(
            `UPDATE videos SET upload_status = 'delete_failed', probe_error = $2, updated_at = NOW() WHERE id = $1`,
            [id, `Cover delete failed: ${msg}`]
          ).catch(() => undefined);
          res.status(502).json({
            error: `Failed to delete cover image from Backblaze B2 (${msg}). Video was kept intact as delete_failed so you can retry delete or restore.`
          });
          return;
        }
      }
      await query(`UPDATE videos SET cover_key = NULL, updated_at = NOW() WHERE id = $1`, [id]).catch(() => undefined);
    }

    try {
      await deleteObjectWithTimeout(row.storage_key);
    } catch (err) {
      if (!isB2NotFoundError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        await query(
          `UPDATE videos SET upload_status = 'delete_failed', probe_error = $2, updated_at = NOW() WHERE id = $1`,
          [id, `Backblaze B2 delete failed: ${msg}`]
        ).catch(() => undefined);
        res.status(502).json({
          error: `Failed to delete video from Backblaze B2 (${msg}). Record kept as delete_failed so you can retry delete or restore.`
        });
        return;
      }
    }
  }
  await query(`DELETE FROM videos WHERE id = $1`, [id]);
  res.json({ ok: true, b2Deleted: isR2Configured() && !row.r2_deleted_at });
});

// Restore a delete_failed video back to 'uploaded' after confirming the object still exists in B2 (#5)
videosRouter.post("/:id/restore", async (req, res) => {
  const id = String(req.params.id);
  const rowRes = await query<{
    storage_key: string;
    upload_status: string;
    r2_deleted_at: Date | null;
    size_bytes: string | number;
    video_codec: string | null;
    width: number | null;
    height: number | null;
    duration_sec: string | number | null;
  }>(
    `SELECT storage_key, upload_status, r2_deleted_at, size_bytes, video_codec, width, height, duration_sec
     FROM videos WHERE id = $1`,
    [id]
  );
  if (rowRes.rowCount === 0) {
    res.status(404).json({ error: "Video not found." });
    return;
  }
  const row = rowRes.rows[0];
  if (row.r2_deleted_at || row.upload_status !== "delete_failed") {
    res.status(409).json({
      error: `Only videos in delete_failed state with intact B2 storage can be restored (current: ${row.upload_status}).`
    });
    return;
  }
  if (!isR2Configured()) {
    res.status(503).json({ error: "Backblaze B2 is not configured." });
    return;
  }
  const { headObject } = await import("../storage.js");
  let meta: { sizeBytes: number; contentType: string | null };
  try {
    meta = await headObject(row.storage_key, AbortSignal.timeout(15_000));
  } catch (err) {
    if (isB2NotFoundError(err)) {
      res.status(409).json({ error: "Video object no longer exists in Backblaze B2 and cannot be restored." });
      return;
    }
    res.status(503).json({ error: "Temporary Backblaze B2 error verifying video existence. Please retry." });
    return;
  }
  const expectedSize = Number(row.size_bytes);
  if (meta.sizeBytes <= 0 || (expectedSize > 0 && meta.sizeBytes !== expectedSize)) {
    res.status(409).json({
      error: `Video object size in Backblaze B2 (${meta.sizeBytes} bytes) does not match expected size (${expectedSize} bytes).`
    });
    return;
  }
  const hasCompleteProbe =
    Boolean(row.video_codec) && Boolean(row.width) && Boolean(row.height) && row.duration_sec != null;
  const targetStatus = hasCompleteProbe ? "uploaded" : "needs_probe";
  await query(
    `UPDATE videos
     SET upload_status = $2,
         probe_error = CASE WHEN $2 = 'needs_probe' THEN COALESCE(probe_error, 'Restored video requires re-probe before publishing.') ELSE NULL END,
         updated_at = NOW()
     WHERE id = $1 AND upload_status = 'delete_failed'`,
    [id, targetStatus]
  );
  res.json({ ok: true, uploadStatus: targetStatus });
});
