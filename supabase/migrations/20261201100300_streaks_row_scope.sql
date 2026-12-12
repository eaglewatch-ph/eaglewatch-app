-- supabase/migrations/20261201100300_streaks_row_scope.sql
-- SA + supervisor ROW scope for the two caller-reachable streak RPCs (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 4).
-- get_consecutive_streaks / get_current_duty_streaks are SECURITY DEFINER, granted to authenticated and read the unscoped matview
-- v_dtr_consecutive_streaks, so they leaked every site's guard-days to any sa/supervisor even after the dtr_entries policy change.
--
-- Contract (signatures, return shapes, grants, SET search_path TO 'public' and the 42501 raise for an inactive / wrong-role caller UNCHANGED):
--   * auth.uid() is null (service role: fatigue.ts, DutyPatternPanel via the admin client, the non_compliance_* callers) -> exactly today's behaviour.
--   * admin tier (is_admin_tier()) -> exactly today's behaviour (unscoped).
--   * any other authenticated sa / supervisor: viewer_scope_detachment_ids() is read ONCE into a local uuid[] and only rows with
--     detachment_id = any(scope) are returned, PLUS rows at a detachment the caller covers on that row's date (work_date / latest_work_date
--     inside one of the caller's non-revoked dar_supervisor_coverage windows, read once as the viewer_coverage_window_* arrays), the same
--     rule as the dtr_entries read policy, so a covering supervisor keeps the streak rows of the days they may read. A null p_detachment_ids means the scope, an explicit list is intersected with it, '{}' returns
--     nothing; p_guard_id stays a filter inside that. The numbers in the returned rows (duty_streak_days, current_duty_streak ...) still span ALL
--     sites: the matview computes them per guard (owner 2026-11-14: cross-site TOTALS only, no other-site rows).
-- DAR -> DTR (upsert_dtr_from_dar, dar_apply_entry_to_dtr, resolve_dtr_conflict) is NOT changed (owner 2026-11-14: DAR wins; the DAR-vs-DAR
-- double claim is a follow-up PR); supabase/tests/streaks_row_scope.test.sql pins today's DAR-wins overwrite so that PR changes it deliberately.
--
-- admin-tier-ok: get_consecutive_streaks — the unchanged page gate (is_active_user() and is_sa_supervisor_or_admin(), 20260908000000) stays; the admin tier is then tested with is_admin_tier() to decide scoping
-- admin-tier-ok: get_current_duty_streaks — same: unchanged gate, scoping decided by is_admin_tier()
--
-- ROLLBACK (the previous bodies, 20260908000000 verbatim, latest pg_get_functiondef of both):
--   CREATE OR REPLACE FUNCTION public.get_consecutive_streaks(
--     p_guard_id uuid DEFAULT NULL::uuid,
--     p_detachment_ids uuid[] DEFAULT NULL::uuid[],
--     p_start date DEFAULT NULL::date,
--     p_end date DEFAULT NULL::date)
--    RETURNS TABLE(guard_id uuid, detachment_id uuid, work_date date, duty_streak_days bigint, off_streak_days bigint, shift text, streak_bounded boolean, streak_start_evidence text)
--    LANGUAGE plpgsql
--    STABLE SECURITY DEFINER
--    SET search_path TO 'public'
--   AS $function$
--   begin
--     -- Null-safe: the service role has no auth.uid() and five call sites reach
--     -- this through createAdminClient(). For a signed-in caller the gate is now
--     -- the page gate — active AND sa/supervisor/admin — because p_guard_id is a
--     -- FILTER, not a gate: its own DEFAULT of NULL returns the whole organisation.
--     if auth.uid() is not null
--        and not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
--       raise exception 'Not authorized' using errcode = '42501';
--     end if;
--     return query
--       select s.guard_id, s.detachment_id, s.work_date,
--              s.duty_streak_days, s.off_streak_days, s.shift,
--              s.streak_bounded, s.streak_start_evidence
--       from public.v_dtr_consecutive_streaks s
--       where (p_guard_id is null or s.guard_id = p_guard_id)
--         and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
--         and (p_start is null or s.work_date >= p_start)
--         and (p_end   is null or s.work_date <= p_end);
--   end;
--   $function$;
--   
--   CREATE OR REPLACE FUNCTION public.get_current_duty_streaks(
--     p_detachment_ids uuid[] DEFAULT NULL::uuid[],
--     p_guard_id uuid DEFAULT NULL::uuid,
--     p_min_streak integer DEFAULT NULL::integer,
--     p_since date DEFAULT NULL::date,
--     p_bounded_only boolean DEFAULT NULL::boolean,
--     p_evidence_in text[] DEFAULT NULL::text[])
--    RETURNS TABLE(guard_id uuid, detachment_id uuid, latest_work_date date, current_duty_streak bigint, shift text, streak_bounded boolean, streak_start_evidence text)
--    LANGUAGE plpgsql
--    STABLE SECURITY DEFINER
--    SET search_path TO 'public'
--   AS $function$
--   begin
--     if auth.uid() is not null
--        and not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
--       raise exception 'Not authorized' using errcode = '42501';
--     end if;
--     return query
--       select d.guard_id, d.detachment_id, d.latest_work_date,
--              d.current_duty_streak, d.shift, d.streak_bounded, d.streak_start_evidence
--       from public.v_dtr_duty_streak_current d
--       where (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
--         and (p_guard_id     is null or d.guard_id = p_guard_id)
--         and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
--         and (p_since        is null or d.latest_work_date >= p_since)
--         and (p_bounded_only is null or d.streak_bounded = p_bounded_only)
--         and (p_evidence_in  is null or d.streak_start_evidence = any(p_evidence_in));
--   end;
--   $function$;

create or replace function public.get_consecutive_streaks(
  p_guard_id uuid default null::uuid,
  p_detachment_ids uuid[] default null::uuid[],
  p_start date default null::date,
  p_end date default null::date)
 returns table(guard_id uuid, detachment_id uuid, work_date date, duty_streak_days bigint, off_streak_days bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
  v_scoped boolean := false;
  v_scope  uuid[]  := '{}'::uuid[];
  v_cov_d  uuid[]  := '{}'::uuid[];
  v_cov_f  date[]  := '{}'::date[];
  v_cov_u  date[]  := '{}'::date[];
begin
  -- Null-safe: the service role has no auth.uid() and five call sites reach
  -- this through createAdminClient(). For a signed-in caller the gate is the
  -- page gate (active AND sa/supervisor/admin); p_guard_id is a FILTER, not a gate.
  if auth.uid() is not null then
    if not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
    -- Below the admin tier the caller sees only guard-days at their own detachments (read once, not per row).
    if not public.is_admin_tier() then
      v_scoped := true;
      v_scope  := public.viewer_scope_detachment_ids();
      v_cov_d  := public.viewer_coverage_window_detachments();
      v_cov_f  := public.viewer_coverage_window_froms();
      v_cov_u  := public.viewer_coverage_window_untils();
    end if;
  end if;
  return query
    select s.guard_id, s.detachment_id, s.work_date,
           s.duty_streak_days, s.off_streak_days, s.shift,
           s.streak_bounded, s.streak_start_evidence
    from public.v_dtr_consecutive_streaks s
    where (not v_scoped or s.detachment_id = any(v_scope)
           or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as w(d, f, u)
                       where w.d = s.detachment_id and s.work_date between w.f and w.u))
      and (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$function$;

create or replace function public.get_current_duty_streaks(
  p_detachment_ids uuid[] default null::uuid[],
  p_guard_id uuid default null::uuid,
  p_min_streak integer default null::integer,
  p_since date default null::date,
  p_bounded_only boolean default null::boolean,
  p_evidence_in text[] default null::text[])
 returns table(guard_id uuid, detachment_id uuid, latest_work_date date, current_duty_streak bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
  v_scoped boolean := false;
  v_scope  uuid[]  := '{}'::uuid[];
  v_cov_d  uuid[]  := '{}'::uuid[];
  v_cov_f  date[]  := '{}'::date[];
  v_cov_u  date[]  := '{}'::date[];
begin
  if auth.uid() is not null then
    if not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
    if not public.is_admin_tier() then
      v_scoped := true;
      v_scope  := public.viewer_scope_detachment_ids();
      v_cov_d  := public.viewer_coverage_window_detachments();
      v_cov_f  := public.viewer_coverage_window_froms();
      v_cov_u  := public.viewer_coverage_window_untils();
    end if;
  end if;
  return query
    select d.guard_id, d.detachment_id, d.latest_work_date,
           d.current_duty_streak, d.shift, d.streak_bounded, d.streak_start_evidence
    from public.v_dtr_duty_streak_current d
    where (not v_scoped or d.detachment_id = any(v_scope)
           or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as w(cd, cf, cu)
                       where w.cd = d.detachment_id and d.latest_work_date between w.cf and w.cu))
      and (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_guard_id     is null or d.guard_id = p_guard_id)
      and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
      and (p_since        is null or d.latest_work_date >= p_since)
      and (p_bounded_only is null or d.streak_bounded = p_bounded_only)
      and (p_evidence_in  is null or d.streak_start_evidence = any(p_evidence_in));
end;
$function$;

-- CREATE OR REPLACE keeps privileges; restated so the end state is explicit (PUBLIC and anon closed).
revoke execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) from public, anon;
revoke execute on function public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) from public, anon;
grant execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) to authenticated, service_role;
grant execute on function public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) to authenticated, service_role;
