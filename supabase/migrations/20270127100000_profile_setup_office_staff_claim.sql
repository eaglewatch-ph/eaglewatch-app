-- Sign-up form: "I'm head-office staff — I don't have a guard code" (#3348).
--
-- Head-office staff have no guard code, so the form that demanded one left them stuck: they typed something invented, the link found no
-- employee, and an admin had to guess what the account was. A sign-up can now say so:
--   1. profiles.office_staff_claim (boolean, NOT NULL, default false): the person's own statement, shown to admins as a badge in Manage Users.
--      It grants nothing: access still comes from an admin (Manage Users > Admin access). It is written ONLY by submit_profile_setup below
--      (SECURITY DEFINER, WHERE id = auth.uid()): profiles has no INSERT policy and its only UPDATE policy is admins_update_all (live catalog),
--      so a signed-in user cannot set it directly, exactly like guard_code_input and the other self-reported columns.
--   2. submit_profile_setup gains p_office_staff boolean DEFAULT false (a new parameter list, so the old function is replaced, DO-wrapped: a
--      top-level statement of that kind stalls the MCP auto-apply on a confirmation). Restated from the LIVE body (pg_get_functiondef, 2026-12-09,
--      identical to 20270108100000): the stamp compare under the row lock, the per-user advisory lock, the v_blank class, WHERE status = 'pending'
--      on the conflict update, RETURNS the stamp written, SET search_path, and the grants all stay. Only the marked lines change:
--        - p_office_staff true: a blank guard code is allowed and guard_code_input is stored NULL; first name, last name and contact stay required.
--        - p_office_staff false / NULL: the old rule stands (a blank guard code is refused).
--        - office_staff_claim is written on every save (insert and the pending-only conflict update), so a correction can switch either way.
--      The deployed app calls with seven named arguments and no p_office_staff: the default keeps that call working in the minutes between a
--      deploy and this file being applied (and after).
--   3. reset_profile_setup (Manage Users > Delete — force re-submit) also clears office_staff_claim (#3351 R1-B6): the claim is a submitted answer like the
--      guard code and the stamp it clears, so a reset login must not keep the Office staff badge or reopen the form pre-ticked. Restated from the
--      LIVE body (20270116150000, the last file to define it; no later file replaces it) with that one line added; CREATE OR REPLACE keeps its
--      signature, so the grants stay (restated below all the same).
--   4. link_profile_for_setup is unchanged: an office save has no code, so it answers stale_details and links nothing (the action skips it anyway).
--   5. auth_login_is_self_signup_by_id(p_uid) (#3351 R3-B1): the same marker as auth_login_is_self_signup (20270116150000) keyed by the Auth user id. The
--      admin grant (Manage Users > Admin access on a not-yet-active login) asked the by-email marker with the Auth email it had just read; an
--      email change between the two reads made that answer false (no row holds the address). Keyed by id it cannot miss the user. A scalar
--      SELECT, not EXISTS: an unknown id returns NULL (no row), which the app refuses as "could not be verified". Service role only.
set local lock_timeout = '5s';

alter table public.profiles add column if not exists office_staff_claim boolean not null default false;

DO $$ BEGIN
  DROP FUNCTION IF EXISTS public.submit_profile_setup(text, text, text, text, text, text, text);
  DROP FUNCTION IF EXISTS public.submit_profile_setup(text, text, text, text, text, text, text, boolean);
END $$;
create function public.submit_profile_setup(
  p_guard_code     text,
  p_first_name     text,
  p_middle_name    text,
  p_last_name      text,
  p_suffix         text,
  p_contact_number text,
  p_expected_stamp text default null,
  p_office_staff   boolean default false
) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_email text;
  v_stamp timestamptz;
  v_cur_stamp  timestamptz;
  v_cur_status text;
  -- the person's own statement; NULL counts as "no"
  v_office boolean := coalesce(p_office_staff, false);
  -- JavaScript trim() whitespace (WhiteSpace + LineTerminator): TAB LF VT FF CR SP, NBSP, U+1680, U+2000-200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF
  v_blank constant text := '^[' || E'\t\n\f\r ' || chr(11) || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233)
                           || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']*$';
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- the action's rule (profile-setup/actions.ts): an incomplete submission gets no row and no stamp. Head-office staff have no guard code.
  if p_first_name is null or p_first_name ~ v_blank
     or p_last_name is null or p_last_name ~ v_blank or p_contact_number is null or p_contact_number ~ v_blank then
    raise exception 'Guard code, first name, last name, and contact number are required.';
  end if;
  if not v_office and (p_guard_code is null or p_guard_code ~ v_blank) then
    raise exception 'Guard code, first name, last name, and contact number are required.';
  end if;

  select email into v_email from auth.users where id = v_uid;

  -- #3351 R2-B1: lock the caller's row, then compare the stamp the form was rendered with. Two overlapping saves serialize here, so the later one
  -- sees the earlier one's stamp and writes nothing. #3351 R3-B3: with no row yet there is nothing to lock, so serialize per user first (the lock is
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
    contact_number, profile_form_submitted_at, office_staff_claim
  ) values (
    v_uid, coalesce(v_email, ''),
    case when v_office then null else nullif(trim(p_guard_code), '') end,
    nullif(trim(p_first_name), ''),
    nullif(trim(p_middle_name), ''),
    nullif(trim(p_last_name), ''),
    nullif(trim(p_suffix), ''),
    nullif(trim(p_contact_number), ''),
    now(),
    v_office
  )
  on conflict (id) do update set
    guard_code_input          = excluded.guard_code_input,
    first_name                = excluded.first_name,
    middle_name               = excluded.middle_name,
    last_name                 = excluded.last_name,
    suffix                    = excluded.suffix,
    contact_number            = excluded.contact_number,
    profile_form_submitted_at = excluded.profile_form_submitted_at,
    office_staff_claim        = excluded.office_staff_claim
  where public.profiles.status = 'pending'
  returning profile_form_submitted_at into v_stamp;

  return v_stamp;
end;
$$;
revoke all on function public.submit_profile_setup(text, text, text, text, text, text, text, boolean) from public, anon;
grant  execute on function public.submit_profile_setup(text, text, text, text, text, text, text, boolean) to authenticated, service_role;

-- active-gate-ok: reset_profile_setup — an explicit-actor helper reachable only by the service role; the body already requires the actor's profile to be active with an admin-tier role (v_a_status / has_admin_tier_role under the profiles lock)
CREATE OR REPLACE FUNCTION public.reset_profile_setup(
  p_actor_id      uuid,
  p_user_id       uuid,
  p_expect_roles  text[],
  p_expect_status text,
  p_new_roles     text[]
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pr         record;
  v_a_status   text;
  v_a_roles    text[];
  v_c_status   text;
  v_c_roles    text[];
  v_have_actor boolean := false;
  v_have_acct  boolean := false;
  v_ids        uuid[];
  v_unlinked   uuid[] := ARRAY[]::uuid[];
  v_n          int;
  c_system     CONSTANT uuid := '00000000-0000-0000-0000-0000000005a5';   -- SYSTEM_ACTOR_ID (replay-ok: a fixed, seeded reserved id)
BEGIN
  IF p_actor_id IS NULL OR p_user_id IS NULL OR p_new_roles IS NULL OR array_position(p_new_roles, NULL) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'reset_args_invalid';
  END IF;
  IF p_user_id = c_system THEN
    RETURN jsonb_build_object('status', 'forbidden', 'unlinked', '[]'::jsonb);
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset_isolation';
  END IF;

  -- 1. lock the actor's and the account's profiles together, in id order
  FOR v_pr IN
    SELECT id, status, roles FROM public.profiles WHERE id IN (p_actor_id, p_user_id) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_have_actor := true; END IF;
    IF v_pr.id = p_user_id  THEN v_c_status := v_pr.status; v_c_roles := v_pr.roles; v_have_acct  := true; END IF;
  END LOOP;

  IF NOT v_have_actor OR v_a_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_a_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'unlinked', '[]'::jsonb);
  END IF;
  IF NOT v_have_acct THEN
    RETURN jsonb_build_object('status', 'not_found', 'unlinked', '[]'::jsonb);
  END IF;
  IF NOT (v_a_roles @> ARRAY['super_admin']::text[]) AND COALESCE(public.has_admin_tier_role(v_c_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'unlinked', '[]'::jsonb);
  END IF;
  IF p_expect_roles IS NULL OR p_expect_status IS NULL
     OR ARRAY(SELECT x FROM unnest(COALESCE(v_c_roles, ARRAY[]::text[])) x ORDER BY 1)
        IS DISTINCT FROM ARRAY(SELECT x FROM unnest(p_expect_roles) x ORDER BY 1)
     OR v_c_status IS DISTINCT FROM p_expect_status THEN
    RETURN jsonb_build_object('status', 'changed', 'unlinked', '[]'::jsonb);
  END IF;
  -- the step never grants: the new roles keep only roles the account holds now, plus 'guard'
  IF NOT (p_new_roles <@ (COALESCE(v_c_roles, ARRAY[]::text[]) || ARRAY['guard']::text[])) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'reset_roles_invalid';
  END IF;

  -- audit triggers record the admin, not NULL (transaction-local)
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_actor_id, 'role', 'service_role')::text, true);

  -- 2. lock every employee holding the account, by id; the writes below re-read the holders in fresh statements (READ COMMITTED)
  PERFORM 1 FROM public.employees WHERE user_id = p_user_id OR linked_user_ids @> ARRAY[p_user_id] ORDER BY id FOR UPDATE;

  -- 3. writes: unlink everywhere, then reset the profile
  WITH c AS (UPDATE public.employees SET user_id = NULL WHERE user_id = p_user_id RETURNING id)
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM c;
  v_unlinked := v_unlinked || v_ids;
  WITH c AS (UPDATE public.employees SET linked_user_ids = array_remove(linked_user_ids, p_user_id)
              WHERE linked_user_ids @> ARRAY[p_user_id] RETURNING id)
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM c;
  v_unlinked := ARRAY(SELECT DISTINCT x FROM unnest(v_unlinked || v_ids) x ORDER BY 1);

  UPDATE public.profiles
     SET profile_form_submitted_at = NULL,
         guard_code_input          = NULL,
         first_name                = NULL,
         last_name                 = NULL,
         contact_number            = NULL,
         office_staff_claim        = false,
         status                    = 'pending',
         roles                     = p_new_roles
   WHERE id = p_user_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset_failed';
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'unlinked', to_jsonb(v_unlinked));
END
$$;


