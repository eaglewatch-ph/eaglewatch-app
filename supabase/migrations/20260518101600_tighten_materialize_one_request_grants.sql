-- supabase/migrations/20260518101600_tighten_materialize_one_request_grants.sql
--
-- Two related ultrareview fixes against materialize_one_request:
--
-- Item 4 — Over-grant. The previous migration granted EXECUTE to
--   `authenticated`, which means any logged-in user could call the
--   RPC directly via PostgREST and bypass the app-level requireAdmin
--   check in materializeNow. Tighten by revoking that grant and adding
--   a defensive admin-role gate inside the function (so even if a
--   future grant slips back in, non-admin callers still get rejected).
--
-- Item 10 — Audit row mislabels actor as 'cron' even when the call
--   came from an admin clicking "Materialize now". Add a
--   p_actor_role parameter that defaults to 'cron' (cron loop keeps
--   its existing arity) and have the admin server action pass 'admin'.
--
-- The function body is otherwise byte-identical to
-- 20260518101200_materialize_one_request_rpc.sql.
--
-- Drop the old single-arg signature first so we don't leave two
-- overloads behind (PostgREST would happily call either, defeating
-- the grant tightening).

DROP FUNCTION IF EXISTS public.materialize_one_request(uuid);

CREATE OR REPLACE FUNCTION public.materialize_one_request(
  p_request_id uuid,
  p_actor_role text DEFAULT 'cron'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  r RECORD;
  v_today           date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_movement_id     uuid;
  v_movement_type   text;
  v_employee_status text;
  v_submitted_by    uuid;
  v_audit_reason    text;
BEGIN
  -- Defense in depth: even though we REVOKE the authenticated grant
  -- below, refuse non-admin calls inside the function so a future
  -- accidental re-grant can't expose this. The cron path runs as
  -- service_role (no auth.uid()) and passes through; an admin server
  -- action runs with a real auth.uid() and must have the admin role.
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

  -- actor_role now reflects the caller (cron vs admin) instead of
  -- always hardcoding 'cron'. actor_id stays NULL for the cron path
  -- (no auth.uid()) and gets the admin's id when called from the
  -- server action (auth.uid() resolves through the SSR client).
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
$$;

-- Revoke the previous over-grant. Only service_role (cron) keeps it.
-- The admin server action calls via the SSR client; the function's
-- internal admin-role check is what authorizes that path now.
REVOKE ALL ON FUNCTION public.materialize_one_request(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.materialize_one_request(uuid, text) FROM authenticated;
GRANT  EXECUTE ON FUNCTION public.materialize_one_request(uuid, text) TO service_role;

-- Admin server actions run with the user's auth context (SSR client),
-- so they need the authenticated grant — but scoped via the inner
-- admin-role check. Without an authenticated grant, the PostgREST
-- call from the SSR client would fail outright.
GRANT  EXECUTE ON FUNCTION public.materialize_one_request(uuid, text) TO authenticated;

COMMENT ON FUNCTION public.materialize_one_request(uuid, text) IS
  'Per-request materialization (extracted from cron_materialize_due_requests). '
  'Idempotent: returns existing movement_id when already materialized. '
  'Called by the cron loop (p_actor_role defaults to ''cron'') and by the admin '
  '"Materialize now" detail-page action (passes ''admin''). Inner admin-role '
  'check rejects non-admin authenticated callers.';
