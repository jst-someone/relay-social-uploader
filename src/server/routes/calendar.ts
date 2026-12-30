import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { config } from "../config.js";
import { query } from "../db.js";
import { runJobTick, STALE_LOCK_MINUTES } from "../jobs/runner.js";
import { findNextFreeSlotUtc, type SlotDefinition } from "../scheduler.js";
import type { CalendarPostDTO, Platform, ScheduleSlotDTO } from "../../shared/types.js";

export const calendarRouter = Router();
calendarRouter.use(requireAuth);

// GET /api/calendar?from=ISO&to=ISO
calendarRouter.get("/", async (req, res) => {
  const from = typeof req.query.from === "string" ? req.query.from : null;
  const to = typeof req.query.to === "string" ? req.query.to : null;

  const params: unknown[] = [];
  const clauses: string[] = [];
  if (from) {
    params.push(from);
    clauses.push(`COALESCE(pp.scheduled_for, pp.published_at, pp.created_at) >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    clauses.push(`COALESCE(pp.scheduled_for, pp.published_at, pp.created_at) <= $${params.length}`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const orderDir = from || to ? "ASC" : "DESC";
  const result = await query<{
    id: string;
    video_id: string;
    social_account_id: string;
    account_name: string;
    account_username: string | null;
    platform: Platform;
    metadata_json: Record<string, unknown>;
    status: CalendarPostDTO["status"];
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
    video_title: string;
  }>(
    `SELECT pp.*, sa.name AS account_name, sa.username AS account_username, COALESCE(v.title, v.original_filename) AS video_title
     FROM platform_posts pp
     JOIN videos v ON v.id = pp.video_id
     JOIN social_accounts sa ON sa.id = pp.social_account_id
     ${where}
     ORDER BY COALESCE(pp.scheduled_for, pp.published_at, pp.created_at) ${orderDir}
     LIMIT 501`,
    params
  );

  const hasMore = result.rows.length > 500;
  const pageRows = hasMore ? result.rows.slice(0, 500) : result.rows;

  const posts: CalendarPostDTO[] = pageRows.map((r) => ({
    id: r.id,
    videoId: r.video_id,
    socialAccountId: r.social_account_id,
    accountName: r.account_name,
    accountUsername: r.account_username ?? null,
    platform: r.platform,
    metadata: r.metadata_json,
    status: r.status,
    uploadOffset: Number(r.upload_offset ?? 0),
    hasUploadSession: Boolean(r.upload_session_url),
    containerId: r.container_id,
    remoteId: r.remote_id,
    publishedUrl: r.published_url,
    actualPrivacy: r.actual_privacy,
    actualProcessingStatus: r.actual_processing_status,
    aiLabelVerified: r.ai_label_verified,
    errorCode: r.error_code,
    errorMessage: r.error_message,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at ? r.next_attempt_at.toISOString() : null,
    scheduledFor: r.scheduled_for ? r.scheduled_for.toISOString() : null,
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    videoTitle: r.video_title,
    coverUrl: null
  }));

  res.json({ posts, hasMore });
});

// GET /api/calendar/drafts  (all saved/paused drafts regardless of date window)
calendarRouter.get("/drafts", async (_req, res) => {
  const result = await query<{
    id: string;
    video_id: string;
    social_account_id: string;
    account_name: string;
    account_username: string | null;
    platform: Platform;
    metadata_json: Record<string, unknown>;
    status: CalendarPostDTO["status"];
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
    video_title: string;
  }>(
    `SELECT pp.*, sa.name AS account_name, sa.username AS account_username, COALESCE(v.title, v.original_filename) AS video_title
     FROM platform_posts pp
     JOIN videos v ON v.id = pp.video_id
     JOIN social_accounts sa ON sa.id = pp.social_account_id
     WHERE pp.status = 'paused'
     ORDER BY pp.updated_at DESC
     LIMIT 201`
  );

  const hasMore = result.rows.length > 200;
  const pageRows = hasMore ? result.rows.slice(0, 200) : result.rows;

  const drafts: CalendarPostDTO[] = pageRows.map((r) => ({
    id: r.id,
    videoId: r.video_id,
    socialAccountId: r.social_account_id,
    accountName: r.account_name,
    accountUsername: r.account_username ?? null,
    platform: r.platform,
    metadata: r.metadata_json,
    status: r.status,
    uploadOffset: Number(r.upload_offset ?? 0),
    hasUploadSession: Boolean(r.upload_session_url),
    containerId: r.container_id,
    remoteId: r.remote_id,
    publishedUrl: r.published_url,
    actualPrivacy: r.actual_privacy,
    actualProcessingStatus: r.actual_processing_status,
    aiLabelVerified: r.ai_label_verified,
    errorCode: r.error_code,
    errorMessage: r.error_message,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at ? r.next_attempt_at.toISOString() : null,
    scheduledFor: r.scheduled_for ? r.scheduled_for.toISOString() : null,
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    videoTitle: r.video_title,
    coverUrl: null
  }));

  res.json({ drafts, hasMore });
});

// DELETE /api/calendar/posts/:id  (delete a saved/paused/scheduled/queued post safely without deleting the video)
calendarRouter.delete("/posts/:id", async (req, res) => {
  const id = String(req.params.id);
  const del = await query(
    `DELETE FROM platform_posts
     WHERE id = $1
       AND status IN ('paused', 'scheduled', 'queued')
       AND remote_id IS NULL
       AND container_id IS NULL
       AND (locked_at IS NULL OR locked_at < NOW() - ($2::text || ' minutes')::interval)
     RETURNING id`,
    [id, String(STALE_LOCK_MINUTES)]
  );
  if (del.rowCount === 0) {
    const check = await query<{ status: string; remote_id: string | null; container_id: string | null }>(
      `SELECT status, remote_id, container_id FROM platform_posts WHERE id = $1`,
      [id]
    );
    if (check.rowCount === 0) {
      res.status(404).json({ error: "Scheduled post not found." });
      return;
    }
    if (check.rows[0].remote_id || check.rows[0].container_id) {
      res.status(409).json({
        error: "This post was already uploaded to the platform. Delete or cancel it on the platform first to avoid duplicate or orphaned posts."
      });
      return;
    }
    res.status(409).json({ error: "Only paused, scheduled, or queued posts that are not uploading can be deleted here." });
    return;
  }
  res.json({ ok: true });
});

// PATCH /api/calendar/posts/:id  (reschedule, edit metadata)
const patchPostSchema = z.object({
  scheduledFor: z.string().datetime().nullable().optional(),
  metadata: z.record(z.unknown()).optional()
});

calendarRouter.patch("/posts/:id", async (req, res) => {
  const parsed = patchPostSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid update payload." });
    return;
  }

  const id = String(req.params.id);
  const existingRes = await query<{
    id: string;
    platform: Platform;
    status: CalendarPostDTO["status"];
    remote_id: string | null;
    metadata_json: Record<string, unknown>;
    locked_at: Date | null;
    account_name: string;
    account_username: string | null;
    expires_at: Date | null;
    refresh_expires_at: Date | null;
    account_status: string;
    upload_status: string;
    r2_deleted_at: Date | null;
  }>(
    `SELECT pp.id, pp.platform, pp.status, pp.remote_id, pp.metadata_json, pp.locked_at,
            sa.name AS account_name, sa.username AS account_username, sa.expires_at, sa.refresh_expires_at,
            sa.status AS account_status, v.upload_status, v.r2_deleted_at
     FROM platform_posts pp
     JOIN social_accounts sa ON sa.id = pp.social_account_id
     JOIN videos v ON v.id = pp.video_id
     WHERE pp.id = $1`,
    [id]
  );
  if (existingRes.rowCount === 0) {
    res.status(404).json({ error: "Scheduled post not found." });
    return;
  }
  const existing = existingRes.rows[0];
  if (!["queued", "scheduled", "paused"].includes(existing.status)) {
    res.status(409).json({
      error: `Cannot edit or reschedule a post in status "${existing.status}".`
    });
    return;
  }
  if (
    existing.locked_at &&
    existing.locked_at.getTime() >= Date.now() - STALE_LOCK_MINUTES * 60_000
  ) {
    res.status(409).json({ error: "Post is currently uploading. Wait for it to finish before rescheduling." });
    return;
  }

  const isNativeScheduledRemote =
    Boolean(existing.remote_id) &&
    ((existing.platform === "youtube" &&
      typeof existing.metadata_json.publishAt === "string" &&
      existing.metadata_json.publishAt.length > 0) ||
      (existing.platform === "facebook" &&
        existing.metadata_json.videoState === "SCHEDULED" &&
        typeof existing.metadata_json.scheduledPublishTime === "string" &&
        existing.metadata_json.scheduledPublishTime.length > 0));

  const sets: string[] = ["updated_at = NOW()"];
  const params: unknown[] = [id];
  let nextMeta: Record<string, unknown> | null = parsed.data.metadata !== undefined
    ? { ...parsed.data.metadata }
    : null;

  if (nextMeta !== null && isNativeScheduledRemote) {
    // Never allow metadata-only PATCH to silently alter native schedule fields on already-uploaded YT/FB posts (#15)
    if (existing.platform === "youtube") {
      nextMeta.publishAt = existing.metadata_json.publishAt ?? null;
      nextMeta.privacyStatus = existing.metadata_json.privacyStatus;
    } else if (existing.platform === "facebook") {
      nextMeta.videoState = existing.metadata_json.videoState;
      nextMeta.scheduledPublishTime = existing.metadata_json.scheduledPublishTime ?? null;
    }
  }

  if (parsed.data.scheduledFor !== undefined) {
    if (parsed.data.scheduledFor !== null) {
      if (isNativeScheduledRemote) {
        const studio = existing.platform === "youtube" ? "YouTube Studio" : "Meta Business Suite";
        res.status(409).json({
          error: `This post is already uploaded and natively scheduled on ${existing.platform}. Change the time in ${studio}, or use Post now.`
        });
        return;
      }
      if (existing.r2_deleted_at || existing.upload_status !== "uploaded") {
        res.status(409).json({
          error: `Cannot schedule this post because the video is not ready (${existing.r2_deleted_at ? "deleted from storage" : existing.upload_status}).`
        });
        return;
      }
      if (existing.account_status !== "connected") {
        res.status(409).json({
          error: `Reconnect ${existing.platform} (${existing.account_username || existing.account_name}) before scheduling.`
        });
        return;
      }

      const targetMs = Date.parse(parsed.data.scheduledFor);
      if (Number.isNaN(targetMs) || targetMs <= Date.now() + 60_000) {
        res.status(400).json({ error: "Scheduled time must be at least 1 minute in the future." });
        return;
      }
      const { checkTokenExpiryForSchedule, formatAccountCompactLabel } = await import("../../shared/validation.js");
      const expiryCheck = checkTokenExpiryForSchedule({
        platform: existing.platform,
        accountName: formatAccountCompactLabel({
          platform: existing.platform,
          name: existing.account_name,
          username: existing.account_username
        }),
        expiresAt: existing.expires_at ? existing.expires_at.toISOString() : null,
        refreshExpiresAt: existing.refresh_expires_at ? existing.refresh_expires_at.toISOString() : null,
        scheduledFor: parsed.data.scheduledFor
      });
      if (!expiryCheck.ok && expiryCheck.blocker) {
        res.status(400).json({ error: expiryCheck.blocker });
        return;
      }
      // Keep native provider schedule fields in sync when the video has not been uploaded yet
      if (!existing.remote_id) {
        const baseMeta = nextMeta ?? { ...existing.metadata_json };
        if (existing.platform === "youtube" && typeof baseMeta.publishAt === "string" && baseMeta.publishAt) {
          baseMeta.publishAt = new Date(targetMs).toISOString();
          nextMeta = baseMeta;
        } else if (
          existing.platform === "facebook" &&
          baseMeta.videoState === "SCHEDULED" &&
          typeof baseMeta.scheduledPublishTime === "string" &&
          baseMeta.scheduledPublishTime
        ) {
          baseMeta.scheduledPublishTime = new Date(targetMs).toISOString();
          nextMeta = baseMeta;
        }
      }
    }
    params.push(parsed.data.scheduledFor);
    sets.push(`scheduled_for = $${params.length}`);
    // Clear stale retry backoff when rescheduling so the new time runs cleanly
    sets.push(`next_attempt_at = NULL`);
    sets.push(`poll_count = 0`);
    if (parsed.data.scheduledFor) {
      sets.push(`status = CASE WHEN status IN ('queued','scheduled','paused') THEN 'scheduled' ELSE status END`);
    }
  }
  if (nextMeta !== null) {
    const {
      validateYouTubeMetadata,
      validateInstagramMetadata,
      validateFacebookMetadata,
      validateTikTokMetadata
    } = await import("../../shared/validation.js");
    const validation =
      existing.platform === "youtube"
        ? validateYouTubeMetadata(nextMeta as never)
        : existing.platform === "instagram"
          ? validateInstagramMetadata(nextMeta as never)
          : existing.platform === "facebook"
            ? validateFacebookMetadata(nextMeta as never)
            : validateTikTokMetadata(nextMeta as never, config.tiktok.directPostEnabled);
    if (validation.errors.length > 0) {
      res.status(400).json({ error: validation.errors[0] });
      return;
    }
    params.push(JSON.stringify(nextMeta));
    sets.push(`metadata_json = $${params.length}::jsonb`);
  }

  // CAS guard: only mutate posts still in an editable state and not locked (#3)
  const updated = await query(
    `UPDATE platform_posts
     SET ${sets.join(", ")}
     WHERE id = $1
       AND status IN ('queued', 'scheduled', 'paused')
       AND (locked_at IS NULL OR locked_at < NOW() - ($${params.length + 1}::text || ' minutes')::interval)
     RETURNING id, status, scheduled_for`,
    [...params, String(STALE_LOCK_MINUTES)]
  );
  if (updated.rowCount === 0) {
    res.status(409).json({ error: "Post is currently uploading or changed state. Refresh and try again." });
    return;
  }
  res.json({ ok: true, post: updated.rows[0] });
});

async function checkPostPublishEligibility(id: string): Promise<{ ok: true; scheduledFor: Date | null } | { ok: false; status: number; error: string }> {
  const res = await query<{
    status: string;
    scheduled_for: Date | null;
    account_status: string;
    account_name: string;
    account_username: string | null;
    platform: Platform;
    expires_at: Date | null;
    upload_status: string;
    r2_deleted_at: Date | null;
  }>(
    `SELECT pp.status, pp.scheduled_for,
            sa.status AS account_status, sa.name AS account_name, sa.username AS account_username,
            pp.platform, sa.expires_at,
            v.upload_status, v.r2_deleted_at
     FROM platform_posts pp
     JOIN social_accounts sa ON sa.id = pp.social_account_id
     JOIN videos v ON v.id = pp.video_id
     WHERE pp.id = $1`,
    [id]
  );
  if (res.rowCount === 0) {
    return { ok: false, status: 404, error: "Post not found." };
  }
  const r = res.rows[0];
  if (r.r2_deleted_at || r.upload_status !== "uploaded") {
    return {
      ok: false,
      status: 409,
      error: `Video is not ready to publish (${r.r2_deleted_at ? "deleted from storage" : r.upload_status}).`
    };
  }
  if (r.account_status !== "connected") {
    return {
      ok: false,
      status: 409,
      error: `Reconnect ${r.platform} (${r.account_username || r.account_name}) before publishing.`
    };
  }
  if (
    (r.platform === "facebook" || r.platform === "instagram") &&
    r.expires_at &&
    r.expires_at.getTime() <= Date.now()
  ) {
    return {
      ok: false,
      status: 409,
      error: `Your ${r.platform} token for ${r.account_username || r.account_name} has expired. Reconnect it in Connections first.`
    };
  }
  return { ok: true, scheduledFor: r.scheduled_for };
}

// POST /api/calendar/posts/:id/publish-now
calendarRouter.post("/posts/:id/publish-now", async (req, res) => {
  const id = String(req.params.id);
  const elig = await checkPostPublishEligibility(id);
  if (!elig.ok) {
    res.status(elig.status).json({ error: elig.error });
    return;
  }
  // Only switch YouTube to public when it was actually scheduled with a non-null publishAt (#4).
  // Preserve explicit private/unlisted drafts! Convert FB SCHEDULED/DRAFT to PUBLISHED on post-now.
  const updated = await query(
    `UPDATE platform_posts
     SET status = 'queued',
         scheduled_for = NULL,
         next_attempt_at = NULL,
         poll_count = 0,
         locked_at = NULL,
         lock_token = NULL,
         metadata_json = CASE
           WHEN platform = 'youtube' AND COALESCE(metadata_json->>'publishAt', '') <> ''
             THEN jsonb_set(
                    jsonb_set(metadata_json, '{publishAt}', 'null'::jsonb),
                    '{privacyStatus}',
                    '"public"'::jsonb
                  )
           WHEN platform = 'facebook' AND metadata_json->>'videoState' IN ('SCHEDULED', 'DRAFT')
             THEN jsonb_set(
                    jsonb_set(metadata_json, '{videoState}', '"PUBLISHED"'::jsonb),
                    '{scheduledPublishTime}',
                    'null'::jsonb
                  )
           ELSE metadata_json
         END,
         updated_at = NOW()
     WHERE id = $1
       AND status IN ('scheduled', 'paused', 'queued')
       AND (locked_at IS NULL OR locked_at < NOW() - ($2::text || ' minutes')::interval)
     RETURNING id`,
    [id, String(STALE_LOCK_MINUTES)]
  );
  if (updated.rowCount === 0) {
    res.status(409).json({ error: "Post is currently uploading or cannot be published from its current state." });
    return;
  }
  setImmediate(() => {
    void runJobTick();
  });
  res.json({ ok: true });
});

// POST /api/calendar/posts/:id/pause
calendarRouter.post("/posts/:id/pause", async (req, res) => {
  const id = String(req.params.id);
  const updated = await query(
    `UPDATE platform_posts
     SET status = 'paused', locked_at = NULL, lock_token = NULL, updated_at = NOW()
     WHERE id = $1
       AND status IN ('scheduled', 'queued')
       AND (locked_at IS NULL OR locked_at < NOW() - ($2::text || ' minutes')::interval)
     RETURNING id`,
    [id, String(STALE_LOCK_MINUTES)]
  );
  if (updated.rowCount === 0) {
    res.status(409).json({ error: "Post is currently uploading or not in a pausable state." });
    return;
  }
  res.json({ ok: true });
});

// POST /api/calendar/posts/:id/resume
calendarRouter.post("/posts/:id/resume", async (req, res) => {
  const id = String(req.params.id);
  const elig = await checkPostPublishEligibility(id);
  if (!elig.ok) {
    res.status(elig.status).json({ error: elig.error });
    return;
  }
  // Never silently fire an immediate publish when resuming a draft with a past tentative time (#17)
  if (elig.scheduledFor && elig.scheduledFor.getTime() <= Date.now()) {
    res.status(409).json({
      error: "This draft's scheduled time is in the past. Pick a new future time with Schedule now, or click Post now."
    });
    return;
  }
  const updated = await query(
    `UPDATE platform_posts
     SET status = CASE WHEN scheduled_for IS NOT NULL THEN 'scheduled' ELSE 'queued' END,
         next_attempt_at = NULL,
         updated_at = NOW()
     WHERE id = $1
       AND status = 'paused'
       AND (locked_at IS NULL OR locked_at < NOW() - ($2::text || ' minutes')::interval)
     RETURNING id, status`,
    [id, String(STALE_LOCK_MINUTES)]
  );
  if (updated.rowCount === 0) {
    res.status(409).json({ error: "Post is currently uploading or not paused." });
    return;
  }
  setImmediate(() => {
    void runJobTick();
  });
  res.json({ ok: true, post: updated.rows[0] });
});

// Schedule slots CRUD
calendarRouter.get("/slots", async (_req, res) => {
  const result = await query<{
    id: string;
    label: string | null;
    day_of_week: number | null;
    time_of_day: string;
    timezone: string;
    platforms: Platform[];
    enabled: boolean;
    created_at: Date;
  }>(`SELECT * FROM schedule_slots ORDER BY day_of_week NULLS FIRST, time_of_day ASC`);

  const slots: ScheduleSlotDTO[] = result.rows.map((r) => ({
    id: r.id,
    label: r.label,
    dayOfWeek: r.day_of_week,
    timeOfDay: r.time_of_day,
    timezone: r.timezone,
    platforms: r.platforms,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString()
  }));
  res.json({ slots });
});

const createSlotSchema = z.object({
  label: z.string().max(80).nullable().optional(),
  dayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
  timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (00:00-23:59)"),
  timezone: z
    .string()
    .min(1)
    .max(64)
    .default("UTC")
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "Invalid IANA timezone"),
  platforms: z
    .array(z.enum(["youtube", "instagram", "facebook", "tiktok"]))
    .min(1)
    .default(["youtube", "instagram", "facebook", "tiktok"]),
  enabled: z.boolean().default(true)
});

calendarRouter.post("/slots", async (req, res) => {
  const parsed = createSlotSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid HH:MM time and timezone." });
    return;
  }
  const ins = await query<{
    id: string;
    label: string | null;
    day_of_week: number | null;
    time_of_day: string;
    timezone: string;
    platforms: Platform[];
    enabled: boolean;
    created_at: Date;
  }>(
    `INSERT INTO schedule_slots (label, day_of_week, time_of_day, timezone, platforms, enabled)
     VALUES ($1, $2, $3, $4, $5::text[], $6)
     RETURNING *`,
    [
      parsed.data.label ?? null,
      parsed.data.dayOfWeek ?? null,
      parsed.data.timeOfDay,
      parsed.data.timezone,
      parsed.data.platforms,
      parsed.data.enabled
    ]
  );
  const r = ins.rows[0];
  res.status(201).json({
    slot: {
      id: r.id,
      label: r.label,
      dayOfWeek: r.day_of_week,
      timeOfDay: r.time_of_day,
      timezone: r.timezone,
      platforms: r.platforms,
      enabled: r.enabled,
      createdAt: r.created_at.toISOString()
    }
  });
});

calendarRouter.delete("/slots/:id", async (req, res) => {
  await query(`DELETE FROM schedule_slots WHERE id = $1`, [String(req.params.id)]);
  res.json({ ok: true });
});

calendarRouter.get("/next-slot", async (_req, res) => {
  const slotsRes = await query<{
    id: string;
    day_of_week: number | null;
    time_of_day: string;
    timezone: string;
    enabled: boolean;
  }>(`SELECT id, day_of_week, time_of_day, timezone, enabled FROM schedule_slots WHERE enabled = TRUE`);
  const occRes = await query<{ scheduled_for: Date }>(
    `SELECT scheduled_for FROM platform_posts WHERE status IN ('scheduled','queued') AND scheduled_for IS NOT NULL`
  );
  const slots: SlotDefinition[] = slotsRes.rows.map((s) => ({
    id: s.id,
    dayOfWeek: s.day_of_week,
    timeOfDay: s.time_of_day,
    timezone: s.timezone,
    enabled: s.enabled
  }));
  const next = findNextFreeSlotUtc(
    slots,
    occRes.rows.map((r) => r.scheduled_for.toISOString())
  );
  res.json({ nextSlotUtc: next ? next.toISOString() : null });
});
