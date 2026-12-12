-- M3 (SA payroll follow-ups): the notification center honours the reader's personal switches for OPTIONAL admin notices.
-- admin_notifications is one broadcast row per event, so an admin's switch (user_notification_preferences.prefs -> kind = false) can only be
-- applied when the row is READ. The view drops, for the reader, admin rows of an optional kind they switched off; notification_center_counts()
-- (unchanged) reads the view, so the bell count and the lists agree. Mandatory kinds are never hidden: neither a kind outside the static optional list nor one the notification_registry marks mandatory (a row with mandatory = true wins over the reader's switch; no registry row = the list and the switch decide). personal / supervisor rows are written
-- one per recipient and are filtered by their writers (lib/notifications/kind-opt-out.ts); the view does not touch them.
-- Three trailing columns (priority, resource_type, resource_id; columns 21-23, the view has 20 today) let the Action Inbox read this same filtered source.
-- The view swap runs in a DO block with an internal lock_timeout: CREATE OR REPLACE VIEW takes ACCESS EXCLUSIVE on a view every page reads, so it
-- waits at most 3 s and otherwise applies nothing (re-apply in a quiet minute; idempotent). No DROP anywhere (the MCP apply path refuses a top-level one).
-- Prod timing: before merge (the old app selects explicit columns from the same view and calls the same RPC).
CREATE OR REPLACE FUNCTION public.optional_notification_kinds()
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY[
    'vote_cast_disagree', 'request_cancelled', 'request_materialized', 'movement_discipline_case_filed',
    'movement_acknowledged', 'movement_approved_back_to_duty', 'movement_back_to_duty', 'dar.coverage_granted',
    'arrival_soundoff_reminder', 'training.exam_failed_final', 'training.invite_sent', 'training.onboarding_completed',
    'training.refresher_due', 'training.refresher_due_personal', 'training.guard_stuck_personal',
    'training.onboarding_completed_personal', 'training.retro_warning', 'website.lead_assigned',
    'critical_incident.assigned', 'critical_incident.owner_digest', 'idof.accounting_notice',
    'sa_payroll.open_duty_nudge', 'sa_payroll.unsubmitted_nudge', 'sa_payroll.correction_decided', 'sa_payroll.period_digest'
  ]::text[]
$$;
COMMENT ON FUNCTION public.optional_notification_kinds() IS
  'The OPTIONAL (user-switchable) notification kinds. Must equal OPTIONAL_NOTIFICATIONS in lib/guard-requests/types.ts (parity test: lib/notifications/__tests__/optional-kinds-parity.test.ts). A change ships as a new migration.';
REVOKE EXECUTE ON FUNCTION public.optional_notification_kinds() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.optional_notification_kinds() TO authenticated, service_role;

DO $v$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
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
      OR (COALESCE(r.action_required,false)=false AND n.created_at < now()-interval '90 days')) AS archived,
    n.priority AS priority, n.resource_type AS resource_type, n.resource_id AS resource_id
  FROM public.admin_notifications n
  LEFT JOIN public.notification_registry r ON r.source='admin' AND r.key=n.type
  LEFT JOIN public.admin_notification_reads rd ON rd.notification_id=n.id AND rd.user_id=auth.uid()
  WHERE NOT (
    n.type = ANY (public.optional_notification_kinds())
    AND COALESCE(r.mandatory, false) = false
    AND COALESCE((SELECT up.prefs FROM public.user_notification_preferences up WHERE up.user_id = (SELECT auth.uid())) -> n.type = 'false'::jsonb, false)
  )
  UNION ALL
  SELECT 'personal'::text, n.id, n.kind,
    COALESCE(r.severity, 'low'), COALESCE(r.topic, 'System / Other'), COALESCE(r.action_required, false),
    NULL::text, NULL::text, n.payload, n.created_at, NULL::uuid,
    n.related_request_id, n.related_movement_id, n.related_guard_id,
    NULL::text AS status, NULL::timestamptz AS acknowledged_at, NULL::uuid AS acknowledged_by,
    (n.read_at IS NOT NULL),
    (n.read_at IS NULL) AS pending,
    ((COALESCE(r.action_required,false)=false AND n.created_at < now()-interval '90 days')
      OR (COALESCE(r.action_required,false)=true AND n.read_at IS NOT NULL AND n.read_at < now()-interval '90 days')),
    NULL::text, NULL::text, NULL::uuid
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
    (n.dismissed_at IS NOT NULL OR (COALESCE(r.action_required,false)=false AND n.created_at < now()-interval '90 days')),
    n.priority, NULL::text, NULL::uuid
  FROM public.supervisor_notifications n
  LEFT JOIN public.notification_registry r ON r.source='supervisor' AND r.key=n.kind
  WHERE n.recipient_user_id = auth.uid();
  REVOKE ALL ON public.v_notification_center FROM anon;
  GRANT SELECT ON public.v_notification_center TO authenticated, service_role;
END $v$;
DO $post$
DECLARE v_view text; v_kinds text[]; v_cols text[];
BEGIN
  v_view := pg_get_viewdef('public.v_notification_center'::regclass, true);
  IF v_view NOT LIKE '%optional_notification_kinds%' OR v_view NOT LIKE '%user_notification_preferences%' OR v_view NOT LIKE '%r.mandatory%' THEN
    RAISE EXCEPTION '20261029100200: v_notification_center does not filter switched-off optional kinds';
  END IF;
  IF NOT (SELECT coalesce(c.reloptions::text LIKE '%security_invoker=true%', false) FROM pg_class c WHERE c.oid = 'public.v_notification_center'::regclass) THEN
    RAISE EXCEPTION '20261029100200: v_notification_center lost security_invoker';
  END IF;
  IF has_table_privilege('anon', 'public.v_notification_center', 'SELECT')
     OR NOT has_table_privilege('authenticated', 'public.v_notification_center', 'SELECT')
     OR has_table_privilege('authenticated', 'public.v_notification_center', 'INSERT, UPDATE, DELETE') THEN
    RAISE EXCEPTION '20261029100200: v_notification_center grants are wrong';
  END IF;
  SELECT array_agg(a.attname::text ORDER BY a.attnum) INTO v_cols FROM pg_attribute a
   WHERE a.attrelid = 'public.v_notification_center'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF array_length(v_cols, 1) IS DISTINCT FROM 23
     OR v_cols[1:3] IS DISTINCT FROM ARRAY['source', 'id', 'key']
     OR v_cols[18:20] IS DISTINCT FROM ARRAY['read_by_me', 'pending', 'archived']
     OR v_cols[21:23] IS DISTINCT FROM ARRAY['priority', 'resource_type', 'resource_id'] THEN
    RAISE EXCEPTION '20261029100200: the view must have 23 columns, the original 20 first and priority / resource_type / resource_id last: %', v_cols;
  END IF;
  v_kinds := public.optional_notification_kinds();
  IF coalesce(array_length(v_kinds, 1), 0) < 25 THEN RAISE EXCEPTION '20261029100200: optional kind list too short'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.notification_center_counts()'::regprocedure AND NOT prosecdef
                    AND proconfig::text LIKE '%search_path=public, pg_temp%' AND prosrc LIKE '%v_notification_center%') THEN
    RAISE EXCEPTION '20261029100200: notification_center_counts() changed unexpectedly';
  END IF;
END $post$;