REVOKE ALL ON FUNCTION public.reset_profile_setup(uuid, uuid, text[], text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_profile_setup(uuid, uuid, text[], text, text[]) TO service_role;

-- the by-id twin of auth_login_is_self_signup: SAME predicate (20270116150000), keyed by u.id; NULL for an unknown user id AND for an Auth row with
-- no email (#3351 R4-B1: ownership of an address cannot be shown for a login that has none, so the caller fails closed, as the code this replaced did)
CREATE OR REPLACE FUNCTION public.auth_login_is_self_signup_by_id(p_uid uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE WHEN btrim(coalesce(u.email, '')) = '' THEN NULL
         ELSE ((u.confirmation_sent_at IS NOT NULL AND COALESCE(u.encrypted_password, '') <> '')
          OR u.email_change_sent_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM auth.identities i WHERE i.user_id = u.id AND i.provider <> 'email'
                      AND lower(i.identity_data ->> 'email') IS DISTINCT FROM lower(u.email))) END
    FROM auth.users u
   WHERE u.id = p_uid;
$function$;

REVOKE ALL ON FUNCTION public.auth_login_is_self_signup_by_id(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auth_login_is_self_signup_by_id(uuid) TO service_role;

-- #3351 R4-B2: the grant's marker check and its activating UPDATE are two requests, so an Auth email change landing between them would leave a marker login
-- active. The database closes it in the write itself: a profile may not MOVE TO 'active' while its Auth login exists and the by-id marker is anything but
-- FALSE (#3351 R5-B2: TRUE = marker; NULL = the email went blank since the app's check, and ownership of an address cannot be shown for a login that has none).
-- A profile with NO Auth row (a fixture) is untouched. #3351 R5-B3: the Auth row is read FOR SHARE first (not KEY SHARE: GoTrue's ordinary UPDATE takes FOR NO KEY
-- UPDATE, which only FOR SHARE waits on), so an Auth UPDATE still uncommitted is waited out and the marker is evaluated on the freshest committed row (READ
-- COMMITTED re-snapshots per statement). `postgres` owns this function and holds UPDATE on auth.users, which the lock needs.
-- Every other writer of 'active' (the link RPCs, the invite, sign-up auto-link) already refuses or never meets a marker login; this is the backstop for
-- the one that checks in a separate request. An UPDATE that does not change status, or keeps it 'active', never reaches the function (WHEN).
CREATE OR REPLACE FUNCTION public.guard_profile_activation_self_signup()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_marker boolean;
BEGIN
  PERFORM 1 FROM auth.users u WHERE u.id = NEW.id FOR SHARE;
  IF FOUND THEN
    -- #3361 R1-F1/R1-B2: own SQLSTATEs (EWS01 is the sound-off one-store clash). TRUE = a marker login (the app tells the admin to delete it); NULL = the
    -- evidence is missing (the Auth email went blank), which must never be worded as unsafe: the app says "could not be verified, try again".
    v_marker := public.auth_login_is_self_signup_by_id(NEW.id);
    IF v_marker IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EWA02', MESSAGE = 'activation_self_signup_unverified';
    ELSIF v_marker THEN
      RAISE EXCEPTION USING ERRCODE = 'EWA01', MESSAGE = 'activation_self_signup_refused';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_profile_activation_self_signup() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_profiles_activation_self_signup ON public.profiles;
CREATE TRIGGER trg_profiles_activation_self_signup
  BEFORE UPDATE OF status ON public.profiles
  FOR EACH ROW
  WHEN (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active')
  EXECUTE FUNCTION public.guard_profile_activation_self_signup();

-- #3351 R4-B2 follow-up: handle_user_email_confirmed (live body, 20270116150000) refused only arm 1 of the marker, so a still-pending login whose email was changed
-- through Auth, or that holds a foreign-address identity, was auto-linked and ACTIVATED on confirmation. It now stays pending like an arm-1 login, which also
-- keeps the activation trigger above from raising inside Auth's own UPDATE. The body is the live one plus the one marked block.
-- active-gate-ok: handle_user_email_confirmed — not a caller gate: it reads the TARGET sign-up's own pending status and empty roles (an untouched sign-up) to decide whether the address match may link it
CREATE OR REPLACE FUNCTION public.handle_user_email_confirmed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_status text;
  v_roles  text[];
BEGIN
  -- #3351 R2-F2 / #3351 R3-F1 / #3351 R4-B2: a self sign-up (Auth mailed it a confirmation; the app never does) that still carries its password
  -- (a stranger-chosen one) is never auto-linked. Neither marker alone decides: Auth generates a password for every app-created login
  -- (never mailed), and a verified Google sign-in that takes over an unconfirmed sign-up keeps its confirmation stamp but clears the
  -- password, so that login (the employee's own) links.
  IF (NEW.confirmation_sent_at IS NOT NULL OR OLD.confirmation_sent_at IS NOT NULL)
     AND COALESCE(NEW.encrypted_password, '') <> '' THEN
    RETURN NEW;
  END IF;

  -- The other two arms of auth_login_is_self_signup (a changed email, a foreign-address identity): never auto-linked, so the activation trigger on profiles never fires inside Auth's own UPDATE.
  IF NEW.email_change_sent_at IS NOT NULL
     OR EXISTS (SELECT 1 FROM auth.identities i WHERE i.user_id = NEW.id AND i.provider <> 'email'
                 AND lower(i.identity_data ->> 'email') IS DISTINCT FROM lower(NEW.email)) THEN
    RETURN NEW;
  END IF;

  -- Lock the profile first (the shared lock order: profile, then employees). Only an UNTOUCHED sign-up is auto-linked: still pending,
  -- still the empty roles handle_new_user created it with, and held by no employee. An admin may have linked, reset, unlinked,
  -- deactivated it or set its roles while it waited (Reset and Unlink leave 'guard', a role edit leaves its own set): an admin's
  -- decision is never re-linked or overwritten by the address match (#3351 R1-B2, #3351 R1-B3).
  SELECT status, roles INTO v_status, v_roles FROM public.profiles WHERE id = NEW.id FOR NO KEY UPDATE;
  IF v_status IS DISTINCT FROM 'pending' OR COALESCE(cardinality(v_roles), 0) <> 0 THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.employees
              WHERE user_id = NEW.id OR COALESCE(linked_user_ids @> ARRAY[NEW.id], false)) THEN
    RETURN NEW;
  END IF;

  PERFORM public.auto_link_account_by_email(NEW.id, NEW.email);
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_user_email_confirmed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_user_email_confirmed() TO service_role;
