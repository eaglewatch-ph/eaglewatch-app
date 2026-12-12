-- supabase/migrations/20261201100400_roster_dtr_today.sql
-- Roster "today's time record" status under the row scope (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 5). The supervisors-portal roster
-- read dtr_entries.status for today through the session client, joined to the guard's HOME detachment. Under the row-scoped dtr_entries policy
-- (migration 2) a home-site supervisor no longer sees a record filed at ANOTHER site, so a borrowed / relieved guard would show as "no record yet".
-- Owner decision 2026-11-14 (cross-site totals only): the roster still shows THAT a home guard has a time record today elsewhere, status only.
--
-- public.roster_dtr_today(p_detachment_ids uuid[]) returns (guard_id, status): today's (Asia/Manila) dtr_entries.status of the guards whose
-- employees.detachment_id is in the list, the list intersected with the caller's viewer_scope_detachment_ids() (admin tier: the list as given).
-- NO detachment, time or hour columns leave the function. STABLE SECURITY DEFINER, search_path = '', active-user checked (an inactive caller,
-- or an account that is neither admin tier nor sa/supervisor, gets nothing); the scope is read once per statement (InitPlan), not per row.
--
-- ROLLBACK (nothing existed before; run after the app change is reverted):
--   drop function if exists public.roster_dtr_today(uuid[]);

create or replace function public.roster_dtr_today(p_detachment_ids uuid[])
returns table (guard_id uuid, status text)
language sql stable security definer set search_path = ''
as $fn$
  select d.guard_id, d.status
    from public.employees e
    join public.dtr_entries d on d.guard_id = e.id
   where (select public.is_active_user())
     and e.detachment_id = any (
           case when (select public.is_admin_tier())
                then p_detachment_ids
                else (select array_agg(x) from unnest(p_detachment_ids) x
                       where x = any ((select public.viewer_scope_detachment_ids())::uuid[]))
           end)
     and d.work_date = (now() at time zone 'Asia/Manila')::date
$fn$;
revoke execute on function public.roster_dtr_today(uuid[]) from public, anon;
grant execute on function public.roster_dtr_today(uuid[]) to authenticated, service_role;
