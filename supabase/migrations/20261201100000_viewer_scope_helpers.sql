-- supabase/migrations/20261201100000_viewer_scope_helpers.sql
-- Row-scope helpers for the SA + supervisor scope change (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 1). Ten NEW functions,
-- nothing replaced, no policy touched here: migrations 2-5 consume them.
--
-- Scope = membership only (no role branch below the admin tier; every SA also holds `supervisor`):
--   detachments  (a) detachment_supervisors.detachment_id, ALL positions, alias-aware (employees.user_id or employees.linked_user_ids)
--                (b) the not-null stores.detachment_id of the caller's sa_store_assignments
--                (c) every detachments.id whose client is a head client of the caller (sa_client_heads; sa_head_client_ids() restated
--                    for an explicit actor: employee_type 'sa', not offboarded, profile active, 'sa' in roles)
--   stores       the caller's sa_store_assignments.store_id, plus head stores: stores.client_id in the head clients, and stores with NO
--                client of their own whose detachment's client is a head client (lib/sa-scope/head.ts loadHeadStores; a store with an
--                explicit OTHER client is never admitted through its detachment)
--   employees    the caller's own employees.id (alias-aware): the own-rows arm for an SA's cover-up DTR rows. sa / supervisor accounts only.
--   coverage     dar_supervisor_coverage rows of the caller, revoked_at IS NULL, past windows included (a row dated inside a past window
--                stays readable). viewer_coverage_detachment_ids() is the cheap array gate; the per-row date test is NOT a function call (a non-inlined
--                DEFINER call per candidate row cost 62 ms vs 0.7 ms on a DMC read): the policies unnest the caller's windows once per
--                statement (viewer_coverage_window_* = three parallel arrays, one InitPlan each) and compare in plain SQL. viewer_covers() is
--                the scalar form of the same rule, kept for single-value callers and as the pgTAP oracle of the window arrays.
-- Every function returns '{}' / false unless the profile is ACTIVE and its roles carry sa or supervisor (`is_admin_tier()` never implies
-- either; the admin tier is handled by the policies themselves).
--
-- actor_scope_* take an explicit actor (service-role grammar functions, Task 3) and are service_role ONLY; the viewer_* wrappers pass
-- auth.uid() and are granted to authenticated. All ten are STABLE SECURITY DEFINER, `set search_path = ''` (new functions), with the
-- explicit revoke public/anon + grants lint:definer-grants wants.
--
-- ROLLBACK (nothing existed before; run after migrations 5..2 are rolled back):
--   drop function if exists public.viewer_covers(uuid, date);
--   drop function if exists public.viewer_coverage_window_untils();
--   drop function if exists public.viewer_coverage_window_froms();
--   drop function if exists public.viewer_coverage_window_detachments();
--   drop function if exists public.viewer_coverage_detachment_ids();
--   drop function if exists public.viewer_employee_ids();
--   drop function if exists public.viewer_scope_store_ids();
--   drop function if exists public.viewer_scope_detachment_ids();
--   drop function if exists public.actor_scope_store_ids(uuid);
--   drop function if exists public.actor_scope_detachment_ids(uuid);

