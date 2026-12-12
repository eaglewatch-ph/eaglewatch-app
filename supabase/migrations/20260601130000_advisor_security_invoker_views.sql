-- Resolve 7 CRITICAL "Security Definer View" advisor errors (lint 0010).
-- Each flagged public view was created without security_invoker, so it ran as
-- its owner (postgres) and bypassed RLS on its base tables. Combined with the
-- public-schema default grants (anon held SELECT), an unauthenticated REST call
-- could read RLS-protected guard/DTR/inspection data with no scoping.
--
-- Fix (mirrors 20260531_010100_v_manhour_archive_security.sql, but RETAINS
-- `authenticated` because these views are consumed by the authenticated SSR
-- client, not a service-role-only admin client):
--   1. security_invoker=true  → the view applies the CALLER's RLS on the base
--      tables. Behavior-preserving for sa/supervisor/admin sessions: base-table
--      SELECT RLS returns all rows to those roles (dtr_entries) or is `true`
--      (employees/detachments/stores); guard_* / sa_* return own-or-all-for-
--      elevated. All consumer pages run as sa/supervisor/admin.
--   2. revoke anon → removes the anonymous read path (no anon consumer exists).
--
-- v_dtr_consecutive_streaks is a MATERIALIZED view (security_invoker N/A and so
-- not flagged by the advisor), but it is anon-readable and inherently RLS-
-- bypassing (precomputed). Drop its anon grant too; authenticated keeps access
-- so the now-invoker v_dtr_duty_streak_current can still read it.

-- 1) Respect caller RLS on the 7 flagged regular views
alter view public.v_uir_shortfall_daily          set (security_invoker = true);
alter view public.v_uir_deviations               set (security_invoker = true);
alter view public.v_inspection_deviations        set (security_invoker = true);
alter view public.v_dtr_noncompliance_incidents  set (security_invoker = true);
alter view public.v_dtr_noncompliance_summary    set (security_invoker = true);
alter view public.v_dtr_duty_streak_current      set (security_invoker = true);
alter view public.sa_other_activities_with_prev  set (security_invoker = true);

-- 2) Remove anonymous read path (no anon consumer exists)
revoke select on public.v_uir_shortfall_daily          from anon;
revoke select on public.v_uir_deviations               from anon;
revoke select on public.v_inspection_deviations        from anon;
revoke select on public.v_dtr_noncompliance_incidents  from anon;
revoke select on public.v_dtr_noncompliance_summary    from anon;
revoke select on public.v_dtr_duty_streak_current      from anon;
revoke select on public.sa_other_activities_with_prev  from anon;
-- Materialized view (security_invoker N/A): drop anon, keep authenticated.
revoke select on public.v_dtr_consecutive_streaks      from anon;

-- 3) Re-assert intended grants (idempotent)
grant select on public.v_uir_shortfall_daily          to authenticated, service_role;
grant select on public.v_uir_deviations               to authenticated, service_role;
grant select on public.v_inspection_deviations        to authenticated, service_role;
grant select on public.v_dtr_noncompliance_incidents  to authenticated, service_role;
grant select on public.v_dtr_noncompliance_summary    to authenticated, service_role;
grant select on public.v_dtr_duty_streak_current      to authenticated, service_role;
grant select on public.sa_other_activities_with_prev  to authenticated, service_role;
grant select on public.v_dtr_consecutive_streaks      to authenticated, service_role;
