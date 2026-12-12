-- supabase/migrations/20260928100000_guard_uirs_sa_detachment_access.sql
-- Spec §17.3.1 (PR 2a): a detachment-only SA (assigned via
-- detachment_supervisors, position = 'Security Assistant', with no matching
-- sa_store_assignments row) can see and act on detachment-scoped UIRs in the
-- SA/reviewer queue (app gate assertSaUirAccess admits them there) but RLS has
-- never had a matching branch, so opening or saving one of those UIRs 403s.
-- Restates both policies with every existing branch verbatim (including the
-- leading is_active_user() gate) and adds one new branch to each.
--
-- The exact predicates restated below were captured live from pg_policies on
-- the local stack (post-sync) in this PR's plan, Task A0 Step 3, and diffed
-- against production in the ship task before this file is applied there.
--
-- 🚨 `= ANY ((select …))` without the `::uuid[]` cast parses as the row-
-- subquery form of ANY, not the array form, and fails to plan with
-- `operator does not exist: uuid = uuid[]` — see
-- 20260905140000_ci_shared_visibility.sql. sa_uir_detachment_ids() returns
-- ONE row of type uuid[]; the cast is required, not decorative.
--
-- Rollback: docs/superpowers/specs/2026-09-28-guard-uirs-sa-detachment-rollback.sql.

-- sa_uir_detachment_ids() — every detachment a caller SA can reach, mirroring
-- exactly what lib/auth.ts:requireSaOrAdmin() builds for a non-admin SA:
-- detachments reached via their sa_store_assignments' stores, UNION
-- detachment_supervisors rows with position = 'Security Assistant' for their
-- employee — joined on employees.user_id = auth.uid(), with NO employee_type
-- filter, matching the existing RLS store branch below (which also does not
-- filter employee_type). STABLE + SECURITY DEFINER: sa_store_assignments,
-- employees, stores and detachment_supervisors are not all readable to every
-- authenticated caller, and this body needs all four. Functions are born
-- closed (20260923140000_functions_born_closed.sql) — explicit grants below.
create or replace function public.sa_uir_detachment_ids()
returns uuid[]
language sql stable security definer set search_path = public
as $fn$
  select coalesce(array_agg(distinct d), array[]::uuid[])
  from (
    select s.detachment_id as d
    from public.sa_store_assignments sa
    join public.employees e on e.id = sa.sa_id
    join public.stores s on s.id = sa.store_id
    where e.user_id = auth.uid() and s.detachment_id is not null
    union
    select ds.detachment_id as d
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where e.user_id = auth.uid() and ds.position = 'Security Assistant'
  ) x
$fn$;
grant execute on function public.sa_uir_detachment_ids() to authenticated;
revoke execute on function public.sa_uir_detachment_ids() from public, anon;

-- SELECT — every existing branch restated verbatim (034_guard_uirs_extend.sql
-- + the is_active_user() wrap from 20260604142000_rls_p2_read_paths.sql),
-- plus the new detachment branch.
-- Every auth.uid() is written (select auth.uid()) — the initplan form the perf
-- sweep left on prod (pg_policies prints `( SELECT auth.uid() AS uid)`); a bare
-- auth.uid() is re-evaluated per row. Do not unwrap it.
drop policy if exists "guard_uirs: read scoped" on public.guard_uirs;
create policy "guard_uirs: read scoped" on public.guard_uirs
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      submitted_by = (select auth.uid())
      or (select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[]
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and store_id is not null
        and store_id in (
          select sa.store_id from public.sa_store_assignments sa
          join public.employees e on e.id = sa.sa_id
          where e.user_id = (select auth.uid())
        )
      )
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and detachment_id is not null
        and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
      )
    )
  );

-- UPDATE — every existing branch restated verbatim (guard resubmit merged with
-- SA/admin/supervisor update, 20260509140000_perf_sweep_consolidate_permissive_policies.sql
-- Pattern E, plus the is_active_user() wrap from 20260604141000_rls_p1_write_paths.sql),
-- plus the new detachment branch on BOTH USING and WITH CHECK.
drop policy if exists "guard_uirs: update" on public.guard_uirs;
create policy "guard_uirs: update" on public.guard_uirs
  as permissive for update to authenticated
  using (
    (select public.is_active_user()) and (
      ((submitted_by = (select auth.uid())) and (review_status = 'for_revision'::text))
      or ((select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[])
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and store_id is not null
        and store_id in (
          select sa.store_id from public.sa_store_assignments sa
          join public.employees e on e.id = sa.sa_id
          where e.user_id = (select auth.uid())
        )
      )
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and detachment_id is not null
        and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
      )
    )
  )
  with check (
    (select public.is_active_user()) and (
      ((submitted_by = (select auth.uid())) and (review_status = 'pending'::text))
      or ((select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[])
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and store_id is not null
        and store_id in (
          select sa.store_id from public.sa_store_assignments sa
          join public.employees e on e.id = sa.sa_id
          where e.user_id = (select auth.uid())
        )
      )
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and detachment_id is not null
        and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
      )
    )
  );
