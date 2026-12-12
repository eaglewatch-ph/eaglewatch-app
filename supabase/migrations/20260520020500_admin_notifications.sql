-- 20260520_020500_admin_notifications.sql
-- Pool-broadcast notifications to the admin user pool (no recipient_id).
-- Distinct from `notifications` (per-user, used by Guard Requests).

CREATE TABLE public.admin_notifications (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type             text NOT NULL,
  priority         text NOT NULL CHECK (priority IN ('critical','high','medium','low')),
  detachment_id    uuid REFERENCES public.detachments(id) ON DELETE CASCADE,
  resource_type    text,                          -- e.g. 'dar_entries'
  resource_id      uuid,
  title            text NOT NULL,
  body             text NOT NULL,
  status           text NOT NULL DEFAULT 'unread'
                     CHECK (status IN ('unread','acknowledged')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  acknowledged_at  timestamptz,
  acknowledged_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE INDEX admin_notifications_unread_idx
  ON public.admin_notifications (created_at DESC)
  WHERE status = 'unread';
CREATE INDEX admin_notifications_detachment_idx
  ON public.admin_notifications (detachment_id, created_at DESC)
  WHERE detachment_id IS NOT NULL;
CREATE INDEX admin_notifications_resource_idx
  ON public.admin_notifications (resource_type, resource_id);

ALTER TABLE public.admin_notifications ENABLE ROW LEVEL SECURITY;

-- Admins read all. Supervisors read only their detachment's rows. SAs and guards: none.
-- (Supervisor scoping arrives in Group 10; for now admin-only is correct.)
CREATE POLICY admin_notifications_select_admin
  ON public.admin_notifications FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

-- Admins acknowledge (UPDATE status only).
CREATE POLICY admin_notifications_update_admin
  ON public.admin_notifications FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

-- Insert is service-role only (server actions via lib/supabase/admin.ts).
-- No INSERT policy = no role can insert directly; service-role bypasses RLS.

GRANT SELECT, UPDATE ON public.admin_notifications TO authenticated;
