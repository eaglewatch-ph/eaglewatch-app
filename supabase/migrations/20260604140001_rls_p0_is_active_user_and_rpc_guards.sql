-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- RLS Status-Gating — Phase 0: foundation (additive, no policy edits).
-- Plan: docs/superpowers/plans/2026-06-04-rls-status-gating.md
-- Spec: docs/brainstorms/2026-06-04-rls-status-gating-design.html
--
-- Adds the public.is_active_user() helper (mirrors middleware status='active'),
-- guards the 5 user-callable MUTATING SECURITY DEFINER RPCs with a NULL-SAFE
-- active check (cron/trigger/service-role paths have auth.uid()=null → pass
-- through), and REVOKEs EXECUTE on the misclassified snapshot_ias_record audit
-- trigger. No policy changes here — those are Phases 1–4.

-- ─────────────────────────────────────────────────────────────────────────
-- Helper. SECURITY DEFINER so its internal read of profiles bypasses RLS and
-- cannot recurse when later referenced inside profiles' own policies (Phase 2).
-- auth.uid() still resolves to the caller (per-request GUC). STABLE + always
-- invoked as (select public.is_active_user()) in policies → evaluated once per
-- query (InitPlan), not per row.
--
-- KILL-SWITCH: to neutralise the entire gate without reverting a single policy,
-- replace the body below with `select true;` and re-apply. Restore to re-enable.
create or replace function public.is_active_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and status = 'active'
  );
$$;

-- Supabase grants new public-schema functions to anon + authenticated directly
-- (not only via PUBLIC), so revoke BOTH public and anon. authenticated keeps
-- EXECUTE because RLS policies (Phases 1–4) invoke the helper as that role.
revoke execute on function public.is_active_user() from public, anon;
grant  execute on function public.is_active_user() to authenticated;

-- ─────────────────────────────────────────────────────────────────────────
-- The null-safe guard, applied to each mutating RPC as the FIRST statement:
--   if auth.uid() is not null and not public.is_active_user() then
--     raise exception 'account is not active' using errcode = '42501';
--   end if;
-- Existing bodies are reproduced verbatim from pg_get_functiondef (2026-06-04).

-- detachment_posts_swap_order
create or replace function public.detachment_posts_swap_order(p_id uuid, p_direction text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_det_id uuid;
  v_order int;
  v_neighbor_id uuid;
  v_neighbor_order int;
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND roles @> ARRAY['admin']::text[]
  ) THEN
    RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT detachment_id, display_order INTO v_det_id, v_order
  FROM detachment_posts WHERE id = p_id;
  IF v_det_id IS NULL THEN RAISE EXCEPTION 'Post not found'; END IF;

  IF p_direction = 'up' THEN
    SELECT id, display_order INTO v_neighbor_id, v_neighbor_order
    FROM detachment_posts
    WHERE detachment_id = v_det_id AND is_active = true AND display_order < v_order
    ORDER BY display_order DESC LIMIT 1;
  ELSE
    SELECT id, display_order INTO v_neighbor_id, v_neighbor_order
    FROM detachment_posts
    WHERE detachment_id = v_det_id AND is_active = true AND display_order > v_order
    ORDER BY display_order ASC LIMIT 1;
  END IF;

  IF v_neighbor_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM 1 FROM detachment_posts
   WHERE id IN (p_id, v_neighbor_id) ORDER BY id FOR UPDATE;

  UPDATE detachment_posts SET display_order = -1 WHERE id = p_id;
  UPDATE detachment_posts SET display_order = v_order WHERE id = v_neighbor_id;
  UPDATE detachment_posts SET display_order = v_neighbor_order WHERE id = p_id;
end;
$function$;

-- dmc_regenerate
create or replace function public.dmc_regenerate(p_detachment_id uuid, p_period_code text, p_period_type text, p_period_start date, p_period_end date, p_client_id uuid, p_reason text, p_actor uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare new_id uuid;
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;

  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  UPDATE dmc_documents
     SET voided_at = now(), voided_reason = p_reason, updated_at = now()
   WHERE detachment_id = p_detachment_id AND period_code = p_period_code
     AND period_type = p_period_type AND voided_at IS NULL;

  INSERT INTO dmc_documents (detachment_id, client_id, period_code, period_type,
                             period_start, period_end, created_by)
  VALUES (p_detachment_id, p_client_id, p_period_code, p_period_type,
          p_period_start, p_period_end, p_actor)
  RETURNING id INTO new_id;
  RETURN new_id;
end;
$function$;

-- sa_save_duty_shift
create or replace function public.sa_save_duty_shift(p_detachment_id uuid, p_shift text, p_start time without time zone, p_end time without time zone)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  is_admin boolean;
  in_scope boolean;
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;

  IF p_shift NOT IN ('ds', 'ns') THEN
    RAISE EXCEPTION 'shift must be ds or ns';
  END IF;

  SELECT 'admin' = ANY(COALESCE(roles, ARRAY[]::text[]))
    INTO is_admin
  FROM public.profiles WHERE id = auth.uid();

  IF NOT COALESCE(is_admin, false) THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = p_detachment_id
      WHERE ds.position = 'Security Assistant'
        AND ( e.user_id = auth.uid()
              OR auth.uid() = ANY(e.linked_user_ids) )
        AND asg_d.client_id = tgt_d.client_id
    ) INTO in_scope;
    IF NOT in_scope THEN
      RAISE EXCEPTION 'Forbidden: this detachment is not in your scope.';
    END IF;
  END IF;

  IF p_shift = 'ds' THEN
    UPDATE public.detachments
       SET duty_ds_start = p_start, duty_ds_end = p_end
     WHERE id = p_detachment_id;
  ELSE
    UPDATE public.detachments
       SET duty_ns_start = p_start, duty_ns_end = p_end
     WHERE id = p_detachment_id;
  END IF;
end;
$function$;

-- materialize_one_request: cron-invoked (auth.uid() null) AND admin-callable.
-- It ALREADY has a null-safe admin check; we add the active line beside it.
-- Body reproduced verbatim with ONLY the new active guard inserted at the top.
create or replace function public.materialize_one_request(p_request_id uuid, p_actor_role text DEFAULT 'cron'::text)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_catalog'
as $function$
DECLARE
  r RECORD;
  v_today           date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_movement_id     uuid;
  v_movement_type   text;
  v_employee_status text;
  v_submitted_by    uuid;
  v_audit_reason    text;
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

-- next_ias_blotter_no: was LANGUAGE sql (can't host an IF) → convert to plpgsql
-- to admit the guard. Called via .rpc() from the IAS-escalation actions with the
-- admin's own session, so an active admin passes; an inactive caller is denied.
create or replace function public.next_ias_blotter_no()
returns bigint
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return nextval('public.ias_blotter_seq');
end;
$function$;

-- ─────────────────────────────────────────────────────────────────────────
-- snapshot_ias_record is the AFTER INSERT/UPDATE/DELETE audit trigger on
-- ias_records, NOT a callable RPC. It's executable only via the legacy public
-- EXECUTE grant (no app code calls it — verified). Revoke it (also clears
-- advisor lint 0028). Do NOT add a body guard — that would break IAS auditing.
revoke execute on function public.snapshot_ias_record() from anon, authenticated, public;
