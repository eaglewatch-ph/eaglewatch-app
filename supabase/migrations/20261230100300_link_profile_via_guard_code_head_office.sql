-- K (#2482): self-signup link keeps a head-office employee head-office; plus the lock and terminal-status fixes for both
-- self-signup paths.
--
-- 1. public.link_profile_via_guard_code(p_guard_code, p_composed_name), the SQL mirror of the admin link path. It restates
--    20260916102000 (the latest body) except:
--    (a) after the profile upsert the profile row is locked FOR NO KEY UPDATE (the same mode and order as link_account_to_employee and
--        delete_pending_account: profile first, then employee) and the status checks read that locked row: 'active' returns
--        already_active, and ANY other non-pending status (an inactive login, e.g. one offboarding revoked) is counted by the rate
--        limiter, then returns 'inactive' with nothing written, because reactivation is an admin's act (the app sends no admin notice
--        for it, so an offboarded user cannot flood admins);
--    (b) the employee lookup uses the FULL terminal set (dismissed, backout, resigned, awol_permanent, deceased; `backout` was missing,
--        and the offboard trigger fires only on a status change, so nothing repaired it) and ends LIMIT 1 FOR UPDATE, so the slot is
--        read on the locked row and the later UPDATE acts on what was checked;
--    (c) an account that another employee already holds returns {outcome: 'already_linked_elsewhere'};
--    (d) defaults mirror resolveLinkDefaults({..., storedType}) EXACTLY (lib/employees/link-defaults.ts): a blank position is filled
--        from the roster title ONLY when its class equals the stored employee_type (unknown titles fall back to the stored type, so
--        they are kept), else the stored-type default (guard 'Security Guard', sa 'Security Assistant', supervisor 'Supervisor',
--        office: left blank); employee_type is no longer rewritten from the position; a blank employment_type with no position is
--        'office_employee' for an office employee, else derived from the position (office titles -> office_employee);
--    (f) R1-B4 + R2-B2 (owner decisions "hold for admin", extended to every SA / supervisor on 2026-11-23): an unclaimed employee whose
--        stored type is SA or supervisor is NOT linked by self-signup (nothing written, the profile stays pending): outcome
--        'needs_admin_link'. A guard code plus a self-typed name proves nothing about the caller, and these types carry supervisor / SA
--        roles; an admin links such an employee in Manage Users (which shows and checks the roles). The email path (handle_new_user,
--        an address on the employee record) is unchanged.
--    (e) roles gain `office -> {}` (lost in 20260916102000: head office gets no operational role).
--    Self-signup still overwrites profiles.roles without preserving RBAC roles (unchanged, owner-approved).
--    LEGACY_POSITION_ALIASES ('Asst. Detachment Commander', 'Detachment Head') are mirrored when ranking roster titles.
--
-- 2. public.handle_new_user() (auth.users insert trigger; latest body 20260915180000, grants 20260916090000, trigger binding
--    20260618032100): only the employee match changes. The match select skips terminal-status employees (an offboarded employee
--    signing in with a second Google account must not get an active login) and ends LIMIT 1 FOR UPDATE; primary vs alias is chosen from
--    the user_id read on that locked row (primary taken by another account -> this account is appended as an alias; the primary is
--    never replaced), and each write is conditional on the locked state. An address that sits on MORE THAN ONE employee row (any status;
--    the email trigger grandfathers shared legacy addresses) is ambiguous: the login stays pending and nothing is written, so an
--    older on-duty row can never win over a resigned higher-code one. The alias membership test is NULL-safe (linked_user_ids may hold a
--    NULL element), and the profile is activated only when the employee row really holds this account afterwards.
--
-- CREATE OR REPLACE keeps the ACLs, but it REPLACES the whole proconfig, so SECURITY DEFINER and SET search_path are carried and the
-- grants restated. Known 40P01 exceptions are the ones in the link function header; handle_new_user surfaces one as a generic signup
-- error (the user signs in again).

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
  v_prof_status text;
  v_sim         numeric;
  v_allowed     boolean;
  v_retry       int;
  v_title       text;
  v_title_class text;
  v_new_position text;
  v_eff_position text;
  v_new_employment text;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  insert into public.profiles (id, email)
  select v_uid, coalesce((select email from auth.users where id = v_uid), '')
  on conflict (id) do nothing;

  -- profile lock FIRST (same order as the admin link / delete functions), and the active check reads the locked row
  select status into v_prof_status from public.profiles where id = v_uid for no key update;
  if v_prof_status = 'active' then
    return jsonb_build_object('outcome', 'already_active', 'employee_id', null);
  end if;
  -- every non-active caller is counted by the limiter, an inactive one included (it can still submit the form)
  select allowed, retry_after_seconds into v_allowed, v_retry
    from public.consume_rate_limit('profile_link:' || v_uid::text, 3600, 20);
  if not v_allowed then
    raise exception 'Too many account-link attempts. Please wait about % minute(s) and try again.',
      greatest(1, ceil(v_retry / 60.0))::int
      using errcode = 'P0001';
  end if;

  -- an inactive login (offboarded) never reactivates itself through self-signup; its own outcome, so the app sends no admin notice
  if v_prof_status is distinct from 'pending' then
    return jsonb_build_object('outcome', 'inactive', 'employee_id', null);
  end if;

  if coalesce(trim(p_guard_code), '') = '' then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  select id, full_name, employee_type, user_id, position, employment_type
    into v_emp_id, v_emp_name, v_emp_type, v_emp_user_id, v_emp_position, v_emp_employment
  from public.employees
  where guard_code = trim(p_guard_code)
    and status not in ('dismissed','backout','resigned','awol_permanent','deceased')
  order by start_date desc nulls last
  limit 1
  for update;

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

  -- The login already belongs to ANOTHER employee: never put it on a second one (see trg_employees_one_holder_per_account).
  if exists (select 1 from public.employees o
              where o.id <> v_emp_id and (o.user_id = v_uid or o.linked_user_ids @> array[v_uid])) then
    return jsonb_build_object('outcome', 'already_linked_elsewhere', 'employee_id', v_emp_id);
  end if;

  -- Highest-ranking detachment-roster title this person holds (pickSupervisoryTitle; legacy spellings canonicalised first).
  select t.title into v_title
  from (select case btrim(ds.position)
                 when 'Asst. Detachment Commander' then 'Assistant Detachment Commander'
                 when 'Detachment Head'            then 'Detachment Commander'
                 else btrim(ds.position)
               end as title
          from public.detachment_supervisors ds
         where ds.employee_id = v_emp_id
           and ds.position is not null
           and btrim(ds.position) <> '') t
  order by case t.title
             when 'Detachment Commander'           then 0
             when 'Assistant Detachment Commander' then 1
             when 'Supervisor'                     then 2
             when 'Supervisor Reliever'            then 3
             when 'Safety Marshal'                 then 4
             when 'CCTV'                           then 5
             when 'Security Assistant'             then 6
             else 99
           end,
           t.title
  limit 1;

  -- Class of that title (POSITION_TO_TYPE); an unknown title falls back to the stored type, i.e. it is kept (as in TS).
  v_title_class := case
                     when v_title is null then null
                     when v_title in ('Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever') then 'supervisor'
                     when v_title in ('Security Guard', 'Reliever', 'Safety Marshal', 'CCTV') then 'guard'
                     when v_title = 'Security Assistant' then 'sa'
                     when v_title in ('Administrator', 'Department Manager', 'Super Admin', 'Perf Test Fixture') then 'office'
                     else v_emp_type
                   end;

  -- The position a BLANK one is filled with: the roster title when its class equals the stored type, else the stored-type default.
  v_new_position := case
                      when v_title is not null and v_title_class = v_emp_type then v_title
                      when v_emp_type = 'guard'      then 'Security Guard'
                      when v_emp_type = 'sa'         then 'Security Assistant'
                      when v_emp_type = 'supervisor' then 'Supervisor'
                      else null
                    end;

  -- R1-B4 / R2-B2: an SA or supervisor is left for an admin (nothing written): self-signup never hands out their roles
  if v_emp_type in ('sa', 'supervisor') then
    return jsonb_build_object('outcome', 'needs_admin_link', 'employee_id', v_emp_id);
  end if;

  v_eff_position := coalesce(nullif(btrim(coalesce(v_emp_position, '')), ''), v_new_position);
  v_new_employment := case
                        when v_eff_position is not null
                          then case when v_eff_position in ('Administrator', 'Department Manager', 'Super Admin', 'Perf Test Fixture')
                                    then 'office_employee' else 'field_employee' end
                        when v_emp_type = 'office' then 'office_employee'
                        else 'field_employee'
                      end;

  update public.employees
     set user_id = v_uid,
         position = case
                      when (v_emp_position is null or btrim(v_emp_position) = '') and v_new_position is not null
                      then v_new_position
                      else position
                    end,
         employment_type = case
                             when v_emp_employment is null or btrim(v_emp_employment) = ''
                             then v_new_employment
                             else employment_type
                           end
   where id = v_emp_id;

  -- Head office gets NO operational role: their access comes from the Admin Classifications matrix.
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

