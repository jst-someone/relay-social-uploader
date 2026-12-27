-- Relay v2 expansion: folders, templates, schedule_slots, automation_rules,
-- analytics_snapshots, notifications, app_settings, app_logs, and video/account extensions.

-- Per-account AI-generated default ("my videos are AI-generated")
ALTER TABLE social_accounts
  ADD COLUMN IF NOT EXISTS default_ai_generated BOOLEAN NOT NULL DEFAULT FALSE;

-- Folders for organizing the media library (not OS folders)
CREATE TABLE IF NOT EXISTS folders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  color TEXT NOT NULL DEFAULT '#6B7280',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Extend videos with library metadata, duplicate file hash, and Keep protection
ALTER TABLE videos
  ADD COLUMN IF NOT EXISTS folder_id UUID REFERENCES folders(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS file_hash TEXT,
  ADD COLUMN IF NOT EXISTS keep BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS default_caption TEXT;

CREATE INDEX IF NOT EXISTS idx_videos_folder ON videos (folder_id);
CREATE INDEX IF NOT EXISTS idx_videos_file_hash ON videos (file_hash);

-- Allow 'paused' status on platform_posts for unified calendar pause/resume
ALTER TABLE platform_posts DROP CONSTRAINT IF EXISTS platform_posts_status_check;
ALTER TABLE platform_posts
  ADD CONSTRAINT platform_posts_status_check CHECK (
    status IN (
      'queued',
      'uploading',
      'processing',
      'published',
      'draft_sent',
      'scheduled',
      'paused',
      'failed',
      'needs_check'
    )
  );

-- Saved prompts and caption templates
CREATE TABLE IF NOT EXISTS templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'caption' CHECK (kind IN ('caption', 'ai_prompt')),
  platform TEXT CHECK (platform IS NULL OR platform IN ('youtube', 'instagram', 'facebook', 'tiktok')),
  body TEXT NOT NULL,
  hashtags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Recurring schedule time slots (daily / weekly) in UTC or user timezone
CREATE TABLE IF NOT EXISTS schedule_slots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label TEXT,
  day_of_week SMALLINT CHECK (day_of_week IS NULL OR (day_of_week >= 0 AND day_of_week <= 6)),
  time_of_day TEXT NOT NULL, -- HH:MM 24h in timezone
  timezone TEXT NOT NULL DEFAULT 'UTC',
  platforms TEXT[] NOT NULL DEFAULT ARRAY['youtube','instagram','facebook','tiktok']::TEXT[],
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Folder-based automation rules
CREATE TABLE IF NOT EXISTS automation_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  folder_id UUID NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  account_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  template_id UUID REFERENCES templates(id) ON DELETE SET NULL,
  use_ai BOOLEAN NOT NULL DEFAULT FALSE,
  allow_unreviewed_ai BOOLEAN NOT NULL DEFAULT FALSE,
  default_ai_generated BOOLEAN NOT NULL DEFAULT FALSE,
  slot_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Daily analytics snapshots (null = metric not available from platform; never invent values)
CREATE TABLE IF NOT EXISTS analytics_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  social_account_id UUID NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
  platform_post_id UUID REFERENCES platform_posts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'instagram', 'facebook', 'tiktok')),
  snapshot_date DATE NOT NULL DEFAULT CURRENT_DATE,
  views BIGINT,
  likes BIGINT,
  comments BIGINT,
  shares BIGINT,
  follower_count BIGINT,
  raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_unique_account_day
  ON analytics_snapshots (social_account_id, snapshot_date)
  WHERE platform_post_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_unique_post_day
  ON analytics_snapshots (social_account_id, platform_post_id, snapshot_date)
  WHERE platform_post_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_analytics_date ON analytics_snapshots (snapshot_date DESC);

-- In-app notifications
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('success', 'failure', 'tiktok_draft', 'reconnect', 'needs_check', 'automation', 'info')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  video_id UUID REFERENCES videos(id) ON DELETE SET NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications (read_at, created_at DESC);

-- Single-row app settings store
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO app_settings (key, value_json)
VALUES (
  'general',
  '{
    "timezone": "Asia/Kolkata",
    "r2BudgetGb": 10,
    "autoCleanupEnabled": false,
    "autoCleanupDays": 7,
    "automationGlobalPaused": false,
    "browserNotificationsEnabled": false
  }'::jsonb
)
ON CONFLICT (key) DO NOTHING;

-- Sanitized application logs for download (never stores tokens or secrets)
CREATE TABLE IF NOT EXISTS app_logs (
  id BIGSERIAL PRIMARY KEY,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  scope TEXT NOT NULL,
  message TEXT NOT NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_app_logs_created ON app_logs (created_at DESC);
