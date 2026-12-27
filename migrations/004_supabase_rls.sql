-- Safe conditional hardening for Supabase Data API exposure.
-- On Neon or direct Postgres (where anon/authenticated roles do not exist),
-- the owner role bypasses RLS unless FORCE ROW LEVEL SECURITY is set, so
-- app queries continue working identically.
-- IMPORTANT: If connecting with a non-owner database role, grant BYPASSRLS
-- or add explicit policies for that role; otherwise RLS will block its queries.

DO $$
DECLARE
  t TEXT;
BEGIN
  FOR t IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename IN (
        'schema_migrations',
        'social_accounts',
        'videos',
        'platform_posts',
        'sessions',
        'oauth_states',
        'pending_fb_selections',
        'folders',
        'templates',
        'schedule_slots',
        'automation_rules',
        'analytics_snapshots',
        'notifications',
        'app_settings',
        'app_logs'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', t);
    END IF;
  END LOOP;
END $$;
