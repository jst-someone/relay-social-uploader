-- Initial schema for personal multi-platform video uploader
-- Compatible with PostgreSQL 14+ (Supabase, Neon, standard PG)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Schema migrations tracker
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Connected OAuth accounts (tokens stored encrypted with AES-256-GCM)
CREATE TABLE IF NOT EXISTS social_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'instagram', 'facebook', 'tiktok')),
  platform_account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  username TEXT,
  avatar_url TEXT,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  expires_at TIMESTAMPTZ,
  refresh_expires_at TIMESTAMPTZ,
  scopes TEXT,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'needs_reconnect')),
  last_error TEXT,
  extra_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (platform, platform_account_id)
);

-- Uploaded videos stored privately in Cloudflare R2
CREATE TABLE IF NOT EXISTS videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT,
  original_filename TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  cover_key TEXT,
  mime_type TEXT NOT NULL DEFAULT 'video/mp4',
  size_bytes BIGINT NOT NULL,
  multipart_upload_id TEXT,
  upload_status TEXT NOT NULL DEFAULT 'uploading' CHECK (upload_status IN ('uploading', 'uploaded', 'failed', 'deleted')),
  duration_sec NUMERIC(10, 3),
  width INTEGER,
  height INTEGER,
  fps NUMERIC(6, 2),
  video_codec TEXT,
  audio_codec TEXT,
  probe_error TEXT,
  validation_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  r2_deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per (video, social_account) to guarantee no double posting
CREATE TABLE IF NOT EXISTS platform_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  social_account_id UUID NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'instagram', 'facebook', 'tiktok')),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued',
      'uploading',
      'processing',
      'published',
      'draft_sent',
      'scheduled',
      'failed',
      'needs_check'
    )
  ),
  upload_session_url TEXT,
  upload_offset BIGINT NOT NULL DEFAULT 0,
  container_id TEXT,
  remote_id TEXT,
  published_url TEXT,
  actual_privacy TEXT,
  actual_processing_status TEXT,
  ai_label_verified BOOLEAN,
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  scheduled_for TIMESTAMPTZ,
  locked_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (video_id, social_account_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_posts_queue
  ON platform_posts (status, next_attempt_at, scheduled_for, locked_at);

CREATE INDEX IF NOT EXISTS idx_platform_posts_video
  ON platform_posts (video_id);

CREATE INDEX IF NOT EXISTS idx_videos_created
  ON videos (created_at DESC);

-- Postgres-backed sessions so Render free restarts don't log out the owner
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

-- Short-lived OAuth state rows (10-minute expiry)
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'facebook', 'instagram', 'tiktok')),
  session_id_hash TEXT NOT NULL,
  code_verifier TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states (expires_at);

-- Temporary pending Facebook Page selections (encrypted user token held briefly for picker)
CREATE TABLE IF NOT EXISTS pending_fb_selections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id_hash TEXT NOT NULL,
  user_token_enc TEXT NOT NULL,
  user_expires_at TIMESTAMPTZ,
  pages_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
