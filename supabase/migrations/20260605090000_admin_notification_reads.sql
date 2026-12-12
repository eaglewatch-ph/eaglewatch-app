-- 20260605090000_admin_notification_reads.sql
-- Per-user read state for the broadcast admin_notifications rows.
-- admin_notifications has NO per-row recipient column (one broadcast row visible
-- to all active admins via RLS), so per-user "read" lives in this join table.
CREATE TABLE IF NOT EXISTS public.admin_notification_reads (
  notification_id uuid NOT NULL REFERENCES public.admin_notifications(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  read_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);
CREATE INDEX IF NOT EXISTS admin_notification_reads_user_idx
  ON public.admin_notification_reads (user_id, notification_id);

ALTER TABLE public.admin_notification_reads ENABLE ROW LEVEL SECURITY;

-- A user reads/writes only their OWN read rows.
CREATE POLICY anr_select_own ON public.admin_notification_reads
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY anr_insert_own ON public.admin_notification_reads
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY anr_delete_own ON public.admin_notification_reads
  FOR DELETE TO authenticated USING (user_id = auth.uid());

GRANT SELECT, INSERT, DELETE ON public.admin_notification_reads TO authenticated;
GRANT ALL ON public.admin_notification_reads TO service_role;
