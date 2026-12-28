-- Allow explicit republish ("Post again") after a post reaches a terminal state
-- while keeping a partial unique index that blocks duplicate in-flight/queued/scheduled posts.
ALTER TABLE platform_posts
  DROP CONSTRAINT IF EXISTS platform_posts_video_id_social_account_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_posts_active_unique
  ON platform_posts (video_id, social_account_id)
  WHERE status IN ('queued', 'uploading', 'processing', 'scheduled', 'paused');

CREATE INDEX IF NOT EXISTS idx_platform_posts_video_account
  ON platform_posts (video_id, social_account_id, created_at DESC);

-- Seed scheduler_status row so last /internal/tick timestamp survives restarts
INSERT INTO app_settings (key, value_json, updated_at)
VALUES ('scheduler_status', '{"lastCronTickAt": null}'::jsonb, NOW())
ON CONFLICT (key) DO NOTHING;
