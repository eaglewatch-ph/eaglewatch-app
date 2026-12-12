-- A pending sign-up may correct its details, so the database steps agree on which details count (R1-B1 = #2655, R1-B2, R1-B3, R2-F1, R3-B2,
-- R3-B3, R3-F1, R4-B4, R4-B5, R5-B2). Functions are restated from their LATEST bodies; only the marked lines change.
--
-- 1. submit_profile_setup (latest 20260618033403): the conflict UPDATE runs only while the caller's profile is 'pending' (an active or
--    deactivated login cannot rewrite its self-reported fields or bump profile_form_submitted_at); it now RETURNS the stamp it wrote
--    (NULL when nothing was written), so the next step can be bound to exactly that save. The return type changes, hence DROP + CREATE
--    (DO-wrapped: a top-level DROP stalls the MCP auto-apply on a confirmation). R3-B3: a blank guard code, first name, last name or contact
--    number is refused in the database (the rule of app/(auth)/profile-setup/actions.ts), so no incomplete save ever gets a stamp.
--    R4-B5 / R5-B2: "blank" means empty or whitespace-only in the JavaScript trim() sense (tab, newline, no-break space, U+2028, U+FEFF ...),
--    not just spaces and not the regex \S class (which matches U+FEFF): one explicit class (v_blank, built with chr() so the file has no
--    unicode-escape text), used for all four fields in both functions.
--    R2-B1 / R3-B3: an optional 7th parameter p_expected_stamp (text, DEFAULT NULL) is compared with the stored stamp under the profile row lock
--    (or, for a first save with no row yet, which a row lock cannot serialize, under a per-user advisory transaction lock) before
--    anything is written: NULL / absent = not checked (the 6-argument call of the app deployed before this PR keeps working), '' = expect no
--    stamp yet (a first sign-up), otherwise a timestamp text. A pending profile whose stamp differs gets RAISE 'details_changed' (P0001) and
--    nothing is written; a deactivated or active profile still gets NULL back without a signal.
-- 2. link_profile_for_setup(p_expected_stamp) (NEW): the profile-setup action's link step. Under the profile row lock it compares the stamp
--    the save returned with the stored one; a different (or missing) stamp means a later correction was saved in between, or nothing was
--    saved: it returns {outcome: 'stale_details'} and links nothing. Otherwise (R3-B2) it takes the guard code and name from the SAVED
--    profile, never from the caller, composes the name like composeProfileName (lib/auth-link.ts) and calls link_profile_via_guard_code.
--    R4-B4: it also returns 'stale_details' (links nothing) when the stamped profile lacks a guard code, first name, last name or contact
--    number (a row saved before the stricter save check).
-- 3. link_profile_via_guard_code (20261230100300) is unchanged here and stays callable as on main; a later PR closes it.
-- 4. link_account_to_employee (latest 20261230100100): optional p_expect key 'profile_form_submitted_at' (string or null), compared with the
--    locked profile's stamp like the other expect keys: a difference returns status 'changed' / detail 'profile_form_submitted_at'.
--    Absent = not checked (older callers).
--
-- DO-wrapped: a top-level DROP raises a confirmation that never reaches the owner when the migration is auto-applied.
DO $$ BEGIN
  DROP FUNCTION IF EXISTS public.submit_profile_setup(text, text, text, text, text, text);
  DROP FUNCTION IF EXISTS public.submit_profile_setup(text, text, text, text, text, text, text);
END $$;
create function public.submit_profile_setup(
  p_guard_code     text,
  p_first_name     text,
  p_middle_name    text,
  p_last_name      text,
  p_suffix         text,
  p_contact_number text,
  p_expected_stamp text default null
) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_email text;
  v_stamp timestamptz;
  v_cur_stamp  timestamptz;
  v_cur_status text;
  -- JavaScript trim() whitespace (WhiteSpace + LineTerminator): TAB LF VT FF CR SP, NBSP, U+1680, U+2000-200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF
  v_blank constant text := '^[' || E'\t\n\f\r ' || chr(11) || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233)
                           || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']*$';
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- the action's rule (profile-setup/actions.ts): an incomplete submission gets no row and no stamp
  if p_guard_code is null or p_guard_code ~ v_blank or p_first_name is null or p_first_name ~ v_blank
     or p_last_name is null or p_last_name ~ v_blank or p_contact_number is null or p_contact_number ~ v_blank then
    raise exception 'Guard code, first name, last name, and contact number are required.';
  end if;

  select email into v_email from auth.users where id = v_uid;

  -- R2-B1: lock the caller's row, then compare the stamp the form was rendered with. Two overlapping saves serialize here, so the later one
  -- sees the earlier one's stamp and writes nothing. R3-B3: with no row yet there is nothing to lock, so serialize per user first (the lock is
  -- released at commit, after the insert): the second first-save then finds the first one's row and stamp. Chosen over a WHERE on the conflict
  -- update because one comparison site stays, and no zero-row case has to be told apart from a deactivated login.
  perform pg_advisory_xact_lock(hashtext('submit_profile_setup:' || v_uid::text));
  select status, profile_form_submitted_at into v_cur_status, v_cur_stamp from public.profiles where id = v_uid for update;
  if p_expected_stamp is not null and (not found or v_cur_status = 'pending')
     and v_cur_stamp is distinct from nullif(p_expected_stamp, '')::timestamptz then
    raise exception 'details_changed' using errcode = 'P0001';
  end if;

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
    profile_form_submitted_at = excluded.profile_form_submitted_at
  where public.profiles.status = 'pending'
  returning profile_form_submitted_at into v_stamp;

  return v_stamp;
