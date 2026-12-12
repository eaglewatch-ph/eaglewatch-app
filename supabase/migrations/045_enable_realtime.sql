-- Enable Supabase realtime on the tables consumed by RosterRealtime
-- and MovementRealtime. Adding a table to supabase_realtime publication
-- causes Postgres logical replication to stream its changes to subscribed
-- browser clients.
--
-- Safe to re-run: ALTER PUBLICATION ... ADD TABLE errors on a table
-- already in the publication, so we check first.

DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT unnest(ARRAY[
      'guard_movement_reports',
      'leave_3rd_day_status',
      'back_to_duty_requests'
    ])
  LOOP
    IF NOT EXISTS (
      SELECT 1
        FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
