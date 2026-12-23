-- 7th-Day Duty notices: seven_day_user_can_read(user, detachment, work date) now honours DATED COVERAGE, the same way the duty read policy does.
-- Before: the helper judged a non-admin login by permanent site scope only (actor_scope_detachment_ids) and ignored p_work_date, so an SA who lost the permanent
-- assignment but holds valid, non-revoked coverage for that work date could READ the day (the "seven_day_duties: read" policy admits that coverage window)
-- yet was never told about its decision. Now a non-admin login with the sa / supervisor role also reads a day when a non-revoked dar_supervisor_coverage window of
-- theirs at that detachment contains the work date: the same table, the same revoked_at is null test, the same inclusive date window with an open end read as
-- infinity, the same account match (employees.user_id or linked_user_ids) and the same sa / supervisor role gate as viewer_coverage_window_detachments / _froms / _untils.
-- The admin-tier arm is unchanged (an admin tier is judged by the reports-sa view right alone, exactly as the policy does), so the helper is still never looser than RLS.
-- Everything else is as in 20270227100000: SQL, STABLE, SECURITY DEFINER, search_path = '', revoked from public / anon / authenticated, granted to service_role.
--
-- ROLLBACK: re-apply the helper body of 20270227100000_seven_day_duty_delivery.sql (create or replace; same signature, SET and grants).

create or replace function public.seven_day_user_can_read(p_user uuid, p_detachment_id uuid, p_work_date date)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(
    (select case when public.has_admin_tier_role(p.roles) then public.doc201_admin_can_view_section(p.id, 'reports-sa')
                 else p_detachment_id = any (public.actor_scope_detachment_ids(p.id))
                      or (coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[]
                          and exists (select 1
                                        from public.dar_supervisor_coverage c
                                        join public.employees e on e.id = c.covering_employee_id
                                       where c.detachment_id = p_detachment_id
                                         and c.revoked_at is null
                                         and p_work_date between c.covering_from and coalesce(c.covering_until, 'infinity'::date)
                                         and (p.id = e.user_id or p.id = any (e.linked_user_ids))))
            end
       from public.profiles p where p.id = p_user and p.status = 'active'), false)
$fn$;
revoke all on function public.seven_day_user_can_read(uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.seven_day_user_can_read(uuid, uuid, date) to service_role;
