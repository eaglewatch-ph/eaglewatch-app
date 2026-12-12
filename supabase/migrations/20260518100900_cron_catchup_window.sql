-- supabase/migrations/20260518100900_cron_catchup_window.sql
--
-- Widen the cron_materialize_due_requests loop window from
-- `start_date = v_today` to `start_date BETWEEN v_today - 3 AND v_today`
-- so a missed cron run (Supabase maintenance, pg_cron infra glitch)
-- doesn't silently skip a day's approved requests. The
-- materialized_movement_id IS NULL guard already prevents
-- double-materialization.
--
-- Symmetrically widen the Swap-DO / Consec-DO auto-return windows so
-- they also catch up: a guard whose Swap-DO start_date was 2 days ago
-- (instead of strictly yesterday) still flips back to on_duty.
--
-- Audit reason is now CASE'd so on-time vs catch-up runs are
-- distinguishable in guard_request_audit (e.g. when investigating
-- "why did this materialize 2 days late").
--
-- Function body is otherwise byte-identical to the original
-- 20260518100400_cron_materialize_requests.sql.

CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests()
RETURNS TABLE (
  materialized_count int,
  auto_returned_count int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_today          date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday      date := v_today - 1;
  v_two_days_ago   date := v_today - 2;
  v_catchup_start  date := v_today - 3;
  v_materialized   int := 0;
  v_returned       int := 0;
  v_returned_tmp   int;
  r RECORD;
  v_movement_id      uuid;
  v_employee_status  text;
  v_movement_type    text;
  v_submitted_by     uuid;
  v_audit_reason     text;
BEGIN
  -- 1) Materialize approved requests in the catch-up window (today and
  --    up to 3 days back). Oldest first so audit order is sane if
  --    multiple days were skipped.
  FOR r IN
    SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
           start_date, end_date, reason, approved_by, filing_supervisor_id
    FROM   public.guard_requests
    WHERE  status = 'approved'
    AND    start_date BETWEEN v_catchup_start AND v_today
    AND    materialized_movement_id IS NULL
    ORDER BY start_date
  LOOP
    v_movement_type := CASE r.request_type
      WHEN 'vacation_leave'       THEN 'on_vacation_leave'
      WHEN 'swap_day_off'         THEN 'swap_day_off'
      WHEN 'consecutive_day_off'  THEN 'consecutive_day_off'
      WHEN 'transfer'             THEN 'assignment_order'
    END;

    -- For transfer the employee returns to on_duty under a new detachment;
    -- the movement record itself carries the assignment_order type.
    v_employee_status := CASE r.request_type
      WHEN 'transfer' THEN 'on_duty'
      ELSE v_movement_type
    END;

    -- submitted_by satisfies NOT NULL FK to auth.users.
    -- approved_by is always set on status='approved' rows; filing_supervisor_id
    -- is the defensive fallback (also auth.users FK).
    v_submitted_by := COALESCE(r.approved_by, r.filing_supervisor_id);

    -- Insert guard_movement_reports row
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

    -- Update employees.status (and detachment_id for transfer)
    IF r.request_type = 'transfer' THEN
      UPDATE public.employees
      SET    status = 'on_duty', detachment_id = r.admin_assigned_detachment_id
      WHERE  id = r.subject_guard_id;
    ELSE
      UPDATE public.employees
      SET    status = v_employee_status
      WHERE  id = r.subject_guard_id;
    END IF;

    -- Link the movement back to the request BEFORE notification insert,
    -- so a notification failure doesn't cause re-materialization tomorrow.
    UPDATE public.guard_requests
    SET    materialized_movement_id = v_movement_id
    WHERE  id = r.id;

    -- Distinguish on-time materialization from a catch-up run so audit
    -- investigations can tell when cron actually fired vs caught up late.
    v_audit_reason := CASE
      WHEN r.start_date = v_today
        THEN 'materialized on start_date'
      ELSE format('materialized via catch-up (start_date was %s)', r.start_date)
    END;

    -- Cron audit row
    INSERT INTO public.guard_request_audit
      (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES
      (r.id, 'approved', 'approved', NULL, 'cron', v_audit_reason);

    -- Notification: subject guard "you're on X today"
    INSERT INTO public.notifications (recipient_id, kind, related_request_id, payload)
    SELECT e.user_id, 'request_materialized', r.id,
           jsonb_build_object('movement_type', v_movement_type)
    FROM   public.employees e
    WHERE  e.id = r.subject_guard_id
    AND    e.user_id IS NOT NULL;

    v_materialized := v_materialized + 1;
  END LOOP;

  -- 2) Auto-return Swap-DO. Widened window: any approved Swap-DO whose
  --    start_date is within the last 4 days. Status guard ensures we
  --    only flip rows still parked at 'swap_day_off' (idempotent).
  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT subject_guard_id FROM public.guard_requests
    WHERE  request_type = 'swap_day_off'
    AND    status = 'approved'
    AND    start_date BETWEEN (v_today - 4) AND v_yesterday
  )
  AND    status = 'swap_day_off';
  GET DIAGNOSTICS v_returned = ROW_COUNT;

  -- 3) Auto-return Consec-DO. Widened window: any approved Consec-DO
  --    whose start_date is between 5 days ago and 2 days ago. Status
  --    guard ensures idempotence.
  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT subject_guard_id FROM public.guard_requests
    WHERE  request_type = 'consecutive_day_off'
    AND    status = 'approved'
    AND    start_date BETWEEN (v_today - 5) AND v_two_days_ago
  )
  AND    status = 'consecutive_day_off';
  GET DIAGNOSTICS v_returned_tmp = ROW_COUNT;
  v_returned := v_returned + v_returned_tmp;

  RETURN QUERY SELECT v_materialized, v_returned;
END;
$$;

-- CREATE OR REPLACE preserves grants but be defensive.
REVOKE ALL ON FUNCTION public.cron_materialize_due_requests() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.cron_materialize_due_requests() TO service_role;

COMMENT ON FUNCTION public.cron_materialize_due_requests() IS
  'Daily 00:00 PHT cron RPC: materialize approved guard_requests with start_date in the last 3 days (catch-up window) and not yet materialized; auto-return Swap-DO + Consec-DO whose return date has passed. Idempotent via materialized_movement_id IS NULL + employees.status guards.';
