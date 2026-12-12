-- supabase/migrations/20260518101700_cron_auto_return_notifications.sql
--
-- Item 7: cron_materialize_due_requests's auto-return UPDATEs flip
-- employees.status back to 'on_duty' but skip the
-- INSERT INTO notifications. Per the fan-out matrix, auto-return must
-- notify the subject guard with kind 'request_auto_returned'.
--
-- Approach: capture which guards/requests are about to be returned in
-- a temp table BEFORE the UPDATEs, then drive both the UPDATEs and
-- the notification INSERTs off that temp table. This lets us:
--   - keep v_returned reflecting the actual employees.status update
--     count (so the function's return value is unchanged),
--   - cover both Swap-DO and Consec-DO in a single notification INSERT,
--   - cleanly skip guards already on_duty (the existing status guard
--     stays — we just pre-filter the same way for the temp table).
--
-- The materialization loop at the top of the function is unchanged.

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
BEGIN
  -- 1) Materialize approved requests in the catch-up window.
  FOR r IN
    SELECT id
    FROM   public.guard_requests
    WHERE  status = 'approved'
    AND    start_date BETWEEN v_catchup_start AND v_today
    AND    materialized_movement_id IS NULL
    ORDER BY start_date
  LOOP
    -- Defaults p_actor_role to 'cron' — admin path uses materializeNow.
    PERFORM public.materialize_one_request(r.id);
    v_materialized := v_materialized + 1;
  END LOOP;

  -- Capture which guards we're about to auto-return so we can both
  -- UPDATE employees and INSERT notifications from the same set.
  -- ON COMMIT DROP keeps the table scoped to this RPC invocation
  -- (cron runs in its own transaction).
  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text
  ) ON COMMIT DROP;

  -- 2a) Stage Swap-DO returns. Same predicate as the original UPDATE's
  --     subquery + the status='swap_day_off' guard, so the temp table
  --     and the UPDATE see exactly the same rows.
  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT r.subject_guard_id, r.id, r.request_type
  FROM   public.guard_requests r
  JOIN   public.employees e ON e.id = r.subject_guard_id
  WHERE  r.request_type = 'swap_day_off'
  AND    r.status = 'approved'
  AND    r.start_date BETWEEN (v_today - 4) AND v_yesterday
  AND    e.status = 'swap_day_off';

  -- 2b) Stage Consec-DO returns. Same idea.
  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT r.subject_guard_id, r.id, r.request_type
  FROM   public.guard_requests r
  JOIN   public.employees e ON e.id = r.subject_guard_id
  WHERE  r.request_type = 'consecutive_day_off'
  AND    r.status = 'approved'
  AND    r.start_date BETWEEN (v_today - 5) AND v_two_days_ago
  AND    e.status = 'consecutive_day_off';

  -- 3) Flip employees.status. Two separate UPDATEs (one per request
  --    type) so each row count is attributable, mirroring the prior
  --    structure. v_returned ends as the sum.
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

  -- 4) Fan out the notification. Single INSERT covering both types;
  --    skip guards with no user_id (operationally rare, but the
  --    request rows can outlive a user-account deletion).
  INSERT INTO public.notifications (recipient_id, kind, related_request_id, payload)
  SELECT e.user_id, 'request_auto_returned', t.request_id,
         jsonb_build_object('request_type', t.request_type)
  FROM   tmp_returned_guards t
  JOIN   public.employees    e ON e.id = t.subject_guard_id
  WHERE  e.user_id IS NOT NULL;

  -- TEMP TABLE is ON COMMIT DROP; cron runs in its own transaction so
  -- we don't need an explicit DROP here. Belt-and-braces in case a
  -- future caller invokes us from a longer-lived transaction:
  DROP TABLE IF EXISTS tmp_returned_guards;

  RETURN QUERY SELECT v_materialized, v_returned;
END;
$$;

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.cron_materialize_due_requests() TO service_role;

COMMENT ON FUNCTION public.cron_materialize_due_requests() IS
  'Daily 00:00 PHT cron RPC: drives materialize_one_request across the catch-up window; '
  'auto-returns Swap-DO and Consec-DO whose return date has passed AND emits '
  'request_auto_returned notifications for the affected subject guards. '
  'Idempotent via materialized_movement_id IS NULL + employees.status guards.';
