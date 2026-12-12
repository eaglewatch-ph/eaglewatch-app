-- Account-safety fixes on the sign-in account <-> employee link (#2534, #2500, #2598).
--
-- 1. #2534: a sign-up is auto-linked by email only once the address is CONFIRMED.
--    Until now handle_new_user() linked on the auth.users INSERT, which for an email/password sign-up happens before the person has
--    clicked the confirmation link: an unconfirmed login could take an employee's primary slot (the real employee's Google login then
--    became an alias) and its profile was set active. Google sign-ins arrive confirmed and link at INSERT. App-created logins (training invite /
--    code, e2e and guide fixtures: admin createUser with email_confirm) are inserted unconfirmed with a generated password and
--    confirmed in a second update by Auth (checked on a local stack 2026-11-24), so they link through the confirmation trigger below.
--    An unconfirmed sign-up now stays pending; the link happens when Supabase Auth sets email_confirmed_at (the confirmation link, or a
--    verified Google sign-in that takes over the unconfirmed login): on_auth_user_email_confirmed fires on that UPDATE and runs the same
--    auto-link, but only while the profile is still pending and no employee holds the account (an admin may have acted meanwhile),
--    and never for a SELF sign-up (R2-F2, R3-F1, R4-B2): one Auth sent a confirmation mail to (confirmation_sent_at set) that still has
--    a password. The app has no sign-up of its own (Google, invite link and code only), so that login came from someone calling Auth's
--    sign-up directly with a password they chose; if the employee clicks that mail, the stranger's password would open the linked
--    account. Such a login stays pending for an admin. Neither marker alone decides: a password alone is no marker (Auth gives
--    app-created logins a generated one, never mailed) and the stamp alone is none either (a verified Google sign-in that takes over
--    an unconfirmed sign-up keeps the stamp but Auth clears the password: that is the employee's own login and links). Live 2026-11-24:
--    914 Google and 1 admin-created logins were never sent a confirmation mail; the 2 self sign-ups were.
--    R6-F2: the three LINK-time checks below (auth_login_is_self_signup, _link_profile_to_employee, link_account_to_employee) also treat a
--    login whose EMAIL WAS CHANGED through Auth self-service as a self sign-up: a confirmed Google-only login (no mail, no password) whose
--    owner changes its address (double confirm) ends with the new address, confirmation_sent_at still NULL, email_change_sent_at set and
--    its google identity still holding the OLD address (proven on a private stack), so the stamp-and-password marker misses it and the
--    previous owner of that Google account would reach the linked employee. The app never changes a login's email, so either sign is
--    foreign: email_change_sent_at IS NOT NULL, or an auth.identities row with provider <> 'email' whose address differs from the login's.
--    A genuine Google takeover (the google identity's address EQUALS the login's, email_change_sent_at NULL) is not caught and links.
--    handle_user_email_confirmed is unchanged: an email change does not fire it (email_confirmed_at is already set).
--    The link body itself is unchanged (20261230100300); it moves into public.auto_link_account_by_email(uid, email) so both triggers
--    share it. The Email provider stays on (owner 2026-11-24: training magic links need it).
--    PREREQUISITE (R1-B1): the hosted project must keep Auth "Confirm email" ON. With it off, Auth stamps email_confirmed_at on a
--    password sign-up at once and it links at INSERT as before. Production has it on (2026-11-24: both email sign-ups of the last 60
--    days were sent a confirmation mail; Google sign-ins arrive confirmed). The local stack (supabase/config.toml) keeps it off so
--    tests can sign up without a mailbox; the pgTAP proof sets the stamp by hand.
--    The app's own training invite / code meets an EXISTING self sign-up (R4-B1, R4-F1; owner decision 2026-11-24): it REFUSES it
--    (before it mints any sign-in link, "an account with this email already exists, ask an admin"), confirmed or not. A password
--    rotation cannot dispossess someone who holds a live session on that login (an issued token still reaches the linked account,
--    and a password write racing the rotation can put the stranger's password back), so the invite never adopts such a login. It asks
--    public.auth_login_is_self_signup(email) (below), the same marker as the trigger: confirmation stamp set AND a password present.
--
-- 1b. #2598: an admin linking a pending login in Manage Users (public.link_account_to_employee) could activate a login a stranger
--    created: a self sign-up the employee confirmed by clicking Auth's mail, whose password then opens the linked account. The link
--    now refuses such a login: status 'refused', detail 'self_signup', before anything is written (same marker as above, read from
--    the target's auth.users row under the existing profile / employee locks). A Google-takeover login (stamp kept, password cleared)
--    and an app-created login (generated password, never mailed) link as before. The body is restated from 20270108100000 with that
--    one check added; the grants are unchanged (service_role only).
--
-- 1c. R5-B1 / R5-F1 (owner decision 2026-12-02): the refusals above live in the triggers, the admin link and the app's mint step, but the two
--    self-service links write too: the training-invite redemption (public.link_profile_via_training_invite, any signed-in session on the
--    invited address) and the profile-setup link (link_profile_for_setup -> link_profile_via_guard_code). Both end in the shared helper
--    public._link_profile_to_employee, which now refuses a self sign-up login (same marker) with outcome 'self_signup' before any write
--    (restated from 20270114100000 with that one check; still SECURITY INVOKER, no API-role grant). The profile stays pending, the
--    employee unlinked and an invite unconsumed and unexpired; the app answers the fixed "An account with this email already exists.
--    Ask an admin to sort it out." (the invite pages add "before using this invite").
--
-- 2. #2500: Manage Users -> Reset ("force re-submit") becomes ONE locked database step.
--    resetProfileSetup used several separate writes (clear user_id, then each alias row, then the profile), so a concurrent link could
--    leave the account linked but pending, or unlinked but active. public.reset_profile_setup does every write in one transaction under
--    the lock order of link_account_to_employee / delete_pending_account (20261230100100 / 100200): the actor's and the account's
--    profiles rows together in id order FOR NO KEY UPDATE, then every employee holding the account FOR UPDATE.
--
--   public.reset_profile_setup(
--     p_actor_id uuid,          -- the admin, as returned by the TS gate (authorizeUserEdit)
--     p_user_id uuid,           -- the account (auth.users / profiles id) to reset
--     p_expect_roles text[],    -- the account's roles as the gate read them
--     p_expect_status text,     -- ditto
--     p_new_roles text[]        -- FINAL roles, computed by the server action (withPreservedRbacRoles(prev, ['guard']))
--   ) RETURNS jsonb {status, unlinked}
--   status: ok | changed | forbidden | not_found;  unlinked: the employee ids the account was cleared from (ok only, else [])
--   Same actor rules as the link: the actor must still be an ACTIVE admin-tier profile, a non-super-admin may not reset an account whose
--   CURRENT roles are admin-tier, the built-in System actor is never reset. The gate's roles/status must still match under the lock
--   (else changed). p_new_roles may only keep roles the account already holds plus 'guard' (22023 reset_roles_invalid otherwise), so the
--   step can never grant a role. READ COMMITTED only (P0001 reset_isolation), as the sibling steps.
--   Writes: clear user_id / drop the account from linked_user_ids on every holder, then profile_form_submitted_at, guard_code_input,
--   first_name, last_name, contact_number := NULL, status := 'pending', roles := p_new_roles (the fields the action reset before).
--
-- active-gate-ok: handle_user_email_confirmed — a trigger, not a caller gate: it reads the NEW login's own profile (still pending, no roles) to decide whether the address match may link it
-- active-gate-ok: reset_profile_setup — the actor gate is v_a_status = 'active' on the actor's locked profiles row plus has_admin_tier_role(v_a_roles), written with a variable the lint does not read
--
-- All functions here: SECURITY DEFINER, pinned search_path, EXECUTE revoked from PUBLIC/anon/authenticated; service_role only. Exception:
-- _link_profile_to_employee stays SECURITY INVOKER (pinned search_path) with EXECUTE revoked from every API role, as in 20270114100000.

-- ---------------------------------------------------------------------------
-- auto_link_account_by_email(): the email auto-link (body of handle_new_user 20261230100300, unchanged)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auto_link_account_by_email(p_uid uuid, p_email text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_email      text := LOWER(BTRIM(p_email));
  v_email_raw  text := LOWER(p_email);
  v_emp_id     uuid;
  v_emp_type   text;
  v_emp_user   uuid;
  v_roles      text[];
  v_matches    int;
BEGIN
  IF p_uid IS NULL OR v_email IS NULL OR v_email = '' THEN
    RETURN;
  END IF;

  -- More than one employee row (any status) on this address: ambiguous, never auto-linked (the profile stays pending for an admin).
  -- Addresses compare as lower(btrim(...)), the identity the email uniqueness trigger uses (stored values are not rewritten).
  SELECT count(*) INTO v_matches
  FROM public.employees
  WHERE LOWER(BTRIM(email)) = v_email
     OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(BTRIM(e)) = v_email);

  -- Exactly one row carries the address: it links unless it is terminal. The row is locked so the slot below is decided on what is
  -- actually stored. The link itself matches the address exactly (lower() only): the trimmed identity above only widens what counts
  -- as AMBIGUOUS, never which employee a new login is auto-linked to (a space-padded stored address does not auto-link, R3-B2).
  IF v_matches = 1 THEN
    SELECT id, employee_type, user_id INTO v_emp_id, v_emp_type, v_emp_user
    FROM public.employees
    WHERE (LOWER(email) = v_email_raw
           OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email_raw))
      AND status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_emp_id IS NULL THEN
    RETURN;
  END IF;

  -- Head office gets NO operational role: their access is granted entirely through the Admin Classifications matrix.
  v_roles := CASE v_emp_type
    WHEN 'sa'         THEN ARRAY['guard','supervisor','sa']
    WHEN 'supervisor' THEN ARRAY['guard','supervisor']
    WHEN 'office'     THEN ARRAY[]::text[]
    ELSE                   ARRAY['guard']
  END;

  IF v_emp_user IS NULL THEN
    -- First account for this employee -> make it the primary (only while the locked row still has none).
    UPDATE public.employees SET user_id = p_uid WHERE id = v_emp_id AND user_id IS NULL;
  ELSIF v_emp_user <> p_uid THEN
    -- The primary belongs to another account: this one is appended as an alias; the primary is never replaced.
    UPDATE public.employees
       SET linked_user_ids = array_append(linked_user_ids, p_uid)
     WHERE id = v_emp_id
       AND user_id IS NOT NULL
       AND NOT COALESCE(linked_user_ids @> ARRAY[p_uid], false);
  END IF;

  -- Activate only when the employee row really holds this account now (a conditional write above may have matched no row).
  IF EXISTS (SELECT 1 FROM public.employees
              WHERE id = v_emp_id AND (user_id = p_uid OR COALESCE(linked_user_ids @> ARRAY[p_uid], false))) THEN
    UPDATE public.profiles SET status = 'active', roles = v_roles WHERE id = p_uid;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.auto_link_account_by_email(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auto_link_account_by_email(uuid, text) TO service_role;

-- ---------------------------------------------------------------------------
-- handle_new_user(): creates the profile; auto-links only a CONFIRMED address (#2534)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name');

  -- An unconfirmed email/password sign-up is not linked here: on_auth_user_email_confirmed links it once the address is confirmed.
  IF NEW.email_confirmed_at IS NOT NULL THEN
    PERFORM public.auto_link_account_by_email(NEW.id, NEW.email);
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;

-- ---------------------------------------------------------------------------
-- handle_user_email_confirmed(): the deferred auto-link when an address becomes confirmed (#2534)
-- ---------------------------------------------------------------------------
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
  -- R2-F2 / R3-F1 / R4-B2: a self sign-up (Auth mailed it a confirmation; the app never does) that still carries its password
  -- (a stranger-chosen one) is never auto-linked. Neither marker alone decides: Auth generates a password for every app-created login
  -- (never mailed), and a verified Google sign-in that takes over an unconfirmed sign-up keeps its confirmation stamp but clears the
  -- password, so that login (the employee's own) links.
  IF (NEW.confirmation_sent_at IS NOT NULL OR OLD.confirmation_sent_at IS NOT NULL)
     AND COALESCE(NEW.encrypted_password, '') <> '' THEN
    RETURN NEW;
  END IF;

  -- Lock the profile first (the shared lock order: profile, then employees). Only an UNTOUCHED sign-up is auto-linked: still pending,
  -- still the empty roles handle_new_user created it with, and held by no employee. An admin may have linked, reset, unlinked,
  -- deactivated it or set its roles while it waited (Reset and Unlink leave 'guard', a role edit leaves its own set): an admin's
  -- decision is never re-linked or overwritten by the address match (R1-B2, R1-B3).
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

-- NOTE FOR RESTORES / REGION MOVES (20260618032100): triggers on auth.* are not carried by a project snapshot; re-check both.
DROP TRIGGER IF EXISTS on_auth_user_email_confirmed ON auth.users;
CREATE TRIGGER on_auth_user_email_confirmed
  AFTER UPDATE OF email_confirmed_at ON auth.users
  FOR EACH ROW
  WHEN (OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL)
  EXECUTE FUNCTION public.handle_user_email_confirmed();

-- ---------------------------------------------------------------------------
-- reset_profile_setup(): Manage Users -> Reset in one locked transaction (#2500)
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- auth_login_is_self_signup(): the invite's self sign-up marker (R4-B1, R4-F1)
-- ---------------------------------------------------------------------------
-- The Auth admin API does not expose the password, so the training invite asks the database: true when the login on this address was
-- sent a confirmation mail (the app never sends one) AND still has a password, OR its email was changed through Auth self-service
-- (R6-F2: email_change_sent_at set, or a non-email identity holding another address than the login's; the app never changes an email).
-- Same marker as link_account_to_employee and _link_profile_to_employee (handle_user_email_confirmed keeps the first arm only). Reads only;
-- the address matches as lower(btrim(...)), which is how Auth stores it.
CREATE OR REPLACE FUNCTION public.auth_login_is_self_signup(p_email text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (SELECT 1 FROM auth.users u
                  WHERE lower(u.email) = lower(btrim(p_email))
                    AND ((u.confirmation_sent_at IS NOT NULL AND COALESCE(u.encrypted_password, '') <> '')
                         OR u.email_change_sent_at IS NOT NULL
                         OR EXISTS (SELECT 1 FROM auth.identities i WHERE i.user_id = u.id AND i.provider <> 'email'
                                     AND lower(i.identity_data ->> 'email') IS DISTINCT FROM lower(u.email))));
$function$;

REVOKE ALL ON FUNCTION public.auth_login_is_self_signup(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auth_login_is_self_signup(text) TO service_role;

-- ---------------------------------------------------------------------------
-- _link_profile_to_employee(): the shared self-service linker refuses a self sign-up login (R5-B1, R5-F1)
-- Body of 20270114100000 plus one check after the pending-profile precondition and before any write. Callers: link_profile_via_guard_code
-- (so link_profile_for_setup) and link_profile_via_training_invite pass the outcome through unchanged; the invite RPC raises its EWT05
-- refusal for any outcome but linked / needs_admin_link, which rolls back the provisional profile and leaves the invite unconsumed and
-- unexpired. SECURITY INVOKER, no grant to any API role, as before.
-- ---------------------------------------------------------------------------
create or replace function public._link_profile_to_employee(p_uid uuid, p_emp_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $function$
declare
  v_prof_status  text;
  v_emp_id       uuid;
  v_emp_type     text;
  v_emp_user_id  uuid;
  v_emp_position text;
  v_emp_employment text;
  v_title        text;
  v_title_class  text;
  v_new_position text;
  v_eff_position text;
  v_new_employment text;
begin
  -- the caller holds this lock already (same mode); the helper still insists the profile is pending
  select status into v_prof_status from public.profiles where id = p_uid for no key update;
  if v_prof_status is distinct from 'pending' then
    raise exception 'link_precondition';
  end if;

  -- R5-B1 / R5-F1: never activate a login a stranger may hold the password of (a self sign-up: Auth mailed it a confirmation AND it still
  -- has a password), or whose email was changed through Auth self-service (R6-F2: email_change_sent_at set, or a non-email identity holding
  -- another address than the login's; the app never changes an email). The same marker as link_account_to_employee and
  -- auth_login_is_self_signup. A Google takeover clears the password (its identity carries the login's own address) and an app-created login
  -- is never mailed, so both link. Nothing is written: the invite stays unconsumed.
  if exists (select 1 from auth.users u
              where u.id = p_uid
                and ((u.confirmation_sent_at IS NOT NULL AND COALESCE(u.encrypted_password, '') <> '')
                     OR u.email_change_sent_at IS NOT NULL
                     OR EXISTS (SELECT 1 FROM auth.identities i WHERE i.user_id = u.id AND i.provider <> 'email'
                                 AND lower(i.identity_data ->> 'email') IS DISTINCT FROM lower(u.email)))) then
    return jsonb_build_object('outcome', 'self_signup', 'employee_id', null);
  end if;

  select id, employee_type, user_id, position, employment_type
    into v_emp_id, v_emp_type, v_emp_user_id, v_emp_position, v_emp_employment
  from public.employees
  where id = p_emp_id
    and status not in ('dismissed','backout','resigned','awol_permanent','deceased')
  for update;

  if v_emp_id is null then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  -- the employee's primary slot is held by another login
  if v_emp_user_id is not null and v_emp_user_id <> p_uid then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  -- already_linked_elsewhere: the login already belongs to ANOTHER employee: never put it on a second one
  -- (see trg_employees_one_holder_per_account).
  if exists (select 1 from public.employees o
              where o.id <> v_emp_id and (o.user_id = p_uid or o.linked_user_ids @> array[p_uid])) then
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

  -- R1-B4 / R2-B2: an SA or supervisor is left for an admin (nothing written): a self-service link never hands out their roles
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
     set user_id = p_uid,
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
   where id = p_uid;

  return jsonb_build_object('outcome', 'linked', 'employee_id', v_emp_id);
end;
$function$;

revoke all on function public._link_profile_to_employee(uuid, uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- link_account_to_employee(): refuses a self sign-up login (#2598); body of 20270108100000 plus that one check
-- ---------------------------------------------------------------------------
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

  -- #2598: never activate a login a stranger may hold the password of (a self sign-up: Auth mailed it a confirmation AND it still has a
  -- password), or whose email was changed through Auth self-service (R6-F2: email_change_sent_at set, or a non-email identity holding
  -- another address than the login's; the app never changes an email). A Google takeover clears the password (its identity carries the
  -- login's own address) and an app-created login is never mailed, so both link. Nothing is written.
  IF EXISTS (SELECT 1 FROM auth.users u
              WHERE u.id = p_account_id
                AND ((u.confirmation_sent_at IS NOT NULL AND COALESCE(u.encrypted_password, '') <> '')
                     OR u.email_change_sent_at IS NOT NULL
                     OR EXISTS (SELECT 1 FROM auth.identities i WHERE i.user_id = u.id AND i.provider <> 'email'
                                 AND lower(i.identity_data ->> 'email') IS DISTINCT FROM lower(u.email)))) THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'self_signup', 'employee_status', v_t.status, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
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
