-- Block deferred materialization against a permanently-out (terminal) guard.
--
-- Closes the one gap PR #808 deliberately left open. #808 added the
-- terminal-status pre-check to `submitMovement`, `createAOLikeMovement` and the
-- daily-sheet importer, but `cron_materialize_due_requests` is a pure-SQL
-- pg_cron job that reaches `guard_movement_reports` without passing through any
-- of them. A Vacation Leave approved for a guard who is *then* dismissed before
-- `start_date` still materialized a leave movement against the terminal record
-- and flipped `employees.status` back to `on_vacation_leave` — exactly the
-- corruption shape that produced the adjacent-code incident.
--
-- The real write path is `materialize_one_request(uuid, text)`; the cron just
-- loops over due rows and calls it (and the admin "Materialize now" button calls
-- it directly). So the authoritative check goes THERE, and the cron additionally
-- filters terminal guards out of its loop so the normal case never raises.
--
-- Owner decision (2026-08-12, carried from #808): a returning guard is
-- re-enrolled as a NEW guard with a NEW guard code, so the old terminal record
-- must never go operational again. All four request types map to movement types
-- that are BLOCKED against a terminal record:
--   vacation_leave      -> on_vacation_leave    (blocked)
--   swap_day_off        -> swap_day_off         (blocked)
--   consecutive_day_off -> consecutive_day_off  (blocked)
--   transfer            -> assignment_order     (blocked)
-- so "no request type may materialize against a terminal record" is exact, not
-- an approximation. `lib/quick-file/available-types.ts` is the authority on that
-- mapping and its unit test asserts all four are blocked — if a future request
-- type maps to an ALLOWED movement type, that test fails and points back here.
--
-- A blocked request is NOT auto-cancelled. Cancelling is a status change, and
-- `guard_requests.status` may only move through `transitionStatus`
-- (CLAUDE.md #12) — SQL writing `cancelled` directly would skip the optimistic
-- lock and the app-side audit. Instead the request stays `approved` and
-- unmaterialized, and the cron leaves a one-time `guard_request_audit`
-- breadcrumb so the block is visible in the request's activity sidebar rather
-- than being a silent no-op. An admin cancels (or the guard's status is
-- corrected) through the normal UI.

-- ── Shared predicate ────────────────────────────────────────────────────────
-- Mirrors `EMPLOYEE_INACTIVE_STATUSES` / `isPermanentOutStatus` in
-- `lib/employee-statuses.ts`. Named (rather than inlined) so the list has one
-- greppable home on the SQL side too — keep the two in sync.
CREATE OR REPLACE FUNCTION public.is_permanent_out_status(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public', 'pg_catalog'
AS $function$
  SELECT p_status IS NOT NULL
     AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased');
$function$;

REVOKE ALL ON FUNCTION public.is_permanent_out_status(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_permanent_out_status(text) TO authenticated, service_role;

COMMENT ON FUNCTION public.is_permanent_out_status(text) IS
  'True for the five permanently-out employee statuses. SQL mirror of isPermanentOutStatus() in lib/employee-statuses.ts.';

-- ── The authoritative block ─────────────────────────────────────────────────
-- Re-declared from the LIVE definition with ONLY the terminal-status check
-- added (declared v_guard_status + the new IF, both marked below). Everything
-- else — the auth gates, the idempotent early return, the type mapping, the
-- transfer branch, the audit row, the notification — is unchanged.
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
  v_guard_status    text;   -- NEW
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

  -- NEW: terminal-status guard. Deliberately AFTER the idempotent early return
  -- above, so re-calling this for an ALREADY-materialized request still returns
  -- the existing movement id instead of erroring — a guard who is dismissed
  -- while genuinely on leave must not turn a past success into a failure.
  -- ERRCODE 'EWT01' is a project-local code so the cron loop can catch THIS
  -- condition specifically and let every other error abort the run as before.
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

  INSERT INTO public.notifications (recipient_id, kind, related_request_id, payload)
  SELECT e.user_id, 'request_materialized', r.id,
         jsonb_build_object('movement_type', v_movement_type)
  FROM   public.employees e
  WHERE  e.id = r.subject_guard_id
  AND    e.user_id IS NOT NULL;

  RETURN v_movement_id;
END;
$function$;

-- ── The cron loop ───────────────────────────────────────────────────────────
-- Re-declared from the LIVE definition with three changes, all in the
-- materialization block (the two auto-return passes and the notification insert
-- are byte-identical):
--   1. the loop query now joins `employees` and skips permanently-out guards,
--      so the common case never raises;
--   2. each `materialize_one_request` call is wrapped in an exception block that
--      swallows ONLY 'EWT01' — closing the race where a guard is dismissed
--      between the loop's snapshot and the call. Any other error still aborts
--      the whole run, exactly as before (a partial materialization is worse than
--      a loud failure);
--   3. a one-time `guard_request_audit` breadcrumb per blocked request, so the
--      skip shows up in the request's activity sidebar instead of being silent.
--      `NOT EXISTS` keeps the 4-day catch-up window from writing it 4 times.
CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests()
RETURNS TABLE(materialized_count integer, auto_returned_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_today          date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday      date := v_today - 1;
  v_two_days_ago   date := v_today - 2;
  v_catchup_start  date := v_today - 3;
  v_materialized   int := 0;
  v_returned       int := 0;
  v_returned_tmp   int;
  r RECORD;
BEGIN
  -- Breadcrumb for requests this run will NOT materialize because the subject
  -- guard's record is terminal. Written once per request, before the loop.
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
  );

  FOR r IN
    SELECT gr.id
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date BETWEEN v_catchup_start AND v_today
    AND    gr.materialized_movement_id IS NULL
    AND    NOT public.is_permanent_out_status(e.status)
    ORDER BY gr.start_date
  LOOP
    BEGIN
      PERFORM public.materialize_one_request(r.id);
      v_materialized := v_materialized + 1;
    EXCEPTION WHEN SQLSTATE 'EWT01' THEN
      -- The guard went terminal between this loop's snapshot and the call.
      -- Skip the row; the next run's breadcrumb pass records it.
      NULL;
    END;
  END LOOP;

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
    SELECT subject_guard_id FROM tmp_returned_guards WHERE request_type = 'swap_day_off'
  );
  GET DIAGNOSTICS v_returned = ROW_COUNT;

  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT subject_guard_id FROM tmp_returned_guards WHERE request_type = 'consecutive_day_off'
  );
  GET DIAGNOSTICS v_returned_tmp = ROW_COUNT;
  v_returned := v_returned + v_returned_tmp;

  INSERT INTO public.notifications (recipient_id, kind, related_request_id, payload)
  SELECT e.user_id, 'request_auto_returned', t.request_id,
         jsonb_build_object('request_type', t.request_type)
  FROM   tmp_returned_guards t
  JOIN   public.employees    e ON e.id = t.subject_guard_id
  WHERE  e.user_id IS NOT NULL;

  DROP TABLE IF EXISTS tmp_returned_guards;

  RETURN QUERY SELECT v_materialized, v_returned;
END;
$function$;
