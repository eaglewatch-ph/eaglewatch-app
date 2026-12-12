-- Self-serve account linking assigns the position / employment-type defaults.
--
-- `link_profile_via_guard_code` is the guard-facing half of account linking
-- (app/(auth)/profile-setup/actions.ts). Until now it set `employees.user_id`
-- and nothing else, so a guard who linked their own account kept whatever the
-- roster import left behind -- historically a blank `position` and a blank
-- `employment_type`, both of which are `required` on the employee form and both
-- of which fail validation invisibly from a collapsed tab.
--
-- Worse than the validation failure: Position is load-bearing for ROLE. The
-- employee form recomputes `employee_type` from it on every save
-- (employeeTypeFromPosition), so a supervisor whose position never got filled
-- in is one admin save away from being demoted to guard.
--
-- The rule (owner decision 2026-09-15), identical to the admin-side paths in
-- app/dashboard/admin/users/actions.ts and .../employees/actions.ts, and to
-- resolveLinkDefaults() in lib/employees/link-defaults.ts:
--   * blank position -> the person's detachment-roster title if they hold one,
--     otherwise 'Security Guard';
--   * blank employment_type -> derived from the resolved position, so an office
--     title is never filed as a field employee;
--   * a field that already has a value is NEVER overwritten by a link.
--
-- Someone covering several sites can hold several roster titles; the highest
-- rank in the command hierarchy wins. The ordering below mirrors POSITION_ORDER
-- (lib/allowance/types.ts) and pickSupervisoryTitle (lib/employees.ts) -- keep
-- the three in step.
--
-- Everything else in this function is carried forward verbatim from
-- 20260618033403_onboarding_loop_hardening.sql, including `security definer`
-- and the `set search_path = public` pin: CREATE OR REPLACE REPLACES the whole
-- proconfig array, so a SET left out here would be silently dropped.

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
  v_emp_position text;
  v_emp_employment text;
  v_sim         numeric;
  v_allowed     boolean;
  v_retry       int;
  v_title       text;
  v_new_position text;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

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

  select id, full_name, employee_type, user_id, position, employment_type
    into v_emp_id, v_emp_name, v_emp_type, v_emp_user_id, v_emp_position, v_emp_employment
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

  -- Highest-ranking detachment-roster title this person holds, if any.
  select ds.position into v_title
  from public.detachment_supervisors ds
  where ds.employee_id = v_emp_id
    and ds.position is not null
    and btrim(ds.position) <> ''
  order by case ds.position
             when 'Detachment Commander'           then 0
             when 'Assistant Detachment Commander' then 1
             when 'Supervisor'                     then 2
             when 'Supervisor Reliever'            then 3
             when 'Safety Marshal'                 then 4
             when 'CCTV'                           then 5
             when 'Security Assistant'             then 6
             else 99
           end,
           ds.position
  limit 1;

  -- Resolve the position we would store: the stored one wins, then the roster
  -- title, then the plain-guard default.
  v_new_position := coalesce(
    nullif(btrim(coalesce(v_emp_position, '')), ''),
    v_title,
    'Security Guard'
  );

  update public.employees
     set user_id = v_uid,
         position = case
                      when v_emp_position is null or btrim(v_emp_position) = ''
                      then v_new_position
                      else position
                    end,
         employment_type = case
                             when v_emp_employment is null or btrim(v_emp_employment) = ''
                             then case when v_new_position in
                                         ('Administrator', 'Department Manager', 'Super Admin')
                                       then 'office_employee'
                                       else 'field_employee' end
                             else employment_type
                           end,
         -- Keep the derived column consistent with the position we just
         -- assigned, so the row already holds what the next form save would
         -- compute instead of flipping on someone else's edit. Only touched
         -- when this link actually supplied the position.
         employee_type = case
                           when v_emp_position is null or btrim(v_emp_position) = ''
                           then case v_new_position
                                  when 'Detachment Commander'           then 'supervisor'
                                  when 'Assistant Detachment Commander' then 'supervisor'
                                  when 'Supervisor'                     then 'supervisor'
                                  when 'Supervisor Reliever'            then 'supervisor'
                                  when 'Security Assistant'             then 'sa'
                                  when 'Administrator'                  then 'office'
                                  when 'Department Manager'             then 'office'
                                  when 'Super Admin'                    then 'office'
                                  else 'guard'
                                end
                           else employee_type
                         end
   where id = v_emp_id;

  -- Roles follow the type the row now carries, not the one it had on read.
  select employee_type into v_emp_type from public.employees where id = v_emp_id;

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
