-- Move the guard-request materialize cron's SCHEDULING + NOTIFICATIONS to a
-- Vercel route (app/api/cron/guard-requests-materialize) so the three cron
-- kinds can route via the notification registry. State changes stay in SQL.
--
-- Why: request_materialized / request_auto_returned /
-- request_materialization_blocked were the last kinds inserted by raw SQL from
-- inside the headless pg_cron RPC — no session, no way to resolve a registry
-- audience, so they were stuck on legacy hardcoded recipients and their
-- Settings audience editors were inert. The route now fires them through
-- fanOutNotifications (registry routing + enabled gate + user opt-outs +
-- channel gate), and this migration:
--   1. strips the notification INSERT from materialize_one_request()
--      (every caller — the cron route and the admin "Materialize now"
--      action — now fires the notification itself),
--   2. replaces cron_materialize_due_requests() with an events-returning
--      shape (one row per materialized / auto_returned / blocked event,
--      no notification INSERTs) for the route to fan out from,
--   3. unschedules the pg_cron job (the Vercel cron replaces it, same
--      16:00 UTC = 00:00 PHT slot),
--   4. rewrites the three kinds' registry audiences to exact legacy parity
--      and flips route_via_registry (PR2 playbook — parity first, flip in
--      the same migration),
--   5. resets the cron-health first_seen_at / alert_state keys for the
--      pg_cron→heartbeat mode conversion (restarts the never-ran grace
--      window so the watchdog doesn't fire `missing` before the first
--      Vercel run).
--
-- Sequencing: applied AFTER the code deploys (same repair-after-deploy rule
-- as the request_cancelled flip). Order within the window matters: while old
-- code + old schema run, nothing changes; once this applies, the pg_cron job
-- is gone in the same transaction that rewires the functions, so there is no
-- double-execution overlap with the Vercel cron.
--
-- Legacy-parity audit for the flips (recipients before vs after, on the day
-- of the flip):
--   request_materialized          SQL insert → subject guard's user_id
--                                 registry [subject_guard] → same id (ctx)
--   request_auto_returned         SQL insert → subject guard's user_id
--                                 registry [subject_guard] → same id (ctx)
--   request_materialization_blocked  SQL insert → filing_supervisor_id
--                                 registry [filing_supervisor] → same id (ctx)
-- Accepted deltas (documented in the PR): request_materialized now honors the
-- user opt-out pref (it is in OPTIONAL_NOTIFICATIONS; the SQL insert ignored
-- prefs) and all three now honor the Settings `enabled` toggle (the SQL path
-- only gated the blocked kind).

