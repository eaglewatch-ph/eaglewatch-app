-- supabase/migrations/20260518100400_cron_materialize_requests.sql
--
-- pg_cron job runs daily at PHT 00:00 (UTC 16:00):
--   1. Materialize approved guard_requests whose start_date is today
--      → insert guard_movement_reports row, flip employees.status,
--        link materialized_movement_id, write audit + notification.
--   2. Auto-return Swap-DO whose start_date was yesterday → status='on_duty'.
--   3. Auto-return Consec-DO whose start_date was two days ago → status='on_duty'.
--
-- Pre-flight deviations from plan §6 / Task 28:
--   (A) guard_movement_reports.movement_type CHECK did NOT include
--       'swap_day_off' / 'consecutive_day_off'. We extend the CHECK here
--       before the RPC can insert those values.
--   (B) guard_movement_reports.submitted_by is NOT NULL — plan's INSERT
--       omitted it. We use the approving admin's auth user id
--       (guard_requests.approved_by) with filing_supervisor_id as a
--       defensive fallback. Both are auth.users FKs.
--   (C) SECURITY DEFINER function gets explicit search_path.
--   (D) Both UPDATEs (Swap + Consec) feed v_returned via a temp counter.

-- ---------------------------------------------------------------------------
-- A) Extend movement_type CHECK to allow the two new types
-- ---------------------------------------------------------------------------

ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_movement_type_check;

ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_movement_type_check CHECK (movement_type = ANY (ARRAY[
    'on_educational_leave',
    'on_vacation_leave',
    'on_paternity_leave',
    'on_maternity_leave',
    'on_201_completion_leave',
    'on_training_leave',
    'on_emergency_leave',
    'on_sick_leave',
    'under_investigation',
    'suspended',
    'awol_confirmed',
    'awol_unverified',
    'new_guard',
    'for_interview',
    'for_ojt',
    'assignment_order',
    'reserve',
    'floating',
    'quarantine',
    'lockdown',
    'no_transportation',
    'on_duty_borrowed',
    'back_out',
    'resignation',
    'deceased',
    'dismissal',
    'request_back_to_duty',
    'swap_day_off',
    'consecutive_day_off'
  ]));

-- ---------------------------------------------------------------------------
-- B) The RPC the cron job will call
-- ---------------------------------------------------------------------------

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
  v_today        date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday    date := v_today - 1;
  v_two_days_ago date := v_today - 2;
  v_materialized int := 0;
  v_returned     int := 0;
  v_returned_tmp int;
  r RECORD;
  v_movement_id   uuid;
  v_employee_status text;
  v_movement_type   text;
  v_submitted_by  uuid;
BEGIN
  -- 1) Materialize approved requests starting today
  FOR r IN
    SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
           start_date, end_date, reason, approved_by, filing_supervisor_id
    FROM   public.guard_requests
    WHERE  status = 'approved'
    AND    start_date = v_today
    AND    materialized_movement_id IS NULL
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

    -- Cron audit row
    INSERT INTO public.guard_request_audit
      (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES
      (r.id, 'approved', 'approved', NULL, 'cron', 'materialized on start_date');

    -- Notification: subject guard "you're on X today"
    INSERT INTO public.notifications (recipient_id, kind, related_request_id, payload)
    SELECT e.user_id, 'request_materialized', r.id,
           jsonb_build_object('movement_type', v_movement_type)
    FROM   public.employees e
    WHERE  e.id = r.subject_guard_id
    AND    e.user_id IS NOT NULL;

    v_materialized := v_materialized + 1;
  END LOOP;

  -- 2) Auto-return Swap-DO (yesterday's start_date → back to on_duty)
  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT subject_guard_id FROM public.guard_requests
    WHERE  request_type = 'swap_day_off'
    AND    status = 'approved'
    AND    start_date = v_yesterday
  )
  AND    status = 'swap_day_off';
  GET DIAGNOSTICS v_returned = ROW_COUNT;

  -- 3) Auto-return Consec-DO (two-days-ago start_date → back to on_duty)
  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT subject_guard_id FROM public.guard_requests
    WHERE  request_type = 'consecutive_day_off'
    AND    status = 'approved'
    AND    start_date = v_two_days_ago
  )
  AND    status = 'consecutive_day_off';
  GET DIAGNOSTICS v_returned_tmp = ROW_COUNT;
  v_returned := v_returned + v_returned_tmp;

  RETURN QUERY SELECT v_materialized, v_returned;
END;
$$;

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.cron_materialize_due_requests() TO service_role;

COMMENT ON FUNCTION public.cron_materialize_due_requests() IS
  'Daily 00:00 PHT cron RPC: materialize approved guard_requests starting today; '
  'auto-return Swap-DO from yesterday and Consec-DO from two days ago.';

-- ---------------------------------------------------------------------------
-- C) Schedule the cron job: PHT 00:00 = UTC 16:00 daily
-- ---------------------------------------------------------------------------
-- Unschedule any prior copy (idempotent re-run safety) then re-schedule.
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'guard-requests-materialize';

SELECT cron.schedule(
  'guard-requests-materialize',
  '0 16 * * *',
  $cron$ SELECT public.cron_materialize_due_requests(); $cron$
);
