-- RLS Status-Gating — Phase 3: long tail (reference/lookup + notification feeds).
-- Plan: docs/superpowers/plans/2026-06-04-rls-status-gating.md
--
-- Completes "full coverage": wrap every authenticated policy (all cmds) on the
-- remaining lower-sensitivity tables with (select public.is_active_user()).
-- Same WRAP-NEVER-REWRITE transform. {public}/anon policies untouched. None of
-- these tables are read by onboarding (pending users only read their own
-- profiles row + employees), so gating is safe. Idempotent generator.

do $$
declare
  pol record;
  new_using text;
  new_check text;
  target_tables text[] := array[
    'holidays','clients','stores','store_types','dar_status_codes','detachments',
    'detachment_posts','idof_entries','detachment_augmentation_counts','payroll_periods',
    'non_conforming_tag_labels','sa_store_assignments','notifications','admin_notifications',
    'supervisor_notifications'
  ];
begin
  for pol in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and tablename = any(target_tables)
      and roles::text = '{authenticated}'
      and cmd in ('SELECT','INSERT','UPDATE','DELETE','ALL')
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