-- ── 1) materialize_one_request: drop the notification INSERT ───────────────
-- Re-declared from the LIVE definition (pg_get_functiondef, 2026-08-17) with
-- ONLY the trailing `INSERT INTO public.notifications ...` removed. Auth
-- gates, idempotent early return, terminal-status EWT01 block, type mapping,
-- transfer branch, audit row — all byte-identical.
CREATE OR REPLACE FUNCTION public.materialize_one_request(
  p_request_id uuid,
  p_actor_role text DEFAULT 'cron'::text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  r RECORD;
  v_today           date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_movement_id     uuid;
  v_movement_type   text;
  v_employee_status text;
  v_submitted_by    uuid;
  v_audit_reason    text;
  v_guard_status    text;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_active_user() THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND roles @> ARRAY['admin']::text[]
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin role required to call materialize_one_request';
  END IF;

  SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
         start_date, end_date, reason, status, approved_by, filing_supervisor_id,
         materialized_movement_id
  INTO   r
  FROM   public.guard_requests
  WHERE  id = p_request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Request not found: %', p_request_id;
  END IF;

  IF r.materialized_movement_id IS NOT NULL THEN
    RETURN r.materialized_movement_id;
  END IF;

  IF r.status <> 'approved' THEN
    RAISE EXCEPTION 'Cannot materialize a % request', r.status;
  END IF;

  SELECT status INTO v_guard_status
  FROM   public.employees
  WHERE  id = r.subject_guard_id;

  IF public.is_permanent_out_status(v_guard_status) THEN
    RAISE EXCEPTION
      'Cannot materialize a % request: the guard''s record is % (permanently out). A returning guard must be re-enrolled as a new guard with a new guard code first.',
      r.request_type, v_guard_status
      USING ERRCODE = 'EWT01';
  END IF;

  v_movement_type := CASE r.request_type
    WHEN 'vacation_leave'       THEN 'on_vacation_leave'
    WHEN 'swap_day_off'         THEN 'swap_day_off'
    WHEN 'consecutive_day_off'  THEN 'consecutive_day_off'
    WHEN 'transfer'             THEN 'assignment_order'
  END;

  v_employee_status := CASE r.request_type
    WHEN 'transfer' THEN 'on_duty'
    ELSE v_movement_type
  END;

  v_submitted_by := COALESCE(r.approved_by, r.filing_supervisor_id);

  INSERT INTO public.guard_movement_reports
    (submitted_by, guard_id, detachment_id, movement_type, effective_date,
     expected_return, notes, review_status, applied_to_status)
  VALUES (
    v_submitted_by,
    r.subject_guard_id,
    CASE WHEN r.request_type = 'transfer' THEN r.admin_assigned_detachment_id ELSE r.detachment_id END,
    v_movement_type,
    r.start_date,
    r.end_date,
    r.reason,
    'acknowledged',
    TRUE
  )
  RETURNING id INTO v_movement_id;

  IF r.request_type = 'transfer' THEN
    UPDATE public.employees
    SET    status = 'on_duty', detachment_id = r.admin_assigned_detachment_id
    WHERE  id = r.subject_guard_id;
  ELSE
    UPDATE public.employees
    SET    status = v_employee_status
    WHERE  id = r.subject_guard_id;
  END IF;

  UPDATE public.guard_requests
  SET    materialized_movement_id = v_movement_id
  WHERE  id = r.id;

  v_audit_reason := CASE
    WHEN r.start_date = v_today
      THEN 'materialized on start_date'
    WHEN r.start_date <  v_today
      THEN format('materialized via catch-up (start_date was %s)', r.start_date)
    ELSE format('materialized on-demand (start_date is %s)', r.start_date)
  END;

  INSERT INTO public.guard_request_audit
    (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES
    (r.id, 'approved', 'approved', auth.uid(), p_actor_role, v_audit_reason);

  RETURN v_movement_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.materialize_one_request(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.materialize_one_request(uuid, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.materialize_one_request(uuid, text) IS
  'Materialize one approved guard request: movement row + employees.status flip + linkage + audit. '
  'Does NOT notify — every caller (guard-requests-materialize cron route, materializeNow action) '
  'fires request_materialized via fanOutNotifications so the kind routes through the registry.';

-- ── 2) cron_materialize_due_requests: events-returning, no notifications ────
-- Return type changes (counts → event rows), so DROP + CREATE. Column names
-- are out_-prefixed to dodge plpgsql variable/column ambiguity — the exact
-- trap 20260701160000 fixed in the previous rewrite.
DROP FUNCTION IF EXISTS public.cron_materialize_due_requests();

CREATE FUNCTION public.cron_materialize_due_requests()
RETURNS TABLE (
  out_event        text,   -- 'materialized' | 'auto_returned' | 'blocked'
  out_request_id   uuid,
  out_guard_status text    -- blocked rows only: the terminal employees.status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_today          date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday      date := v_today - 1;
  v_two_days_ago   date := v_today - 2;
  v_catchup_start  date := v_today - 3;
  r RECORD;
BEGIN
  -- Blocked materializations: audit breadcrumb once per request (the
  -- NOT EXISTS guard), and each NEWLY-breadcrumbed request comes back as a
  -- 'blocked' event exactly once — the caller notifies the filing supervisor.
  RETURN QUERY
  WITH blocked AS (
    INSERT INTO public.guard_request_audit
      (request_id, from_status, to_status, actor_id, actor_role, reason)
    SELECT gr.id, gr.status, gr.status, NULL, 'cron',
           format('materialization blocked: guard record is %s (permanently out)', e.status)
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date BETWEEN v_catchup_start AND v_today
    AND    gr.materialized_movement_id IS NULL
    AND    public.is_permanent_out_status(e.status)
    AND    NOT EXISTS (
      SELECT 1 FROM public.guard_request_audit a
      WHERE  a.request_id = gr.id
      AND    a.reason LIKE 'materialization blocked:%'
    )
    RETURNING guard_request_audit.request_id AS rid
  )
  SELECT 'blocked'::text, b.rid, e.status
  FROM   blocked b
  JOIN   public.guard_requests gr ON gr.id = b.rid
  JOIN   public.employees e ON e.id = gr.subject_guard_id;

  -- Materialize approved requests due in the catch-up window (oldest first).
  -- EWT01 (terminal guard) is swallowed — the normal case is already filtered
  -- out above; any other error aborts the run, as before.
  FOR r IN
    SELECT gr.id AS rid
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date BETWEEN v_catchup_start AND v_today
    AND    gr.materialized_movement_id IS NULL
    AND    NOT public.is_permanent_out_status(e.status)
    ORDER BY gr.start_date
  LOOP
    BEGIN
      PERFORM public.materialize_one_request(r.rid);
      out_event := 'materialized'; out_request_id := r.rid; out_guard_status := NULL;
      RETURN NEXT;
    EXCEPTION WHEN SQLSTATE 'EWT01' THEN
      NULL;
    END;
  END LOOP;

  -- Auto-return Swap-DO / Consec-DO whose return date has passed (widened
  -- catch-up windows; employees.status guard keeps this idempotent).
  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text
  ) ON COMMIT DROP;

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'swap_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 4) AND v_yesterday
  AND    e.status = 'swap_day_off';

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'consecutive_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 5) AND v_two_days_ago
  AND    e.status = 'consecutive_day_off';

  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT t.subject_guard_id FROM tmp_returned_guards t
  );

  RETURN QUERY
  SELECT 'auto_returned'::text, t.request_id, NULL::text
  FROM   tmp_returned_guards t;

  DROP TABLE IF EXISTS tmp_returned_guards;
END;
$function$;

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_materialize_due_requests() TO service_role;

COMMENT ON FUNCTION public.cron_materialize_due_requests() IS
  'Called by the guard-requests-materialize Vercel cron route (NOT pg_cron since 2026-08). '
  'Materializes approved guard_requests due in the 3-day catch-up window, auto-returns '
  'Swap/Consec day-offs, stamps blocked-materialization breadcrumbs — and returns one row per '
  'event for the route to fan notifications out from (no notification INSERTs here).';

-- ── 3) Unschedule the pg_cron job (the Vercel cron replaces it) ─────────────
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'guard-requests-materialize';

-- ── 4) Registry flips — audience to legacy parity, then route (see header) ──
UPDATE notification_registry
SET audience = '[{"t":"subject_guard"}]'::jsonb,
    route_via_registry = true,
    description = 'Fires on the guard request''s start date when the daily cron (or an admin''s Materialize now) applies it — the subject guard''s status has just changed.'
WHERE source = 'personal' AND key = 'request_materialized';

UPDATE notification_registry
SET audience = '[{"t":"subject_guard"}]'::jsonb,
    route_via_registry = true,
    description = 'Fires when the daily cron returns a Swap / Consecutive day-off guard to On Duty after their day(s) off.'
WHERE source = 'personal' AND key = 'request_auto_returned';

UPDATE notification_registry
SET audience = '[{"t":"filing_supervisor"}]'::jsonb,
    route_via_registry = true,
    description = 'Fires once when an approved request cannot start because the guard''s record went permanently out before the start date. The filing supervisor should cancel the request; a returning guard is re-enrolled with a new guard code.'
WHERE source = 'personal' AND key = 'request_materialization_blocked';

-- ── 5) Cron-health mode conversion (pg_cron → heartbeat) ────────────────────
-- Restart the never-ran grace window and clear any open alert episode so the
-- watchdog doesn't fire `missing` between this migration and the first
-- Vercel-cron run (the heartbeat key has never been written for this job).
DELETE FROM app_settings
WHERE key IN (
  'cron.health.guard-requests-materialize.first_seen_at',
  'cron.health.guard-requests-materialize.alert_state'
);