end;
$$;
revoke all on function public.submit_profile_setup(text, text, text, text, text, text, text) from public, anon;
grant  execute on function public.submit_profile_setup(text, text, text, text, text, text, text) to authenticated, service_role;

create function public.link_profile_for_setup(p_expected_stamp timestamptz)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := (select auth.uid());
  v_stamp  timestamptz;
  v_code   text;
  v_first  text;
  v_middle text;
  v_last   text;
  v_suffix text;
  v_contact text;
  v_blank  constant text := '^[' || E'\t\n\f\r ' || chr(11) || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233)
                            || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']*$';
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- the profile lock (same mode as link_profile_via_guard_code, which takes it again below): no later save can land between this check
  -- and the link; a later save that already landed has a newer stamp
  select profile_form_submitted_at, guard_code_input, first_name, middle_name, last_name, suffix, contact_number
    into v_stamp, v_code, v_first, v_middle, v_last, v_suffix, v_contact
    from public.profiles where id = v_uid for no key update;
  -- R4-B4: a row stamped before the stricter save check may lack a required field: it is not a complete submission
  if p_expected_stamp is null or v_stamp is distinct from p_expected_stamp
     or v_code is null or v_code ~ v_blank or v_first is null or v_first ~ v_blank
     or v_last is null or v_last ~ v_blank or v_contact is null or v_contact ~ v_blank then
    return jsonb_build_object('outcome', 'stale_details', 'employee_id', null);
  end if;

  -- the claim is the one the stamped save stored, composed like composeProfileName: "Last Suffix, First Middle", blanks dropped
  return public.link_profile_via_guard_code(
    v_code,
    concat_ws(', ',
      nullif(concat_ws(' ', nullif(trim(v_last), ''), nullif(trim(v_suffix), '')), ''),
      nullif(concat_ws(' ', nullif(trim(v_first), ''), nullif(trim(v_middle), '')), '')));
end;
$$;
revoke all on function public.link_profile_for_setup(timestamptz) from public, anon;
grant  execute on function public.link_profile_for_setup(timestamptz) to authenticated, service_role;


