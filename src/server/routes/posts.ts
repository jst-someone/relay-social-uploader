import { Router } from "express";
import { requireAuth } from "../auth.js";
import { query } from "../db.js";
import { runJobTick } from "../jobs/runner.js";

export const postsRouter = Router();
postsRouter.use(requireAuth);

const DEAD_REMOTE_OBJECT_CODES = [
  "IG_CONTAINER_ERROR",
  "IG_CONTAINER_EXPIRED",
  "FB_VIDEO_PROCESSING_ERROR",
  "YOUTUBE_UPLOAD_FAILED",
  "YOUTUBE_UPLOAD_REJECTED",
  "YOUTUBE_UPLOAD_DELETED",
  "YOUTUBE_SESSION_EXPIRED"
];

postsRouter.post("/:id/retry", async (req, res) => {
  const id = String(req.params.id);
  const fresh = Boolean(req.body?.fresh);
  const resUpdate = await query(
    fresh
      ? `UPDATE platform_posts
         SET status = 'queued',
             upload_session_url = NULL,
             upload_offset = 0,
             container_id = NULL,
             remote_id = NULL,
             attempts = 0,
             poll_count = 0,
             processing_started_at = NULL,
             error_code = NULL,
             error_message = NULL,
             next_attempt_at = NULL,
             locked_at = NULL,
             lock_token = NULL,
             updated_at = NOW()
         WHERE id = $1 AND status IN ('failed', 'needs_check')
         RETURNING id, status`
      : `UPDATE platform_posts
         SET status = CASE
               WHEN status = 'failed' AND error_code = ANY($2::text[]) THEN 'queued'
               WHEN container_id IS NOT NULL OR remote_id IS NOT NULL THEN 'processing'
               WHEN upload_session_url IS NOT NULL THEN 'uploading'
               ELSE 'queued'
             END,
             upload_session_url = CASE WHEN status = 'failed' AND error_code = ANY($2::text[]) THEN NULL ELSE upload_session_url END,
             upload_offset = CASE WHEN status = 'failed' AND error_code = ANY($2::text[]) THEN 0 ELSE upload_offset END,
             container_id = CASE WHEN status = 'failed' AND error_code = ANY($2::text[]) THEN NULL ELSE container_id END,
             remote_id = CASE WHEN status = 'failed' AND error_code = ANY($2::text[]) THEN NULL ELSE remote_id END,
             attempts = 0,
             poll_count = 0,
             processing_started_at = NULL,
             error_code = NULL,
             error_message = NULL,
             next_attempt_at = NULL,
             locked_at = NULL,
             lock_token = NULL,
             updated_at = NOW()
         WHERE id = $1 AND status IN ('failed', 'needs_check')
         RETURNING id, status`,
    fresh ? [id] : [id, DEAD_REMOTE_OBJECT_CODES]
  );

  if (resUpdate.rowCount === 0) {
    res.status(404).json({ error: "Post not found or not in a retryable state." });
    return;
  }

  setImmediate(() => {
    void runJobTick();
  });

  res.json({ ok: true, post: resUpdate.rows[0] });
});

postsRouter.post("/:id/mark-resolved", async (req, res) => {
  const id = String(req.params.id);
  const status = req.body?.status === "failed" ? "failed" : "published";
  const publishedUrl = typeof req.body?.publishedUrl === "string" ? req.body.publishedUrl.trim() || null : null;

  const updated = await query(
    `UPDATE platform_posts
     SET status = $2,
         published_url = COALESCE($3, published_url),
         error_code = NULL,
         error_message = NULL,
         locked_at = NULL,
         lock_token = NULL,
         published_at = CASE WHEN $2 = 'published' THEN COALESCE(published_at, NOW()) ELSE published_at END,
         updated_at = NOW()
     WHERE id = $1 AND status = 'needs_check'
     RETURNING id, status`,
    [id, status, publishedUrl]
  );

  if (updated.rowCount === 0) {
    res.status(404).json({ error: "Post not found or not in needs_check state." });
    return;
  }
  res.json({ ok: true, post: updated.rows[0] });
});
