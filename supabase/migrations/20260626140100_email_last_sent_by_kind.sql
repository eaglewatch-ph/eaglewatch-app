-- email_sent_at on the two notification tables that lack it (notifications already has it),
-- plus an aggregate RPC for "last emailed per registry kind" used by the email-controls panel.

ALTER TABLE public.admin_notifications      ADD COLUMN IF NOT EXISTS email_sent_at timestamptz;
ALTER TABLE public.supervisor_notifications ADD COLUMN IF NOT EXISTS email_sent_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_notifications_kind_email_sent
  ON public.notifications (kind, email_sent_at) WHERE email_sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_admin_notifications_type_email_sent
  ON public.admin_notifications (type, email_sent_at) WHERE email_sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_supervisor_notifications_kind_email_sent
  ON public.supervisor_notifications (kind, email_sent_at) WHERE email_sent_at IS NOT NULL;

-- Latest email per (source, key). source/key match notification_registry:
--   personal → notifications.kind, admin → admin_notifications.type, supervisor → supervisor_notifications.kind.
CREATE OR REPLACE FUNCTION public.get_email_last_sent_by_kind()
RETURNS TABLE (source text, key text, last_sent_at timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT 'personal'::text,   kind, MAX(email_sent_at) FROM public.notifications
    WHERE email_sent_at IS NOT NULL GROUP BY kind
  UNION ALL
  SELECT 'admin'::text,       type, MAX(email_sent_at) FROM public.admin_notifications
    WHERE email_sent_at IS NOT NULL GROUP BY type
  UNION ALL
  SELECT 'supervisor'::text,  kind, MAX(email_sent_at) FROM public.supervisor_notifications
    WHERE email_sent_at IS NOT NULL GROUP BY kind
$$;

REVOKE ALL ON FUNCTION public.get_email_last_sent_by_kind() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_email_last_sent_by_kind() TO authenticated, service_role;