CREATE OR REPLACE FUNCTION public.link_account_to_employee(
  p_actor_id    uuid,
  p_account_id  uuid,
  p_employee_id uuid,
  p_slot        text,
  p_new_roles   text[],
  p_patch       jsonb,
  p_expect      jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_system    CONSTANT uuid   := '00000000-0000-0000-0000-0000000005a5';   -- SYSTEM_ACTOR_ID (replay-ok: a fixed, seeded reserved id)
  c_terminal  CONSTANT text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased'];
  c_uuid_re   CONSTANT text   := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_a_status  text;
  v_a_roles   text[];
  v_c_status  text;
  v_c_roles   text[];
  v_c_stamp   timestamptz;
  v_exp_stamp timestamptz;
  v_pr        record;
  v_t         public.employees%ROWTYPE;
  v_have_actor boolean := false;
  v_have_acct  boolean := false;
  v_k         text;
  v_el        jsonb;
  v_holders   uuid[];
  v_add       text;
  v_on_target boolean;
  v_changed   text;
  v_moved     uuid[] := ARRAY[]::uuid[];
  v_ids       uuid[];
  v_n         int;
  v_exp_roles text[];
  v_exp_linked uuid[];
  v_exp_holders uuid[];
  v_exp_user  uuid;
  v_patch_keys CONSTANT text[] := ARRAY['first_name','middle_name','last_name','suffix','contact_number','position','employment_type','add_email'];
  v_req_keys  CONSTANT text[] := ARRAY['profile_status','profile_roles','employee_status','employee_type','position','user_id','linked_user_ids','holder_ids','guard_code'];
BEGIN
  -- ---- 0. validate the arguments (no locks yet) -------------------------------------------------------------------------------
  IF p_actor_id IS NULL OR p_account_id IS NULL OR p_employee_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
  IF p_account_id = c_system THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL, 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'link_isolation';
  END IF;
  IF p_slot IS NULL OR p_slot NOT IN ('primary', 'alias') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_slot_invalid';
  END IF;
  IF p_new_roles IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_roles_invalid';
  END IF;

  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_patch_invalid';
  END IF;
  FOR v_k, v_el IN SELECT key, value FROM jsonb_each(p_patch) LOOP
    IF NOT (v_k = ANY(v_patch_keys)) OR jsonb_typeof(v_el) NOT IN ('string', 'null') THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_patch_invalid';
    END IF;
  END LOOP;

  IF p_expect IS NULL OR jsonb_typeof(p_expect) <> 'object' OR NOT (p_expect ?& v_req_keys) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
  -- string keys; nullable string keys; string arrays; uuid arrays; user_id uuid-or-null
  FOREACH v_k IN ARRAY ARRAY['profile_status','employee_status','employee_type'] LOOP
    IF jsonb_typeof(p_expect -> v_k) <> 'string' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
    END IF;
  END LOOP;
  FOREACH v_k IN ARRAY ARRAY['position','guard_code','full_name','employment_type'] LOOP
    IF p_expect ? v_k AND jsonb_typeof(p_expect -> v_k) NOT IN ('string', 'null') THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
    END IF;
  END LOOP;
  -- OPTIONAL: the profile's profile_form_submitted_at as the admin saw it (string or null); absent = not checked
  IF p_expect ? 'profile_form_submitted_at' THEN
    IF jsonb_typeof(p_expect -> 'profile_form_submitted_at') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
    END IF;
    BEGIN
      v_exp_stamp := (p_expect ->> 'profile_form_submitted_at')::timestamptz;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
    END;
  END IF;
  IF jsonb_typeof(p_expect -> 'user_id') NOT IN ('string', 'null')
     OR (jsonb_typeof(p_expect -> 'user_id') = 'string' AND (p_expect ->> 'user_id') !~ c_uuid_re) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
  IF jsonb_typeof(p_expect -> 'profile_roles') <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
  FOR v_el IN SELECT value FROM jsonb_array_elements(p_expect -> 'profile_roles') LOOP
    IF jsonb_typeof(v_el) <> 'string' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
    END IF;
  END LOOP;
  FOREACH v_k IN ARRAY ARRAY['linked_user_ids','holder_ids'] LOOP
    IF jsonb_typeof(p_expect -> v_k) <> 'array' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
    END IF;
    FOR v_el IN SELECT value FROM jsonb_array_elements(p_expect -> v_k) LOOP
      IF jsonb_typeof(v_el) <> 'string' OR (v_el #>> '{}') !~ c_uuid_re THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
      END IF;
    END LOOP;
  END LOOP;

  v_exp_roles   := ARRAY(SELECT jsonb_array_elements_text(p_expect -> 'profile_roles') ORDER BY 1);
  v_exp_linked  := ARRAY(SELECT (jsonb_array_elements_text(p_expect -> 'linked_user_ids'))::uuid ORDER BY 1);
  v_exp_holders := ARRAY(SELECT (jsonb_array_elements_text(p_expect -> 'holder_ids'))::uuid ORDER BY 1);
  v_exp_user    := NULLIF(p_expect ->> 'user_id', '')::uuid;

  -- ---- 1. lock the actor's and the account's profiles together, in id order ---------------------------------------------------
  FOR v_pr IN
    SELECT id, status, roles, profile_form_submitted_at FROM public.profiles WHERE id IN (p_actor_id, p_account_id) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id   THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_have_actor := true; END IF;
    IF v_pr.id = p_account_id THEN v_c_status := v_pr.status; v_c_roles := v_pr.roles; v_c_stamp := v_pr.profile_form_submitted_at; v_have_acct  := true; END IF;
  END LOOP;

  IF NOT v_have_actor OR v_a_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_a_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL, 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;
  IF NOT v_have_acct THEN
    RETURN jsonb_build_object('status', 'not_found', 'detail', 'profile', 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;
  IF NOT (v_a_roles @> ARRAY['super_admin']::text[]) AND COALESCE(public.has_admin_tier_role(v_c_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL, 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;
  -- audit triggers record the admin, not NULL (transaction-local)
  PERFORM set_config('request.jwt.claims',
                     jsonb_build_object('sub', p_actor_id, 'role', 'service_role')::text, true);

  -- ---- 2. lock the target and every holder, by id; re-read the holders in a fresh statement -----------------------------------
  PERFORM 1 FROM public.employees
   WHERE id = p_employee_id OR user_id = p_account_id OR linked_user_ids @> ARRAY[p_account_id]
   ORDER BY id FOR UPDATE;
  SELECT COALESCE(array_agg(id ORDER BY id), ARRAY[]::uuid[]) INTO v_holders
    FROM public.employees WHERE user_id = p_account_id OR linked_user_ids @> ARRAY[p_account_id];
  PERFORM 1 FROM public.employees WHERE id = ANY(v_holders) ORDER BY id FOR UPDATE;

  SELECT * INTO v_t FROM public.employees WHERE id = p_employee_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found', 'detail', 'employee', 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;

  -- ---- 3. decisions, first hit wins, nothing written --------------------------------------------------------------------------
  IF v_t.user_id = p_account_id OR v_t.linked_user_ids @> ARRAY[p_account_id] THEN
    RETURN jsonb_build_object('status', 'already_linked', 'detail', NULL, 'employee_status', v_t.status, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;
  IF v_t.status = ANY(c_terminal) THEN
    RETURN jsonb_build_object('status', 'inactive', 'detail', 'employee_status', 'employee_status', v_t.status, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;

  v_changed := CASE
    WHEN v_c_status IS DISTINCT FROM (p_expect ->> 'profile_status') THEN 'profile_status'
    WHEN ARRAY(SELECT x FROM unnest(COALESCE(v_c_roles, ARRAY[]::text[])) x ORDER BY 1) IS DISTINCT FROM v_exp_roles THEN 'profile_roles'
    WHEN p_expect ? 'profile_form_submitted_at' AND v_c_stamp IS DISTINCT FROM v_exp_stamp THEN 'profile_form_submitted_at'
    WHEN v_t.status IS DISTINCT FROM (p_expect ->> 'employee_status') THEN 'employee_status'
    WHEN v_t.employee_type IS DISTINCT FROM (p_expect ->> 'employee_type') THEN 'employee_type'
    WHEN COALESCE(NULLIF(btrim(v_t.position), ''), '') IS DISTINCT FROM COALESCE(NULLIF(btrim(p_expect ->> 'position'), ''), '') THEN 'position'
    WHEN v_t.user_id IS DISTINCT FROM v_exp_user THEN 'user_id'
    WHEN ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(v_t.linked_user_ids, ARRAY[]::uuid[])) x WHERE x IS NOT NULL ORDER BY 1)
         IS DISTINCT FROM ARRAY(SELECT DISTINCT x FROM unnest(v_exp_linked) x ORDER BY 1) THEN 'linked_user_ids'
    WHEN v_holders IS DISTINCT FROM ARRAY(SELECT DISTINCT x FROM unnest(v_exp_holders) x ORDER BY 1) THEN 'holders'
    WHEN v_t.guard_code IS DISTINCT FROM (p_expect ->> 'guard_code') THEN 'guard_code'
    WHEN p_expect ? 'full_name' AND v_t.full_name IS DISTINCT FROM (p_expect ->> 'full_name') THEN 'full_name'
    WHEN p_expect ? 'employment_type' AND v_t.employment_type IS DISTINCT FROM (p_expect ->> 'employment_type') THEN 'employment_type'
    WHEN (p_slot = 'primary' AND v_t.user_id IS NOT NULL) OR (p_slot = 'alias' AND v_t.user_id IS NULL) THEN 'slot'
    ELSE NULL
  END;
  IF v_changed IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'changed', 'detail', v_changed, 'employee_status', v_t.status, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;

  v_add := lower(NULLIF(btrim(p_patch ->> 'add_email'), ''));
  IF v_add IS NOT NULL THEN
    -- one writer per address at a time (the same key as the email trigger); the check below is a separate, later statement
    PERFORM pg_advisory_xact_lock(hashtext('employee_email:' || v_add));
  END IF;
  IF v_add IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.employees o
        WHERE o.id <> p_employee_id AND NOT (o.id = ANY(v_holders))
          AND (lower(btrim(o.email)) = v_add
               OR EXISTS (SELECT 1 FROM unnest(COALESCE(o.emails, ARRAY[]::text[])) x WHERE lower(btrim(x)) = v_add))) THEN
    RETURN jsonb_build_object('status', 'email_conflict', 'detail', NULL, 'employee_status', v_t.status, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;

  -- ---- 4. writes: clear the other holders FIRST (the office unique index and the one-holder trigger), then claim ---------------
  WITH c AS (
    UPDATE public.employees SET user_id = NULL
     WHERE id = ANY(v_holders) AND id <> p_employee_id AND user_id = p_account_id
    RETURNING id)
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM c;
  v_moved := v_moved || v_ids;
  WITH c AS (
    UPDATE public.employees SET linked_user_ids = array_remove(linked_user_ids, p_account_id)
     WHERE id = ANY(v_holders) AND id <> p_employee_id AND linked_user_ids @> ARRAY[p_account_id]
    RETURNING id)
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM c;
  v_moved := v_moved || v_ids;
  v_moved := ARRAY(SELECT DISTINCT x FROM unnest(v_moved) x ORDER BY 1);

  IF v_add IS NOT NULL THEN
    -- the MOVE: take the address off the holder rows just cleared (the email trigger refuses it on two rows)
    UPDATE public.employees
       SET email  = CASE WHEN lower(btrim(email)) = v_add THEN NULL ELSE email END,
           emails = ARRAY(SELECT x FROM unnest(COALESCE(emails, ARRAY[]::text[])) x WHERE lower(btrim(x)) <> v_add)
     WHERE id = ANY(v_holders) AND id <> p_employee_id
       AND (lower(btrim(email)) = v_add
            OR EXISTS (SELECT 1 FROM unnest(COALESCE(emails, ARRAY[]::text[])) x WHERE lower(btrim(x)) = v_add));
  END IF;

  v_on_target := COALESCE(v_add IS NOT NULL AND (
       lower(btrim(v_t.email)) = v_add
       OR EXISTS (SELECT 1 FROM unnest(COALESCE(v_t.emails, ARRAY[]::text[])) x WHERE lower(btrim(x)) = v_add)), false);

  UPDATE public.employees e SET
      user_id         = CASE WHEN p_slot = 'primary' THEN p_account_id ELSE e.user_id END,
      linked_user_ids = CASE WHEN p_slot = 'alias' THEN array_append(e.linked_user_ids, p_account_id) ELSE e.linked_user_ids END,
      first_name      = CASE WHEN NULLIF(btrim(p_patch ->> 'first_name'), '') IS NOT NULL AND COALESCE(btrim(e.first_name), '') = '' THEN p_patch ->> 'first_name' ELSE e.first_name END,
      middle_name     = CASE WHEN NULLIF(btrim(p_patch ->> 'middle_name'), '') IS NOT NULL AND COALESCE(btrim(e.middle_name), '') = '' THEN p_patch ->> 'middle_name' ELSE e.middle_name END,
      last_name       = CASE WHEN NULLIF(btrim(p_patch ->> 'last_name'), '') IS NOT NULL AND COALESCE(btrim(e.last_name), '') = '' THEN p_patch ->> 'last_name' ELSE e.last_name END,
      suffix          = CASE WHEN NULLIF(btrim(p_patch ->> 'suffix'), '') IS NOT NULL AND COALESCE(btrim(e.suffix), '') = '' THEN p_patch ->> 'suffix' ELSE e.suffix END,
      contact_number  = CASE WHEN NULLIF(btrim(p_patch ->> 'contact_number'), '') IS NOT NULL AND COALESCE(btrim(e.contact_number), '') = '' THEN p_patch ->> 'contact_number' ELSE e.contact_number END,
      position        = CASE WHEN NULLIF(btrim(p_patch ->> 'position'), '') IS NOT NULL AND COALESCE(btrim(e.position), '') = '' THEN p_patch ->> 'position' ELSE e.position END,
      employment_type = CASE WHEN NULLIF(btrim(p_patch ->> 'employment_type'), '') IS NOT NULL AND COALESCE(btrim(e.employment_type), '') = '' THEN p_patch ->> 'employment_type' ELSE e.employment_type END,
      email           = CASE WHEN v_add IS NOT NULL AND NOT v_on_target AND COALESCE(btrim(e.email), '') = '' THEN v_add ELSE e.email END,
      emails          = CASE WHEN v_add IS NOT NULL AND NOT v_on_target AND COALESCE(btrim(e.email), '') <> '' THEN array_append(COALESCE(e.emails, ARRAY[]::text[]), v_add) ELSE e.emails END
   WHERE e.id = p_employee_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'link_update_failed';
  END IF;

  UPDATE public.profiles SET status = 'active', roles = p_new_roles WHERE id = p_account_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'link_update_failed';
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'detail', NULL, 'employee_status', v_t.status,
                            'granted_roles', to_jsonb(p_new_roles), 'moved_from', to_jsonb(v_moved));
END
$$;

REVOKE ALL ON FUNCTION public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb) TO service_role;
