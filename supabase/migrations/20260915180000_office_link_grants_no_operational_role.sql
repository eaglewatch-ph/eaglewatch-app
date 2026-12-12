-- Office staff stop receiving the operational `guard` role at link time.
--
-- Three code paths compute the default roles for a newly-linked account, and
-- all three ended their CASE with a bare `guard` fallback — so an employee row
-- whose employee_type is 'office' (Administrator / Department Manager / Super
-- Admin) handed its account the guard role, putting head-office staff in the
-- guard portal and inside every guard-facing `roles @> ARRAY['guard']` read.
-- Admin powers never came from here (they come from the Admin Classifications
-- matrix), so the role was pure noise.
--
--   1. lib/roles.ts:computeRolesForEmployeeType  (TS, this PR)
--   2. public.handle_new_user()                  (below) — matches a brand-new
--      auth user to an employee by EMAIL on INSERT into auth.users
--   3. public.link_profile_via_guard_code()      (below) — self-service link
--
-- Both functions are restated with CREATE OR REPLACE rather than DROP+CREATE so
-- their existing ACLs survive untouched (a DROP+CREATE re-grants the default
-- ACL, which is how `anon` gets handed EXECUTE on a SECURITY DEFINER function).
-- Every `SET` is carried forward verbatim: CREATE OR REPLACE REPLACES the whole
-- proconfig array, so an omitted `SET search_path` is silently dropped.
--
-- Deliberately NOT a data repair. One live account (an Administrator) carries a
-- stray `guard` alongside `admin`; revoking a role from a live account is an
-- owner decision, not a migration's.

-- ---------------------------------------------------------------------------
-- 1. handle_new_user() — email-matched auto-link on signup
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_email      text := LOWER(NEW.email);
  v_emp_id     uuid;
  v_emp_type   text;
  v_emp_user   uuid;
  v_roles      text[];
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name');

  -- Highest numeric guard_code wins (re-hires get larger codes).
  SELECT id, employee_type, user_id INTO v_emp_id, v_emp_type, v_emp_user
  FROM public.employees
  WHERE (LOWER(email) = v_email
         OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email))
    AND guard_code ~ '^[0-9]+$'
  ORDER BY (guard_code)::int DESC
  LIMIT 1;

  IF v_emp_id IS NULL THEN
    SELECT id, employee_type, user_id INTO v_emp_id, v_emp_type, v_emp_user
    FROM public.employees
    WHERE LOWER(email) = v_email
       OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email)
    LIMIT 1;
  END IF;

  IF v_emp_id IS NOT NULL THEN
    -- Head office gets NO operational role: their access is granted entirely
    -- through the Admin Classifications matrix. An office account that has not
    -- been given an admin role yet lands on /dashboard/notifications
    -- (roleHomePath's fallback) rather than the guard portal.
    v_roles := CASE v_emp_type
      WHEN 'sa'         THEN ARRAY['guard','supervisor','sa']
      WHEN 'supervisor' THEN ARRAY['guard','supervisor']
      WHEN 'office'     THEN ARRAY[]::text[]
      ELSE                   ARRAY['guard']
    END;

    IF v_emp_user IS NULL THEN
      -- First Google account for this guard → make it the primary.
      UPDATE public.employees SET user_id = NEW.id WHERE id = v_emp_id;
    ELSIF v_emp_user <> NEW.id THEN
      -- Already has a primary; record this auth user as an alias.
      UPDATE public.employees
         SET linked_user_ids = array_append(linked_user_ids, NEW.id)
       WHERE id = v_emp_id
         AND NOT (NEW.id = ANY(linked_user_ids));
    END IF;

    UPDATE public.profiles SET status = 'active', roles = v_roles WHERE id = NEW.id;
  END IF;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 2. link_profile_via_guard_code() — self-service link by guard code
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.link_profile_via_guard_code(p_guard_code text, p_composed_name text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  select employee_type into v_emp_type from public.employees where id = v_emp_id;

  -- See handle_new_user above: 'office' takes no operational role.
  update public.profiles
     set status = 'active',
         roles = case v_emp_type
                   when 'sa'         then array['guard','supervisor','sa']
                   when 'supervisor' then array['guard','supervisor']
                   when 'office'     then array[]::text[]
                   else                   array['guard']
                 end
   where id = v_uid;

  return jsonb_build_object('outcome', 'linked', 'employee_id', v_emp_id);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 3. Restate the EXECUTE ACL for the self-service link RPC.
-- ---------------------------------------------------------------------------
-- CREATE OR REPLACE preserves the existing ACL, so this changes nothing on a
-- live database — it is here so the migration is self-contained on a from-zero
-- replay (and so `lint:definer-grants` can see that a SECURITY DEFINER function
-- restated in this file is not left open to the anon key in the browser
-- bundle). `authenticated` is load-bearing: the profile-setup page calls this
-- RPC as the signed-in user, and the body reads auth.uid().
REVOKE EXECUTE ON FUNCTION public.link_profile_via_guard_code(text, text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.link_profile_via_guard_code(text, text) TO authenticated, service_role;

-- handle_new_user() is deliberately NOT re-granted here: it is a trigger
-- function fired by the auth service, its ACL predates this migration, and
-- narrowing it belongs to the definer-grant lockdown sweep, not to a role-rule
-- change. CREATE OR REPLACE above left it exactly as it was.