revoke all on function public.link_profile_via_guard_code(text, text) from public, anon;
grant execute on function public.link_profile_via_guard_code(text, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- handle_new_user(): terminal statuses are never auto-linked; the slot is chosen on the locked row
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_email      text := LOWER(BTRIM(NEW.email));
  v_email_raw  text := LOWER(NEW.email);
  v_emp_id     uuid;
  v_emp_type   text;
  v_emp_user   uuid;
  v_roles      text[];
  v_matches    int;
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name');

  -- More than one employee row (any status) on this address: ambiguous, never auto-linked (the profile stays pending for an admin).
  -- Addresses compare as lower(btrim(...)), the identity the email uniqueness trigger uses (stored values are not rewritten).
  SELECT count(*) INTO v_matches
  FROM public.employees
  WHERE LOWER(BTRIM(email)) = v_email
     OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(BTRIM(e)) = v_email);

  -- Exactly one row carries the address: it links unless it is terminal. The row is locked so the slot below is decided on what is
  -- actually stored. The link itself matches the address exactly (lower() only, as before this change): the trimmed identity above
  -- only widens what counts as AMBIGUOUS, never which employee a new login is auto-linked to (a space-padded stored address does
  -- not auto-link, R3-B2).
  IF v_matches = 1 THEN
    SELECT id, employee_type, user_id INTO v_emp_id, v_emp_type, v_emp_user
    FROM public.employees
    WHERE (LOWER(email) = v_email_raw
           OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email_raw))
      AND status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
    LIMIT 1
    FOR UPDATE;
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
      -- First Google account for this guard -> make it the primary (only while the locked row still has none).
      UPDATE public.employees SET user_id = NEW.id WHERE id = v_emp_id AND user_id IS NULL;
    ELSIF v_emp_user <> NEW.id THEN
      -- The primary belongs to another account: this one is appended as an alias; the primary is never replaced.
      UPDATE public.employees
         SET linked_user_ids = array_append(linked_user_ids, NEW.id)
       WHERE id = v_emp_id
         AND user_id IS NOT NULL
         AND NOT COALESCE(linked_user_ids @> ARRAY[NEW.id], false);
    END IF;

    -- Activate only when the employee row really holds this account now (a conditional write above may have matched no row).
    IF EXISTS (SELECT 1 FROM public.employees
                WHERE id = v_emp_id AND (user_id = NEW.id OR COALESCE(linked_user_ids @> ARRAY[NEW.id], false))) THEN
      UPDATE public.profiles SET status = 'active', roles = v_roles WHERE id = NEW.id;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;
