-- pending_users_count(): stop counting the seeded system actor.
--
-- The admin sidebar "Manage Users" badge always showed 1: the non-login automation actor
-- 00000000-0000-0000-0000-0000000005a5 (lib/system-actor.ts, seeded by 20260606210000) is a non-admin profile linked to no
-- employee, so the count included it. The Manage Users page already hides it from every bucket (app/dashboard/admin/users/page.tsx).
--
-- Body is the 20260604142000 definition with two changes: the system-actor predicate, and the admin check now goes through
-- public.has_admin_tier_role(p.roles) (admin, super_admin, department_manager) so the badge counts exactly what the Manage Users page
-- lists as pending/unlinked (page.tsx buckets via splitAdminAccounts -> isAdminRole). Privileges are re-stated as 20260907120000 left them:
-- service_role only (its only caller is lib/nav/nav-count.ts through the admin client).

create or replace function public.pending_users_count()
returns integer
language plpgsql security definer set search_path to 'public'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return (
    with linked as (
      select user_id::uuid as uid from public.employees where user_id is not null
      union
      select unnest(linked_user_ids) from public.employees where coalesce(array_length(linked_user_ids,1),0) > 0
    )
    select count(*)::int from public.profiles p
    where not public.has_admin_tier_role(p.roles)
      and p.id <> '00000000-0000-0000-0000-0000000005a5'::uuid
      and p.id not in (select uid from linked where uid is not null)
  );
end;
$function$;

revoke execute on function public.pending_users_count() from public, anon, authenticated;
grant execute on function public.pending_users_count() to service_role;
