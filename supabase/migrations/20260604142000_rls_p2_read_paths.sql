-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- RLS Status-Gating — Phase 2: read-path policies + read/metrics RPCs.
-- Plan: docs/superpowers/plans/2026-06-04-rls-status-gating.md
--
-- Same WRAP-NEVER-REWRITE transform as Phase 1, now on SELECT policies, plus
-- two special cases and the read RPCs.
--
-- VERIFIED before writing this migration:
--  * profiles SELECT self-read is preserved (middleware, /pending, /profile-setup
--    all read their OWN profiles row via .eq('id', user.id)) — gating with a
--    self-read OR-branch keeps onboarding working for the 8 inactive + 4 pending
--    live accounts. Recursion empirically tested (is_active_user() inside
--    profiles' own policy does NOT recurse — postgres-owner bypass): active sees
--    all 302, inactive/pending see only their own row, no stack-depth error.
--  * employees SELECT is DEFERRED (NOT gated here): /profile-setup auto-link
--    reads employees by guard_code as the *pending* user (actions.ts ~L56).
--    Gating it would silently break auto-link. Follow-up: move that lookup behind
--    a SECURITY DEFINER RPC, then gate employees SELECT.

-- ── 1. profiles SELECT — self-read carve-out ────────────────────────────────
alter policy authenticated_read_all on public.profiles
  using ( (id = (select auth.uid())) or (select public.is_active_user()) );

-- ── 2. Core + audit SELECT policies — wrap (generator) ──────────────────────
-- Excludes employees (deferred) + profiles (handled above) + {public}/anon.
do $$
declare
  pol record;
  target_tables text[] := array[
    'guard_soundoffs','sa_soundoffs','dtr_entries','guard_movement_reports','guard_uirs',
    'employee_dependents','employee_contacts','employee_training_entries',
    'employee_employment_episodes','guard_requests','guard_request_audit','dar_entries',
    'dar_supervisor_coverage','biometric_scans','biometric_scan_events','biometric_violations',
    'biometric_import_batches','disciplinary_records','back_to_duty_requests','detachment_supervisors',
    'supervisor_profiles','supervisor_profiles_audit','non_conforming_tags','accessibility_reports',
    'dmc_documents','dmc_line_items','manhour_documents','sa_inspections_sp','ias_records',
    'ias_records_audit','guard_movement_audit','audit_log','dtr_confirmation_audit'
  ];
begin
  for pol in
    select schemaname, tablename, policyname, qual
    from pg_policies
    where schemaname = 'public'
      and tablename = any(target_tables)
      and roles::text = '{authenticated}'
      and cmd = 'SELECT'
      and qual is not null
  loop
    if coalesce(pol.qual, '') like '%is_active_user%' then
      continue;  -- idempotent
    end if;
    execute format('alter policy %I on %I.%I using ( (select public.is_active_user()) and ( %s ) )',
      pol.policyname, pol.schemaname, pol.tablename, pol.qual);
  end loop;
end $$;

-- ── 3. Read / metrics RPCs — null-safe active guard ─────────────────────────
-- Two already carry an admin gate (just prepend the active line). Three are
-- LANGUAGE sql → convert to plpgsql to host the guard (all low-frequency:
-- dashboard metrics + a per-AO blocking-tag check; inlining loss is negligible).

-- get_cron_job_runs (plpgsql; add active line before the existing admin gate)
create or replace function public.get_cron_job_runs(p_limit integer DEFAULT 50)
returns table(jobid bigint, jobname text, status text, return_message text, start_time timestamptz, end_time timestamptz, duration_ms integer)
language plpgsql security definer set search_path to 'public','cron','pg_catalog'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']::text[]) THEN
    RAISE EXCEPTION 'Forbidden: admin role required';
  END IF;
  RETURN QUERY
  SELECT j.jobid, j.jobname::text, jrd.status::text, jrd.return_message, jrd.start_time, jrd.end_time,
         (EXTRACT(EPOCH FROM (jrd.end_time - jrd.start_time)) * 1000)::int AS duration_ms
  FROM cron.job_run_details jrd JOIN cron.job j ON j.jobid = jrd.jobid
  ORDER BY jrd.start_time DESC LIMIT p_limit;
end;
$function$;

-- get_queue_metrics (plpgsql; add active line before the existing admin gate)
create or replace function public.get_queue_metrics()
returns table(median_decision_hours numeric, open_count integer, oldest_pending_days numeric)
language plpgsql security definer set search_path to 'public','pg_catalog'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']::text[]) THEN
    RAISE EXCEPTION 'Forbidden: admin role required';
  END IF;
  RETURN QUERY
  SELECT
    ROUND((percentile_cont(0.5) WITHIN GROUP (
      ORDER BY EXTRACT(EPOCH FROM (
        GREATEST(COALESCE(approved_at,'-infinity'::timestamptz), COALESCE(flagged_at,'-infinity'::timestamptz), COALESCE(cancelled_at,'-infinity'::timestamptz)) - filed_at
      )) / 3600.0
    ) FILTER (
      WHERE filed_at IS NOT NULL AND GREATEST(COALESCE(approved_at,'-infinity'::timestamptz), COALESCE(flagged_at,'-infinity'::timestamptz), COALESCE(cancelled_at,'-infinity'::timestamptz)) > (now() - interval '30 days')
    ))::numeric, 1) AS median_decision_hours,
    COUNT(*) FILTER (WHERE status = 'pending')::int AS open_count,
    FLOOR(EXTRACT(EPOCH FROM (now() - MIN(filed_at) FILTER (WHERE status = 'pending'))) / 86400.0)::numeric AS oldest_pending_days
  FROM public.guard_requests;
end;
$function$;

-- get_employee_status_counts (sql→plpgsql; table alias to avoid OUT-param shadowing)
create or replace function public.get_employee_status_counts()
returns table(status text, total bigint, non_confirming bigint)
language plpgsql stable security definer set search_path to 'public','extensions','pg_temp'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return query
  select e.status::text, count(*)::bigint, count(*) filter (where e.is_non_confirming)::bigint
  from public.employees e group by e.status;
end;
$function$;

-- has_blocking_tag (sql→plpgsql)
create or replace function public.has_blocking_tag(p_employee_id uuid)
returns boolean
language plpgsql stable security definer set search_path to 'public'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return exists (
    select 1 from public.non_conforming_tags
    where employee_id = p_employee_id and blocks_assignment_orders = true and resolved_at is null
  );
end;
$function$;

-- pending_users_count (sql→plpgsql)
create or replace function public.pending_users_count()
returns integer
language plpgsql security definer set search_path to 'public'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return (
    with linked as (
      select user_id::uuid as uid from public.employees where user_id is not null
      union
      select unnest(linked_user_ids) from public.employees where coalesce(array_length(linked_user_ids,1),0) > 0
    )
    select count(*)::int from public.profiles p
    where not (p.roles @> array['admin']::text[])
      and p.id not in (select uid from linked where uid is not null)
  );
end;
$function$;
