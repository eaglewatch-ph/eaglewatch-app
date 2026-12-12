-- supabase/migrations/20261008150100_sa_uir_alias_repair.sql
-- Head-SA spec §4.3: an SA login that reaches its employee row through
-- employees.linked_user_ids (employees.user_id NULL or another login) must reach the
-- UIRs its employee is assigned to. Three objects matched employees.user_id ONLY:
--   1. public.sa_uir_detachment_ids()           — both arms (store-derived + detachment_supervisors)
--   2. "guard_uirs: read scoped" / "guard_uirs: update" — the STORE arm (the detachment arm calls (1))
--   3. public.ai_grammar_actor_can_update_uir() — all three joins
-- Every other branch, SET and grant is restated VERBATIM from the latest definitions
-- (20260928100000_guard_uirs_sa_detachment_access.sql, 20260928110000_ai_grammar_core.sql);
-- ONLY the user-match predicate changes:
--   e.user_id = X     ->     (e.user_id = X or X = any (e.linked_user_ids))
--
-- This changes a linked-login SA's reach even with NO head grant — that is the intended
-- repair. For SA+supervisor profiles the supervisor arm already admitted these rows; the
-- repair matters for SA-only profiles. It ships as its own migration so it can be verified
-- and rolled back independently (rollback: re-apply the three bodies from the two files above).
--
-- 🚨 CREATE OR REPLACE replaces the whole proconfig: every SET below is carried forward
-- (both functions pin `search_path = public`). CREATE OR REPLACE keeps existing grants, but
-- they are restated anyway; ai_grammar_actor_can_update_uir stays service_role ONLY.

-- 1. sa_uir_detachment_ids() — both arms match user_id OR linked_user_ids.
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
    where (e.user_id = auth.uid() or auth.uid() = any (e.linked_user_ids)) and s.detachment_id is not null
    union
    select ds.detachment_id as d
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where (e.user_id = auth.uid() or auth.uid() = any (e.linked_user_ids)) and ds.position = 'Security Assistant'
  ) x
$fn$;
grant execute on function public.sa_uir_detachment_ids() to authenticated;
revoke execute on function public.sa_uir_detachment_ids() from public, anon;

-- 2. guard_uirs policies — every branch restated verbatim from 20260928100000, the (select auth.uid())
-- initplan form kept; only the store arm's `where e.user_id = (select auth.uid())` changes.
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
          where (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        )
      )
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and detachment_id is not null
        and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
      )
    )
  );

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
          where (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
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
          where (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        )
      )
      or (
        (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
        and detachment_id is not null
        and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
      )
    )
  );

-- 3. ai_grammar_actor_can_update_uir — all three joins match user_id OR linked_user_ids. Same
-- signature, `stable`, `set search_path = public` (NOT security definer, as before). Service role only.
create or replace function public.ai_grammar_actor_can_update_uir(p_actor uuid, p_store_id uuid, p_detachment_id uuid)
returns boolean
language sql
stable
set search_path = public
as $fn$
  select coalesce(
    exists (select 1 from public.profiles pa where pa.id = p_actor and pa.status = 'active')
    and (
      coalesce((select p.roles from public.profiles p where p.id = p_actor) && array['supervisor'::text, 'admin'::text], false)
      or (
        coalesce((select p.roles from public.profiles p where p.id = p_actor) @> array['sa'::text], false)
        and (
          (p_store_id is not null and exists (
            select 1 from public.sa_store_assignments sa
              join public.employees e on e.id = sa.sa_id
             where (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) and sa.store_id = p_store_id))
          or (p_detachment_id is not null and (
            exists (select 1 from public.sa_store_assignments sa2
                      join public.employees e2 on e2.id = sa2.sa_id
                      join public.stores st on st.id = sa2.store_id
                     where (e2.user_id = p_actor or p_actor = any (e2.linked_user_ids)) and st.detachment_id = p_detachment_id)
            or exists (select 1 from public.detachment_supervisors ds
                         join public.employees e3 on e3.id = ds.employee_id
                        where (e3.user_id = p_actor or p_actor = any (e3.linked_user_ids)) and ds.position = 'Security Assistant'
                          and ds.detachment_id = p_detachment_id)
          ))
        )
      )
    ),
    false)
$fn$;

revoke execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) to service_role;
