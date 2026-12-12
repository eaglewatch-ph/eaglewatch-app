-- Defense-in-depth for the 2026-06-18 onboarding-loop incident (missing
-- on_auth_user_created trigger -> no profiles row -> /profile-setup looped).
-- The trigger is restored separately (20260618032100); this makes the
-- onboarding RPCs self-heal so a missing profiles row can never again strand a
-- user silently, and adds an admin-gated RPC that powers a dashboard anomaly for
-- orphaned accounts. Applied to live prod 2026-06-18 (version 20260618033403).

-- 1. submit_profile_setup: UPSERT instead of UPDATE. If the profiles row is
--    missing for any reason, recreate it (email pulled from auth.users) rather
--    than silently writing 0 rows. On conflict, only the form fields +
--    profile_form_submitted_at are touched (email/full_name/status/roles kept).
create or replace function public.submit_profile_setup(
  p_guard_code     text,
  p_first_name     text,
  p_middle_name    text,
  p_last_name      text,
  p_suffix         text,
  p_contact_number text
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_email text;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  select email into v_email from auth.users where id = v_uid;

  insert into public.profiles (
    id, email, guard_code_input, first_name, middle_name, last_name, suffix,
    contact_number, profile_form_submitted_at
  ) values (
    v_uid, coalesce(v_email, ''),
    nullif(trim(p_guard_code), ''),
    nullif(trim(p_first_name), ''),
    nullif(trim(p_middle_name), ''),
    nullif(trim(p_last_name), ''),
    nullif(trim(p_suffix), ''),
    nullif(trim(p_contact_number), ''),
    now()
  )
  on conflict (id) do update set
    guard_code_input          = excluded.guard_code_input,
    first_name                = excluded.first_name,
    middle_name               = excluded.middle_name,
    last_name                 = excluded.last_name,
    suffix                    = excluded.suffix,
    contact_number            = excluded.contact_number,
    profile_form_submitted_at = excluded.profile_form_submitted_at;
end;
$$;
revoke all on function public.submit_profile_setup(text, text, text, text, text, text) from public, anon;
grant  execute on function public.submit_profile_setup(text, text, text, text, text, text) to authenticated, service_role;

-- 2. link_profile_via_guard_code: ensure a profiles row exists before the
--    activation UPDATE (the only change vs 20260604150500). Without this, a
--    missing row made the activation a no-op while the fn still returned
--    'linked' -> the action redirected to /dashboard and middleware bounced the
--    user back to /profile-setup. Body otherwise identical.
create or replace function public.link_profile_via_guard_code(
  p_guard_code    text,
  p_composed_name text
) returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_emp_id      uuid;
  v_emp_name    text;
  v_emp_type    text;
  v_emp_user_id uuid;
  v_sim         numeric;
  v_allowed     boolean;
  v_retry       int;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- Self-heal: guarantee a profiles row exists for this caller. The signup
  -- trigger (on_auth_user_created) normally creates it; if it is ever missing
  -- (e.g. the trigger was dropped by a region-migration restore), the
  -- activation UPDATE below would affect 0 rows yet still report 'linked',
  -- stranding the user. Insert a minimal pending row if absent.
  insert into public.profiles (id, email)
  select v_uid, coalesce((select email from auth.users where id = v_uid), '')
  on conflict (id) do nothing;

  if exists (select 1 from public.profiles where id = v_uid and status = 'active') then
    return jsonb_build_object('outcome', 'already_active', 'employee_id', null);
  end if;

  select allowed, retry_after_seconds into v_allowed, v_retry
    from public.consume_rate_limit('profile_link:' || v_uid::text, 3600, 20);
  if not v_allowed then
    raise exception 'Too many account-link attempts. Please wait about % minute(s) and try again.',
      greatest(1, ceil(v_retry / 60.0))::int
      using errcode = 'P0001';
  end if;

  if coalesce(trim(p_guard_code), '') = '' then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  select id, full_name, employee_type, user_id
    into v_emp_id, v_emp_name, v_emp_type, v_emp_user_id
  from public.employees
  where guard_code = trim(p_guard_code)
    and status not in ('dismissed','resigned','awol_permanent','deceased')
  order by start_date desc nulls last
  limit 1;

  if v_emp_id is null then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  v_sim := public.name_jaccard_similarity(v_emp_name, p_composed_name);
  if v_sim < 0.5 then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  if v_emp_user_id is not null and v_emp_user_id <> v_uid then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  update public.employees set user_id = v_uid where id = v_emp_id;
  update public.profiles
     set status = 'active',
         roles = case v_emp_type
                   when 'sa'         then array['guard','supervisor','sa']
                   when 'supervisor' then array['guard','supervisor']
                   else                   array['guard']
                 end
   where id = v_uid;

  return jsonb_build_object('outcome', 'linked', 'employee_id', v_emp_id);
end;
$$;
revoke all on function public.link_profile_via_guard_code(text, text) from public, anon;
grant execute on function public.link_profile_via_guard_code(text, text) to authenticated, service_role;

-- 3. admin_orphaned_auth_users: list auth users that have no profiles row.
--    Reads auth.users (not PostgREST-exposed), so SECURITY DEFINER + an internal
--    is_admin() gate -> non-admins (and guards calling /rest/v1/rpc directly)
--    get zero rows, never an enumeration of auth emails. Powers the
--    'orphaned-accounts' dashboard anomaly.
create or replace function public.admin_orphaned_auth_users()
returns table (id uuid, email text, created_at timestamptz)
language sql stable security definer
set search_path = public, extensions, pg_temp
as $$
  select u.id, u.email, u.created_at
  from auth.users u
  left join public.profiles p on p.id = u.id
  where p.id is null
    and public.is_admin()
  order by u.created_at desc
  limit 200;
$$;
revoke all on function public.admin_orphaned_auth_users() from public, anon;
grant execute on function public.admin_orphaned_auth_users() to authenticated, service_role;
