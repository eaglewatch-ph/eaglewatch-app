-- supabase/migrations/20261201100200_guard_uirs_row_scope.sql
-- SA + supervisor ROW scope for UIRs (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 3). Below the admin tier a reader sees the UIRs
-- filed at their own detachments, whoever the guard is: the role-wide `supervisor` arm and the two SA arms (assigned stores, sa_uir_detachment_ids)
-- go; the own arms stay.
--
--   1. "guard_uirs: read scoped"  = own OR P(row, Manila date of incident_date)   (P as in 20261201100100: admin tier, detachment in scope,
--      store arm ONLY when detachment_id is null (UIR store_id is the guard's home store), coverage window of the viewer). Covering supervisors READ.
--   2. "guard_uirs: update"       = the same minus the coverage arm (owner decision 2026-11-14: coverers read, they do not edit; keeps the
--      service-role actor twin date-free). The own `for_revision` / `pending` arms are verbatim.
--   3. ai_grammar_actor_can_update_uir(p_actor, p_store_id, p_detachment_id) = the UPDATE predicate for an explicit actor (service_role only;
--      signature, SETs and grants unchanged; the actor_scope_* twins from 20261201100000 are the single source of the scope).
--   4. ai_grammar_viewer_reads_all('uir') = active admin tier, exactly the new read-all arm of the policy (the admin-tier-ok copy of the old
--      supervisor/admin arm is gone). scripts/lib/ai-grammar-read-all-invariant.mjs pins the new policy text + helper body in the same commit.
--
-- UIR compliance numbers can move in both directions for an SA (attendance `not exists` / NS `exists` are keyed by guard across sites): see the
-- fallback-guard-day pin in supabase/tests/rls_guard_uirs_row_scope.test.sql.
--
-- ROLLBACK (the previous text, run before migration 2's rollback; 20261008150100 verbatim):
--   -- 2. guard_uirs policies — every branch restated verbatim from 20260928100000, the (select auth.uid())
--   -- initplan form kept; only the store arm's `where e.user_id = (select auth.uid())` changes.
--   drop policy if exists "guard_uirs: read scoped" on public.guard_uirs;
--   create policy "guard_uirs: read scoped" on public.guard_uirs
--     as permissive for select to authenticated
--     using (
--       (select public.is_active_user()) and (
--         submitted_by = (select auth.uid())
--         or (select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[]
--         or (
--           (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
--           and store_id is not null
--           and store_id in (
--             select sa.store_id from public.sa_store_assignments sa
--             join public.employees e on e.id = sa.sa_id
--             where (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
--           )
--         )
--         or (
--           (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
--           and detachment_id is not null
--           and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
--         )
--       )
--     );
--
--   drop policy if exists "guard_uirs: update" on public.guard_uirs;
--   create policy "guard_uirs: update" on public.guard_uirs
--     as permissive for update to authenticated
--     using (
--       (select public.is_active_user()) and (
--         ((submitted_by = (select auth.uid())) and (review_status = 'for_revision'::text))
--         or ((select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[])
--         or (
--           (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
--           and store_id is not null
--           and store_id in (
--             select sa.store_id from public.sa_store_assignments sa
--             join public.employees e on e.id = sa.sa_id
--             where (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
--           )
--         )
--         or (
--           (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
--           and detachment_id is not null
--           and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
--         )
--       )
--     )
--     with check (
--       (select public.is_active_user()) and (
--         ((submitted_by = (select auth.uid())) and (review_status = 'pending'::text))
--         or ((select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[])
--         or (
--           (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
--           and store_id is not null
--           and store_id in (
--             select sa.store_id from public.sa_store_assignments sa
--             join public.employees e on e.id = sa.sa_id
--             where (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
--           )
--         )
--         or (
--           (select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[]
--           and detachment_id is not null
--           and detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[])
--         )
--       )
--     );
--
--   create or replace function public.ai_grammar_actor_can_update_uir(p_actor uuid, p_store_id uuid, p_detachment_id uuid)
--   returns boolean
--   language sql
--   stable
--   set search_path = public
--   as $fn$
--     select coalesce(
--       exists (select 1 from public.profiles pa where pa.id = p_actor and pa.status = 'active')
--       and (
--         coalesce((select p.roles from public.profiles p where p.id = p_actor) && array['supervisor'::text, 'admin'::text], false)
--         or (
--           coalesce((select p.roles from public.profiles p where p.id = p_actor) @> array['sa'::text], false)
--           and (
--             (p_store_id is not null and exists (
--               select 1 from public.sa_store_assignments sa
--                 join public.employees e on e.id = sa.sa_id
--                where (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) and sa.store_id = p_store_id))
--             or (p_detachment_id is not null and (
--               exists (select 1 from public.sa_store_assignments sa2
--                         join public.employees e2 on e2.id = sa2.sa_id
--                         join public.stores st on st.id = sa2.store_id
--                        where (e2.user_id = p_actor or p_actor = any (e2.linked_user_ids)) and st.detachment_id = p_detachment_id)
--               or exists (select 1 from public.detachment_supervisors ds
--                            join public.employees e3 on e3.id = ds.employee_id
--                           where (e3.user_id = p_actor or p_actor = any (e3.linked_user_ids)) and ds.position = 'Security Assistant'
--                             and ds.detachment_id = p_detachment_id)
--             ))
--           )
--         )
--       ),
--       false)
--   $fn$;
--
--   revoke execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) from public, anon, authenticated;
--   grant execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) to service_role;
--   -- ai_grammar_viewer_reads_all (20261106100000, previous body):
--   create or replace function public.ai_grammar_viewer_reads_all(p_kind text)
--   returns boolean language sql stable security invoker set search_path = ''
--   as $fn$
--     select coalesce(
--       case p_kind
--         when 'uir' then
--           (select public.is_active_user())
--           and (select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[]
--         when 'ci' then
--           (select public.is_active_user()) and (select public.is_admin_tier())
--         else false
--       end,
--       false)
--   $fn$;

-- 1. read
drop policy if exists "guard_uirs: read scoped" on public.guard_uirs;
create policy "guard_uirs: read scoped" on public.guard_uirs
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      submitted_by = (select auth.uid())
      or (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and (incident_date at time zone 'Asia/Manila')::date between w.f and w.u
        )
      )
    )
  );

-- 2. update (no coverage arm)
drop policy if exists "guard_uirs: update" on public.guard_uirs;
create policy "guard_uirs: update" on public.guard_uirs
  as permissive for update to authenticated
  using (
    (select public.is_active_user()) and (
      ((submitted_by = (select auth.uid())) and (review_status = 'for_revision'::text))
      or (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
    )
  )
  with check (
    (select public.is_active_user()) and (
      ((submitted_by = (select auth.uid())) and (review_status = 'pending'::text))
      or (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
    )
  );

-- 3. grammar apply/reject actor check, same matrix as the UPDATE policy (admin tier, scope, null-detachment store arm). The actor twins check
-- that p_actor is active with a sa/supervisor role; the admin arm checks p_actor is active itself.
create or replace function public.ai_grammar_actor_can_update_uir(p_actor uuid, p_store_id uuid, p_detachment_id uuid)
returns boolean
language sql
stable
set search_path = public
as $fn$
  select coalesce(
    exists (select 1 from public.profiles pa where pa.id = p_actor and pa.status = 'active')
    and (
      public.has_admin_tier_role((select p.roles from public.profiles p where p.id = p_actor))
      or p_detachment_id = any (public.actor_scope_detachment_ids(p_actor))
      or (p_detachment_id is null and p_store_id = any (public.actor_scope_store_ids(p_actor)))
    ),
    false)
$fn$;
revoke execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) to service_role;

-- 4. read-all helper: the 'uir' arm is now the admin tier, like 'ci'
create or replace function public.ai_grammar_viewer_reads_all(p_kind text)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $fn$
  select coalesce(
    case p_kind
      when 'uir' then
        (select public.is_active_user()) and (select public.is_admin_tier())
      when 'ci' then
        (select public.is_active_user()) and (select public.is_admin_tier())
      else false
    end,
    false)
$fn$;
revoke execute on function public.ai_grammar_viewer_reads_all(text) from public, anon;
grant execute on function public.ai_grammar_viewer_reads_all(text) to authenticated, service_role;
