-- RLS Status-Gating — Phase 4: storage.objects policies.
-- Plan: docs/superpowers/plans/2026-06-04-rls-status-gating.md
--
-- The 14 authenticated storage.objects policies (buckets: biometric-csv,
-- dmc-documents, hr-documents, manhour-documents, photos, videos) key on
-- profiles.roles with zero status check — an inactive admin/supervisor could
-- still pull HR documents + biometric CSVs. Same WRAP-NEVER-REWRITE transform,
-- with a FULLY-QUALIFIED public.is_active_user() (the storage schema's
-- search_path may not include public). Active guards still upload report photos
-- (is_active_user() = true); inactive/offboarded accounts cannot. Onboarding
-- does no storage I/O, so pending users are unaffected.
--
-- Idempotent generator (skip already-wrapped).

do $$
declare
  pol record;
begin
  for pol in
    select policyname, qual, with_check
    from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and roles::text = '{authenticated}'
  loop
    if (coalesce(pol.qual,'') || coalesce(pol.with_check,'')) like '%is_active_user%' then
      continue;
    end if;
    execute format('alter policy %I on storage.objects%s%s',
      pol.policyname,
      case when pol.qual is not null
        then format(' using ( (select public.is_active_user()) and ( %s ) )', pol.qual) else '' end,
      case when pol.with_check is not null
        then format(' with check ( (select public.is_active_user()) and ( %s ) )', pol.with_check) else '' end
    );
  end loop;
end $$;
