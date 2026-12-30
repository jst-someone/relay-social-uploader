ALTER TABLE social_accounts
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;
