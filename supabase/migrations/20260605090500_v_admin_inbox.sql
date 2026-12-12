-- 20260605090500_v_admin_inbox.sql
-- Read model for the admin notification inbox + bell.
-- Joins each broadcast admin_notifications row to its registry meta (label/topic/
-- severity/action_required) and the CALLER's per-user read state, and computes
-- read_by_me + archived. security_invoker=true so the underlying RLS does the
-- admin-gating and auth.uid() resolves to the querying admin (never a definer view).
CREATE OR REPLACE VIEW public.v_admin_inbox WITH (security_invoker = true) AS
SELECT
  n.id, n.type, n.title, n.body, n.payload, n.created_at, n.detachment_id,
  n.resource_type, n.resource_id, n.status, n.acknowledged_at, n.acknowledged_by,
  COALESCE(r.label, n.type)             AS label,
  COALESCE(r.topic, 'System / Other')   AS topic,
  COALESCE(r.severity, n.priority)      AS severity,
  COALESCE(r.action_required, false)    AS action_required,
  (rd.read_at IS NOT NULL)              AS read_by_me,
  (
    (n.status = 'acknowledged' AND COALESCE(n.acknowledged_at, n.created_at) < now() - interval '90 days')
    OR (COALESCE(r.action_required, false) = false AND n.created_at < now() - interval '90 days')
  )                                     AS archived
FROM public.admin_notifications n
LEFT JOIN public.notification_registry r ON r.source = 'admin' AND r.key = n.type
LEFT JOIN public.admin_notification_reads rd ON rd.notification_id = n.id AND rd.user_id = auth.uid();

REVOKE ALL ON public.v_admin_inbox FROM anon;
GRANT SELECT ON public.v_admin_inbox TO authenticated, service_role;
