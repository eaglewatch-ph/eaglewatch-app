-- RLS Status-Gating — Phase 5: BROAD SWEEP — every remaining authenticated policy.
-- Plan: docs/superpowers/plans/2026-06-04-rls-status-gating.md
--
-- SCOPE NOTE (deliberate, beyond the spec's enumerated phase-lists): the Phase
-- 1/2/3 table-lists turned out to omit ~40 authenticated tables — several
-- genuinely sensitive (leave_applications, payroll_batches, billing_batches,
-- employee_addresses, employee_memorandums, undertime_reports, beyond_12_hours,
-- sa_critical_incidents, dar_handover_notes/relief_coverage, guard_mounting_reports,
-- temp_out_guards, …). To honor the spec's "full coverage" promise this sweep
-- gates EVERY remaining authenticated policy with the same WRAP-NEVER-REWRITE
-- transform.
--
-- Safe by construction:
--  * active users: `is_active_user() AND X` ⇒ true AND X ⇒ X unchanged (zero
--    regression at every, even nested, policy level).
--  * the only non-active legitimate flows are onboarding (the 12 pending/inactive
--    accounts) → carved out: `employees` SELECT + `profiles` self-read (Phase 2).
--  * {public}/anon and combined {authenticated,anon} policies are left untouched
--    (roles = '{authenticated}' exactly).
--
-- Carve-outs excluded here:
--  * employees SELECT (onboarding auto-link reads it as the pending user).
--  * dashboard_user_prefs, user_notification_preferences (self-scoped prefs;
--    zero sensitivity — spec marks them skip).
-- Idempotent (skips already-wrapped from Phases 1–4).

do $$
declare
  pol record;
  new_using text;
  new_check text;
begin
  for pol in
    select schemaname, tablename, policyname, cmd, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and roles::text = '{authenticated}'
      and cmd in ('SELECT','INSERT','UPDATE','DELETE','ALL')
      and not (tablename = 'employees' and cmd = 'SELECT')
      and tablename not in ('dashboard_user_prefs','user_notification_preferences')
  loop
    if (coalesce(pol.qual,'') || coalesce(pol.with_check,'')) like '%is_active_user%' then
      continue;
    end if;
    new_using := case when pol.qual is not null
      then format(' using ( (select public.is_active_user()) and ( %s ) )', pol.qual) else '' end;
    new_check := case when pol.with_check is not null
      then format(' with check ( (select public.is_active_user()) and ( %s ) )', pol.with_check) else '' end;
    execute format('alter policy %I on %I.%I%s%s',
      pol.policyname, pol.schemaname, pol.tablename, new_using, new_check);
  end loop;
end $$;
