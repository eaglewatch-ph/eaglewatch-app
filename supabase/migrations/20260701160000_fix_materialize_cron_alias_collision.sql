-- 20260701160000_fix_materialize_cron_alias_collision.sql
--
-- Fix a PL/pgSQL name collision that made the daily guard-request
-- materialization cron (`guard-requests-materialize`, RPC
-- public.cron_materialize_due_requests) fail on EVERY run with:
--   ERROR: record "r" has no field "subject_guard_id"
--
-- Root cause (introduced in 20260518101700_cron_auto_return_notifications.sql):
-- the function declares a PL/pgSQL loop record variable `r RECORD` for the
-- materialize loop (which only ever selects `id`). The swap/consec auto-return
-- blocks then reuse `r` as a *table alias* for public.guard_requests. PL/pgSQL
-- resolves `r.subject_guard_id` to the record VARIABLE (which has only `id`),
-- not the table alias, and raises. Because it's one transaction, that crash
-- rolls back the entire daily run — including the materialize loop above it.
--
-- Fix: alias public.guard_requests as `gr` in the two auto-return SELECTs so it
-- no longer shadows the loop record `r`. No behavioural change otherwise. Grants
-- and the pg_cron schedule are preserved across CREATE OR REPLACE.
--
-- NOTE: latent bug only — public.guard_requests is empty in production today, so
-- no rows were dropped; this un-breaks the mechanism before the feature is used.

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
  -- 1) Materialize approved requests due within the 3-day catch-up window.
  FOR r IN
    SELECT id
    FROM   public.guard_requests
    WHERE  status = 'approved'
    AND    start_date BETWEEN v_catchup_start AND v_today
    AND    materialized_movement_id IS NULL
    ORDER BY start_date
  LOOP
    PERFORM public.materialize_one_request(r.id);
    v_materialized := v_materialized + 1;
  END LOOP;

  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text
  ) ON COMMIT DROP;

  -- 2) Auto-return Swap-DO whose day off has passed. Alias is `gr` (NOT `r`) so
  --    it does not collide with the loop record `r` declared above.
  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'swap_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 4) AND v_yesterday
  AND    e.status = 'swap_day_off';

  -- 3) Auto-return Consec-DO whose window has passed.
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

  -- 4) Notify each auto-returned guard.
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

COMMENT ON FUNCTION public.cron_materialize_due_requests() IS
  'Daily 00:00 PHT cron RPC: materialize approved guard_requests due within a '
  '3-day catch-up window (delegates to materialize_one_request); auto-return '
  'Swap-DO / Consec-DO whose window has passed and notify. Auto-return SELECTs '
  'alias guard_requests as gr to avoid shadowing the loop record r.';
