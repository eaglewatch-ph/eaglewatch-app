-- Tell the filing supervisor when an approved request could not materialize.
--
-- #811 stopped `cron_materialize_due_requests` from filing a movement against a
-- permanently-out guard, and left a `guard_request_audit` breadcrumb so the skip
-- wasn't silent. But a breadcrumb only helps someone who already opened that
-- request. The request stays `approved` and simply never fires — the supervisor
-- who filed it has no reason to look, and the guard it was for has left.
--
-- So the same run now also notifies the filing supervisor. Recipient is
-- `guard_requests.filing_supervisor_id`, which is already an `auth.users` id, so
-- it drops straight into `notifications.recipient_id` with no lookup.
--
-- Registry placement: `route_via_registry = false`, `audience = [{"t":"retain"}]`,
-- exactly like its two siblings `request_materialized` / `request_auto_returned`.
-- Those are legacy for a structural reason, not an oversight — they fire from
-- inside this headless pg_cron RPC, which has no user or service-role session to
-- resolve a registry audience from. A new kind fired from the same place inherits
-- the same constraint. It is still gated by the registry `enabled` flag (see the
-- NOT EXISTS on notification_registry below), so the Settings toggle works.
--
-- Mandatory (`mandatory = true`): the request is dead and only a human can clear
-- it. Muting it would recreate the silent-never-fires failure this closes.
-- Channel is in-app only: this RPC inserts rows directly and cannot call
-- `sendEmail`, so claiming an email channel would be a lie the UI would repeat.

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required,
   enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES (
  'personal',
  'request_materialization_blocked',
  'An approved request could not start',
  'The subject guard''s record went permanently out (dismissed / resigned / backout / awol_permanent / deceased) between approval and the start date, so the movement was never filed. Recipients are fixed inside the materialization job; not re-targetable from Settings.',
  'Requests',
  'high',
  TRUE,
  TRUE,
  ARRAY['in_app']::text[],
  TRUE,
  '[{"t":"retain"}]'::jsonb,
  FALSE,
  CURRENT_DATE
)
ON CONFLICT (source, key) DO NOTHING;

-- Re-declared from #811's definition. The ONLY change is the materialization
-- block: the breadcrumb INSERT becomes a CTE whose RETURNING feeds the
-- notification, so exactly one notification is sent per blocked request — the
-- same `NOT EXISTS` that stops the 4-day catch-up window writing four
-- breadcrumbs now stops it sending four notifications. Everything else (the
-- loop, both auto-return passes, the auto-return notification) is unchanged.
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
  -- guard's record is terminal, plus a one-time notification to whoever filed
  -- it. Written once per request, before the loop.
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
    RETURNING request_id
  )
  INSERT INTO public.notifications (recipient_id, kind, related_request_id, related_guard_id, payload)
  SELECT gr.filing_supervisor_id,
         'request_materialization_blocked',
         gr.id,
         gr.subject_guard_id,
         jsonb_build_object('guard_status', e.status, 'request_type', gr.request_type)
  FROM   blocked b
  JOIN   public.guard_requests gr ON gr.id = b.request_id
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.filing_supervisor_id IS NOT NULL
  -- Honor the Settings kill-switch. A disabled kind must still leave the
  -- breadcrumb above (silence must not hide the backlog) — only the ping stops.
  AND    NOT EXISTS (
    SELECT 1 FROM public.notification_registry nr
    WHERE  nr.source = 'personal'
    AND    nr.key = 'request_materialization_blocked'
    AND    nr.enabled IS FALSE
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
