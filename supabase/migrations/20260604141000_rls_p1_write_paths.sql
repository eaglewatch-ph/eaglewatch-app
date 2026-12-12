-- RLS Status-Gating — Phase 1: write-path policies on the sensitive core.
-- Plan: docs/superpowers/plans/2026-06-04-rls-status-gating.md
--
-- WRAP, NEVER REWRITE: each authenticated INSERT/UPDATE/DELETE/ALL policy on the
-- sensitive-core tables gets `(select public.is_active_user()) AND ( <existing> )`
-- AND-ed in front of BOTH its USING and WITH CHECK — the existing predicate
-- (incl. every `roles @> ARRAY['admin']` comparison, invariant #18) is preserved
-- byte-for-byte. {public}/anon policies are NEVER touched (they back intentional
-- anonymous flows: ias_records writes, guard_movement_reports DELETE, the
-- planet-sports inspection inserts).
--
-- Implemented as a generator (loop over pg_policies) rather than 56 hand-written
-- ALTERs: DRY, and on a fresh migration replay it wraps whatever the prior
-- migrations created. Idempotent — already-wrapped policies are skipped, so this
-- is safe to re-run and safe alongside the live apply.

do $$
declare
  pol record;
  new_using text;
  new_check text;
  target_tables text[] := array[
    'guard_soundoffs','sa_soundoffs','dtr_entries','guard_movement_reports','guard_uirs',
    'employees','employee_dependents','employee_contacts','employee_training_entries',
    'employee_employment_episodes','guard_requests','guard_request_audit','dar_entries',
    'dar_supervisor_coverage','biometric_scans','biometric_scan_events','biometric_violations',
    'biometric_import_batches','disciplinary_records','back_to_duty_requests','detachment_supervisors',
    'supervisor_profiles','non_conforming_tags','accessibility_reports','dmc_documents',
    'dmc_line_items','manhour_documents','sa_inspections_sp'
  ];
begin
  for pol in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and tablename = any(target_tables)
      and roles::text = '{authenticated}'
      and cmd in ('INSERT','UPDATE','DELETE','ALL')
  loop
    -- Idempotent: never double-wrap.
    if coalesce(pol.qual, '') like '%is_active_user%'
       or coalesce(pol.with_check, '') like '%is_active_user%' then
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
