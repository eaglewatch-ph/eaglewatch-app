-- Showcase realtime pulses (Map Program spec §7 D2 fold #2): stream
-- guard_soundoffs INSERTs to subscribed browser clients. RLS still applies
-- per-subscriber — the "read own or higher" policy means only
-- admin/supervisor/sa sessions receive other users' soundoffs.
-- Idempotent: ADD TABLE errors if already present, so check first.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'guard_soundoffs'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.guard_soundoffs;
  END IF;
END $$;
