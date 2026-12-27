-- Additive reliability migration for lock fencing and processing poll limits.
-- Fully backward-compatible with existing rows and queries.

ALTER TABLE platform_posts
  ADD COLUMN IF NOT EXISTS lock_token TEXT;

ALTER TABLE platform_posts
  ADD COLUMN IF NOT EXISTS poll_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE platform_posts
  ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_platform_posts_lock_token
  ON platform_posts (id, lock_token)
  WHERE lock_token IS NOT NULL;
