-- 20260605091000_realtime_admin_notifications.sql
-- Publish the admin notification tables to Supabase Realtime so the bell badge
-- updates live (admin_notifications INSERT/UPDATE) and per-user read state syncs
-- across a user's tabs (admin_notification_reads INSERT/DELETE). Realtime
-- postgres_changes still evaluates RLS per subscriber, so delivery stays scoped
-- to active admins / each user's own read rows. The reads PK is
-- (notification_id, user_id), so DELETE events carry user_id for the RLS check
-- without REPLICA IDENTITY FULL.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'admin_notifications'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.admin_notifications;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'admin_notification_reads'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.admin_notification_reads;
  END IF;
END $$;
