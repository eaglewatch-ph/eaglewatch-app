-- auto_link_account_by_email() writes the `user.employee.link` audit row IN the link's own transaction (#2932).
--
-- WHY. A login whose address sits on exactly one employee is linked and activated by auto_link_account_by_email(uid, email), and that wrote
-- no audit row: Manage Users' history showed no "Linked to employee" entry for the account. Two triggers call it (20270116150000, #2580):
-- handle_new_user() at sign-up, but only when the address is already confirmed (a Google sign-up), and handle_user_email_confirmed() when
-- Supabase Auth sets email_confirmed_at (the deferred link of an email sign-up, and of every app-created login: the training invite / code
-- routes call createUser with email_confirm, which Auth inserts unconfirmed and confirms in a second update, so those link through the
-- confirmation path and link_profile_via_training_invite then answers already_active and, by design, writes nothing). Only the transaction
-- that makes the link knows it was ITS link, so the row is written here, in the same transaction (the pattern of
-- 20270116100000_self_link_audit_in_txn.sql): it commits with the link or not at all.
--
-- WHAT. CREATE OR REPLACE auto_link_account_by_email() with the body of 20270116150000 verbatim, plus: which slot THIS call's write took
-- (FOUND after the primary UPDATE => 'primary', after the alias UPDATE => 'alias') and ONE audit_log insert right after the profile
-- activation, inside the branch that proved the employee row really holds this login. Nothing is written when the call links nothing
-- (ambiguous address, terminal status, no match, a conditional write that matched no row) or when it made no write of its own (the
-- employee already held the account: a re-run never logs a link it did not make). handle_new_user(), handle_user_email_confirmed() and the
-- trigger are NOT touched, so #2580's confirmed-email gate and self-sign-up refusals stay as they are.
--   - The actor is the SYSTEM: actor_id / actor_email NULL, actor_role 'system' (audit_log_actor_role_check allows it). The link is automatic,
--     and a NULL actor gives the recipient no "Last active" from an account created before they ever signed in (activity groups by actor_id).
--   - resource_id = the login's id (Manage Users reads a login's history by resource_id), resource_type 'profile'.
--   - metadata = { source: 'signup_email', employee_id, slot: 'primary' | 'alias' }, always. The label is never read from the login's
--     raw_user_meta_data, which the client can write, so "via training invite" could be faked (owner decision 2026-12-03). Links made by
--     link_profile_via_training_invite are labelled by that function (PR #2930), whose actor is the redeemer.
--   - No exception handler: an audit insert failure rolls the sign-up / the confirmation back (fail closed), like the function's other statements.
-- Grants restated: PUBLIC, anon, authenticated revoked, service_role granted.
--
-- Recovery if matched sign-ups or confirmations start failing after the apply: re-create the 20270116150000 body of
-- auto_link_account_by_email() (CREATE OR REPLACE with that file's text) and restate the two grant lines at the foot of this file.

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
  v_slot       text;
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
    IF FOUND THEN v_slot := 'primary'; END IF;
  ELSIF v_emp_user <> p_uid THEN
    -- The primary belongs to another account: this one is appended as an alias; the primary is never replaced.
    UPDATE public.employees
       SET linked_user_ids = array_append(linked_user_ids, p_uid)
     WHERE id = v_emp_id
       AND user_id IS NOT NULL
       AND NOT COALESCE(linked_user_ids @> ARRAY[p_uid], false);
    IF FOUND THEN v_slot := 'alias'; END IF;
  END IF;

  -- Activate only when the employee row really holds this account now (a conditional write above may have matched no row).
  IF EXISTS (SELECT 1 FROM public.employees
              WHERE id = v_emp_id AND (user_id = p_uid OR COALESCE(linked_user_ids @> ARRAY[p_uid], false))) THEN
    UPDATE public.profiles SET status = 'active', roles = v_roles WHERE id = p_uid;

    -- #2932: the link's history row, in this transaction (system actor; fail closed, no handler), only for a write THIS call made.
    IF v_slot IS NOT NULL THEN
      INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
      VALUES (
        clock_timestamp(), NULL, NULL, 'system', 'user.employee.link', 'profile', p_uid::text,
        NULL, NULL,
        jsonb_build_object('source', 'signup_email', 'employee_id', v_emp_id, 'slot', v_slot));
    END IF;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.auto_link_account_by_email(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auto_link_account_by_email(uuid, text) TO service_role;
