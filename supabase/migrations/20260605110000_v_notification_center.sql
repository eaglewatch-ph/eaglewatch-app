-- 20260605110000_v_notification_center.sql
-- Unified read model for the notification center: UNION ALL of the three
-- notification tables, normalized to one shape, scoped to the caller.
-- security_invoker so each table's RLS applies as the querying user.
--
-- Carries status/acknowledged_at/acknowledged_by (real for admin, NULL else) so
-- the ack-history line keeps working, and a computed `pending`:
--   admin       -> status='unread'   (TEAM-shared ack: an acked broadcast must
--                                      leave EVERY admin's action tab/badge)
--   personal/supervisor -> read_at IS NULL (no team-ack concept)
--
-- personal/supervisor branches are EXPLICITLY scoped to the caller. notifications'
-- RLS is own-only, but supervisor_notifications also has a permissive admin_all
-- policy, so without the explicit WHERE an admin would see every supervisor's
-- rows. The explicit predicate also lets the planner push the per-user filter
-- down (notifications holds a row per user for every user).
CREATE OR REPLACE VIEW public.v_notification_center WITH (security_invoker = true) AS
SELECT 'admin'::text AS source, n.id, n.type AS key,
  COALESCE(r.severity, n.priority, 'low') AS severity,
  COALESCE(r.topic, 'System / Other') AS topic,
  COALESCE(r.action_required, false) AS action_required,
  n.title, n.body, n.payload, n.created_at, n.detachment_id,
  NULL::uuid AS related_request_id, NULL::uuid AS related_movement_id, NULL::uuid AS related_guard_id,
  n.status, n.acknowledged_at, n.acknowledged_by,
  (rd.read_at IS NOT NULL) AS read_by_me,
  (n.status = 'unread') AS pending,
  ((n.status='acknowledged' AND COALESCE(n.acknowledged_at,n.created_at) < now()-interval '90 days')
    OR (COALESCE(r.action_required,false)=false AND n.created_at < now()-interval '90 days')) AS archived
FROM public.admin_notifications n
LEFT JOIN public.notification_registry r ON r.source='admin' AND r.key=n.type
LEFT JOIN public.admin_notification_reads rd ON rd.notification_id=n.id AND rd.user_id=auth.uid()
UNION ALL
SELECT 'personal'::text, n.id, n.kind,
  COALESCE(r.severity, 'low'), COALESCE(r.topic, 'System / Other'), COALESCE(r.action_required, false),
  NULL::text, NULL::text, n.payload, n.created_at, NULL::uuid,
  n.related_request_id, n.related_movement_id, n.related_guard_id,
  NULL::text AS status, NULL::timestamptz AS acknowledged_at, NULL::uuid AS acknowledged_by,
  (n.read_at IS NOT NULL),
  (n.read_at IS NULL) AS pending,
  ((COALESCE(r.action_required,false)=false AND n.created_at < now()-interval '90 days')
    OR (COALESCE(r.action_required,false)=true AND n.read_at IS NOT NULL AND n.read_at < now()-interval '90 days'))
FROM public.notifications n
LEFT JOIN public.notification_registry r ON r.source='personal' AND r.key=n.kind
WHERE n.recipient_id = auth.uid()
UNION ALL
SELECT 'supervisor'::text, n.id, n.kind,
  COALESCE(r.severity, n.priority, 'low'), COALESCE(r.topic, 'System / Other'), COALESCE(r.action_required, false),
  n.title, n.body, n.payload, n.created_at, n.detachment_id,
  NULL::uuid, NULL::uuid, NULL::uuid,
  NULL::text, NULL::timestamptz, NULL::uuid,
  (n.read_at IS NOT NULL),
  (n.read_at IS NULL) AS pending,
  (n.dismissed_at IS NOT NULL OR (COALESCE(r.action_required,false)=false AND n.created_at < now()-interval '90 days'))
FROM public.supervisor_notifications n
LEFT JOIN public.notification_registry r ON r.source='supervisor' AND r.key=n.kind
WHERE n.recipient_user_id = auth.uid();

REVOKE ALL ON public.v_notification_center FROM anon;
GRANT SELECT ON public.v_notification_center TO authenticated, service_role;
