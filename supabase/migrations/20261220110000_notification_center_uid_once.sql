-- The notification bell's view reads the caller's id ONCE per statement instead of once per row.
-- v_notification_center called auth.uid() unwrapped in three places (the admin_notification_reads join, the personal WHERE, the supervisor WHERE).
-- An unwrapped auth.uid() is re-evaluated for every row and each call re-parses the JWT claims JSON. Measured on prod (read-only), with a real-size
-- token: the supervisor branch seq-scanned 31k rows in ~341 ms; with (SELECT auth.uid()) it is an InitPlan and uses
-- idx_supervisor_notifications_recipient_created (1.3 ms). notification_center_counts() and the recent-20 select both read this view, so every page paid it.
-- RESULTS ARE UNCHANGED: same 23 columns in the same order, same filters, same rows; only the three auth.uid() calls are wrapped as (SELECT auth.uid()).
-- notification_center_counts() and every other object are untouched. The swap runs in a DO block with an internal lock_timeout (CREATE OR REPLACE VIEW
-- takes ACCESS EXCLUSIVE on a view every page reads): it waits at most 3 s and otherwise applies nothing (re-apply in a quiet minute; idempotent).
-- No DROP anywhere. Restore = re-apply the view body of 20261029100200_notification_center_honours_optouts.sql.
-- Prod timing: any time (no app change needed; the app selects the same columns from the same view).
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
  LEFT JOIN public.admin_notification_reads rd ON rd.notification_id=n.id AND rd.user_id=(SELECT auth.uid())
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
  WHERE n.recipient_id = (SELECT auth.uid())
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
  WHERE n.recipient_user_id = (SELECT auth.uid());
  REVOKE ALL ON public.v_notification_center FROM anon;
  GRANT SELECT ON public.v_notification_center TO authenticated, service_role;
END $v$;
DO $post$
DECLARE v_view text; v_cols text[]; v_wrapped int;
BEGIN
  v_view := pg_get_viewdef('public.v_notification_center'::regclass, true);
  IF v_view NOT LIKE '%optional_notification_kinds%' OR v_view NOT LIKE '%user_notification_preferences%' OR v_view NOT LIKE '%r.mandatory%' THEN
    RAISE EXCEPTION '20261220110000: v_notification_center lost the optional-kind filter';
  END IF;
  -- every auth.uid() in the view must be the InitPlan form (SELECT auth.uid()): an unwrapped call is re-evaluated (and re-parses the JWT) per row
  IF v_view ~ '(?<!SELECT )auth\.uid\(\)' THEN
    RAISE EXCEPTION '20261220110000: v_notification_center still calls auth.uid() unwrapped (must be (SELECT auth.uid()))';
  END IF;
  v_wrapped := (length(v_view) - length(replace(v_view, 'SELECT auth.uid()', ''))) / length('SELECT auth.uid()');
  IF v_wrapped IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION '20261220110000: v_notification_center must read the caller id in exactly 4 places (reads join, prefs, personal, supervisor), found %', v_wrapped;
  END IF;
  IF NOT (SELECT coalesce(c.reloptions::text LIKE '%security_invoker=true%', false) FROM pg_class c WHERE c.oid = 'public.v_notification_center'::regclass) THEN
    RAISE EXCEPTION '20261220110000: v_notification_center lost security_invoker';
  END IF;
  IF has_table_privilege('anon', 'public.v_notification_center', 'SELECT')
     OR NOT has_table_privilege('authenticated', 'public.v_notification_center', 'SELECT')
     OR has_table_privilege('authenticated', 'public.v_notification_center', 'INSERT, UPDATE, DELETE') THEN
    RAISE EXCEPTION '20261220110000: v_notification_center grants are wrong';
  END IF;
  SELECT array_agg(a.attname::text ORDER BY a.attnum) INTO v_cols FROM pg_attribute a
   WHERE a.attrelid = 'public.v_notification_center'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF v_cols IS DISTINCT FROM ARRAY['source','id','key','severity','topic','action_required','title','body','payload','created_at','detachment_id',
       'related_request_id','related_movement_id','related_guard_id','status','acknowledged_at','acknowledged_by','read_by_me','pending','archived',
       'priority','resource_type','resource_id'] THEN
    RAISE EXCEPTION '20261220110000: the view must keep its 23 columns in the same order: %', v_cols;
  END IF;
END $post$;
