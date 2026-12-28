-- Additive backward-compatible migration for Part A reliability fixes:
-- 1. Store per-upload part_size_bytes so in-flight uploads survive part-size changes.
-- 2. Widen videos.upload_status CHECK constraint to include deleting, needs_probe, and delete_failed.

ALTER TABLE videos
  ADD COLUMN IF NOT EXISTS part_size_bytes BIGINT;

ALTER TABLE videos
  DROP CONSTRAINT IF EXISTS videos_upload_status_check;

ALTER TABLE videos
  ADD CONSTRAINT videos_upload_status_check CHECK (
    upload_status IN (
      'uploading',
      'uploaded',
      'deleting',
      'needs_probe',
      'delete_failed',
      'failed',
      'deleted'
    )
  );