-- 1. actor_scope_detachment_ids(p_actor): the (a)-(c) union for an explicit actor.
create or replace function public.actor_scope_detachment_ids(p_actor uuid)
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  with gate as (
    select 1
      from public.profiles p
     where p.id = p_actor and p.status = 'active'
       and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[]
  ),
  heads as (
    select h.client_id
      from public.sa_client_heads h
      join public.employees e on e.id = h.employee_id
      join public.profiles p on p.id = p_actor
     where (p_actor = e.user_id or p_actor = any (e.linked_user_ids))
       and e.employee_type = 'sa'
       and coalesce(e.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
       and p.status = 'active'
       and 'sa' = any (coalesce(p.roles, '{}'::text[]))
  )
  select coalesce(array_agg(distinct x.d), '{}'::uuid[])
    from (
      select ds.detachment_id as d
        from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
       where p_actor = e.user_id or p_actor = any (e.linked_user_ids)
      union
      select s.detachment_id
        from public.sa_store_assignments sa
        join public.employees e on e.id = sa.sa_id
        join public.stores s on s.id = sa.store_id
       where (p_actor = e.user_id or p_actor = any (e.linked_user_ids)) and s.detachment_id is not null
      union
      select d.id
        from public.detachments d
       where d.client_id in (select client_id from heads)
    ) x
   where exists (select 1 from gate)
$fn$;
revoke execute on function public.actor_scope_detachment_ids(uuid) from public, anon, authenticated;
grant execute on function public.actor_scope_detachment_ids(uuid) to service_role;

-- 2. actor_scope_store_ids(p_actor): assigned stores + head stores.
create or replace function public.actor_scope_store_ids(p_actor uuid)
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  with gate as (
    select 1
      from public.profiles p
     where p.id = p_actor and p.status = 'active'
       and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[]
  ),
  heads as (
    select h.client_id
      from public.sa_client_heads h
      join public.employees e on e.id = h.employee_id
      join public.profiles p on p.id = p_actor
     where (p_actor = e.user_id or p_actor = any (e.linked_user_ids))
       and e.employee_type = 'sa'
       and coalesce(e.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
       and p.status = 'active'
       and 'sa' = any (coalesce(p.roles, '{}'::text[]))
  )
  select coalesce(array_agg(distinct x.s), '{}'::uuid[])
    from (
      select sa.store_id as s
        from public.sa_store_assignments sa
        join public.employees e on e.id = sa.sa_id
       where p_actor = e.user_id or p_actor = any (e.linked_user_ids)
      union
      select st.id
        from public.stores st
       where st.client_id in (select client_id from heads)
      union
      select st.id
        from public.stores st
        join public.detachments d on d.id = st.detachment_id
       where st.client_id is null and d.client_id in (select client_id from heads)
    ) x
   where exists (select 1 from gate)
$fn$;
revoke execute on function public.actor_scope_store_ids(uuid) from public, anon, authenticated;
grant execute on function public.actor_scope_store_ids(uuid) to service_role;

-- 3. viewer_* wrappers (caller = auth.uid()); is_active_user() is checked here as well as inside the actor twins.
create or replace function public.viewer_scope_detachment_ids()
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select case when (select public.is_active_user())
              then public.actor_scope_detachment_ids((select auth.uid()))
              else '{}'::uuid[] end
$fn$;
revoke execute on function public.viewer_scope_detachment_ids() from public, anon;
grant execute on function public.viewer_scope_detachment_ids() to authenticated, service_role;

create or replace function public.viewer_scope_store_ids()
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select case when (select public.is_active_user())
              then public.actor_scope_store_ids((select auth.uid()))
              else '{}'::uuid[] end
$fn$;
revoke execute on function public.viewer_scope_store_ids() from public, anon;
grant execute on function public.viewer_scope_store_ids() to authenticated, service_role;

-- 4. viewer_employee_ids(): the caller's employee row(s); sa / supervisor accounts only (a guard gains no DTR read).
create or replace function public.viewer_employee_ids()
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(distinct e.id), '{}'::uuid[])
    from public.employees e
   where ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
     and (select public.is_active_user())
     and exists (select 1 from public.profiles p
                  where p.id = (select auth.uid()) and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
$fn$;
revoke execute on function public.viewer_employee_ids() from public, anon;
grant execute on function public.viewer_employee_ids() to authenticated, service_role;

-- 5. viewer_coverage_detachment_ids(): detachments of ALL the caller's non-revoked coverage rows (the array gate for viewer_covers).
create or replace function public.viewer_coverage_detachment_ids()
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(distinct c.detachment_id), '{}'::uuid[])
    from public.dar_supervisor_coverage c
    join public.employees e on e.id = c.covering_employee_id
   where c.revoked_at is null
     and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
     and (select public.is_active_user())
     and exists (select 1 from public.profiles p
                  where p.id = (select auth.uid()) and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
$fn$;
revoke execute on function public.viewer_coverage_detachment_ids() from public, anon;
grant execute on function public.viewer_coverage_detachment_ids() to authenticated, service_role;

-- 6. viewer_covers(det, date): a non-revoked coverage window of the caller covers that date (inclusive both ends; the same semantics as
-- the DAR policies, 20260529010400). Evaluated per row only on rows whose detachment passed the array gate above.
create or replace function public.viewer_covers(p_detachment_id uuid, p_date date)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce((
    select true
      from public.dar_supervisor_coverage c
      join public.employees e on e.id = c.covering_employee_id
     where c.detachment_id = p_detachment_id
       and c.revoked_at is null
       and p_date between c.covering_from and coalesce(c.covering_until, 'infinity'::date)
       and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
       and (select public.is_active_user())
       and exists (select 1 from public.profiles p
                    where p.id = (select auth.uid()) and p.status = 'active'
                      and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
     limit 1), false)
$fn$;
revoke execute on function public.viewer_covers(uuid, date) from public, anon;
grant execute on function public.viewer_covers(uuid, date) to authenticated, service_role;

-- 7. viewer_coverage_window_detachments() / _froms() / _untils(): the caller's non-revoked coverage windows as three PARALLEL arrays (same
-- gate as viewer_coverage_detachment_ids; same row order, deterministic by detachment, from, until, id, so element i of each array is one
-- window; a null until reads as 'infinity'). Policies read each once per statement as an InitPlan and test a row with
--   exists (select 1 from unnest((select ...detachments())::uuid[], (select ...froms())::date[], (select ...untils())::date[]) w(d, f, u)
--           where w.d = detachment_id and row_date between w.f and w.u)
-- which is viewer_covers(detachment_id, row_date) without a function call per row (STABLE, so one statement = one snapshot = aligned arrays).
create or replace function public.viewer_coverage_window_detachments()
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(c.detachment_id order by c.detachment_id, c.covering_from, c.covering_until, c.id), '{}'::uuid[])
    from public.dar_supervisor_coverage c
    join public.employees e on e.id = c.covering_employee_id
   where c.revoked_at is null
     and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
     and (select public.is_active_user())
     and exists (select 1 from public.profiles p
                  where p.id = (select auth.uid()) and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
$fn$;
revoke execute on function public.viewer_coverage_window_detachments() from public, anon;
grant execute on function public.viewer_coverage_window_detachments() to authenticated, service_role;

create or replace function public.viewer_coverage_window_froms()
returns date[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(c.covering_from order by c.detachment_id, c.covering_from, c.covering_until, c.id), '{}'::date[])
    from public.dar_supervisor_coverage c
    join public.employees e on e.id = c.covering_employee_id
   where c.revoked_at is null
     and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
     and (select public.is_active_user())
     and exists (select 1 from public.profiles p
                  where p.id = (select auth.uid()) and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
$fn$;
revoke execute on function public.viewer_coverage_window_froms() from public, anon;
grant execute on function public.viewer_coverage_window_froms() to authenticated, service_role;

create or replace function public.viewer_coverage_window_untils()
returns date[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(coalesce(c.covering_until, 'infinity'::date) order by c.detachment_id, c.covering_from, c.covering_until, c.id), '{}'::date[])
    from public.dar_supervisor_coverage c
    join public.employees e on e.id = c.covering_employee_id
   where c.revoked_at is null
     and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
     and (select public.is_active_user())
     and exists (select 1 from public.profiles p
                  where p.id = (select auth.uid()) and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
$fn$;
revoke execute on function public.viewer_coverage_window_untils() from public, anon;
grant execute on function public.viewer_coverage_window_untils() to authenticated, service_role;
