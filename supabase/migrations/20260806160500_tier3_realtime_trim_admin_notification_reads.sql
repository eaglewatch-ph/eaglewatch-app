-- Tier 3 item 16: every Realtime WAL poll cycle pays per published table. Of
-- the 15 tables in supabase_realtime, admin_notification_reads is the only
-- one with no postgres_changes subscriber anywhere in the app (verified
-- 2026-08-06: code only INSERT/UPSERT/DELETEs it; the notification bell
-- subscribes to admin_notifications, not the reads table) -- and it is
-- written on every notification read, so it generates outsized WAL chatter
-- for zero listeners. profiles stays published: LiveCountBadge pendingUsers
-- subscribes to it (20260630121500).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'admin_notification_reads'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.admin_notification_reads;
  END IF;
END $$;
