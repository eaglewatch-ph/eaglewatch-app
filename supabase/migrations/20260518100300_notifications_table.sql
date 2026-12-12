-- supabase/migrations/20260518100300_notifications_table.sql
--
-- Generic per-user notifications stream. Seeded by Guard Requests; reusable
-- by future features. Phase 1 fan-out targets in-app + email only.

CREATE TABLE IF NOT EXISTS public.notifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind                text NOT NULL,                          -- 'vote_needed','request_approved','request_flagged',...
  related_request_id  uuid REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  payload             jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread
  ON public.notifications (recipient_id, created_at DESC) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_all
  ON public.notifications (recipient_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.user_notification_preferences (
  user_id     uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  prefs       jsonb NOT NULL DEFAULT '{}'::jsonb,             -- per-kind {bool}
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.notifications              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_notification_preferences ENABLE ROW LEVEL SECURITY;

-- Recipients read their own; service_role bypass handles inserts.
-- Perf pattern: TO authenticated + (SELECT auth.uid()) so the planner
-- hoists the call to an initplan (evaluated once per query, not per row).
CREATE POLICY "own_notifications_read" ON public.notifications
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = recipient_id);
CREATE POLICY "own_notifications_update" ON public.notifications
  FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = recipient_id);
CREATE POLICY "own_prefs_all" ON public.user_notification_preferences
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);
