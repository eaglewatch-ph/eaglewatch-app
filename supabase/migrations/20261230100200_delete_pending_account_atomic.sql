-- Delete a PENDING sign-up in one locked transaction, and never a working login.
--
--   public.delete_pending_account(
--     p_actor_id uuid,          -- the admin, as returned by the TS gate (authorizeUserEdit)
--     p_user_id uuid,           -- the auth.users / profiles id to delete
--     p_expect_roles text[],    -- the target's roles as the gate read them (null when the gate found no profile)
--     p_expect_status text,     -- ditto
--     p_expect_form_submitted_at timestamptz  -- the target's profile_form_submitted_at as the ADMIN SAW IT (NULL = not submitted);
--                               -- compared null-safely under the lock: a profile-setup form submitted since then -> changed
--   ) RETURNS jsonb {status, email}
--   status: ok | refused_linked | refused_active | changed | forbidden | not_found | inconsistent | blocked
--     refused_active = the locked status is anything but 'pending' (active, or inactive: a deactivated account is never deleted here)
--     not_found    = neither a profile nor an auth.users row exists (verified)
--     inconsistent = an auth.users row exists but its profile row is missing (nothing is deleted: a restore left such rows)
--     blocked      = a row elsewhere still references the login through a non-cascading foreign key (nothing is deleted)
--
-- Same actor and lock rules as link_account_to_employee (20261230100100): the actor's and the account's profiles rows are locked
-- together in id order FOR NO KEY UPDATE, then the employees that hold the account by id FOR UPDATE (re-read in a fresh statement).
-- Under those locks: actor still an ACTIVE admin-tier profile, a non-super-admin may not touch an account whose current roles are
-- admin-tier, the gate's roles/status and the admin's form-submitted stamp still match -> then a holder means refused_linked, a non-pending profile means
-- refused_active, and only a pending, unlinked account is deleted. The single-account action sends NULL for the stamp (the UI offers
-- Delete only for an unsubmitted signup, so one submitted since the dialog opened is refused as changed); the bulk action sends the
-- stamp each row showed when the admin ticked it, never a later read (the Unlinked section deliberately bulk-deletes
-- submitted-but-unlinked pending signups; a resubmission since the tick is refused as changed).
-- The built-in System actor (lib/system-actor.ts) is never deleted: forbidden, by uuid equality. READ COMMITTED only: the holder
-- re-read below needs a fresh snapshot, any other isolation level raises P0001 delete_isolation (20261019121900_storage_retirements.sql).
-- auth.users is deleted in this same transaction; a foreign_key_violation is caught in a sub-block (which rolls the partial cascade back) and returned as `blocked`. Other errors (the super_admin floor's check_violation)
-- propagate and the app shows fixed text (h14). Known 40P01 exceptions: see the link function header.
--
-- The delete runs as the function owner (postgres), the role that owns auth.users' DELETE privilege in this stack; the test asserts
-- has_table_privilege('postgres', 'auth.users', 'DELETE'). Equivalence with auth.admin.deleteUser (rows that remain in auth.*) was
-- checked on the local stack before this migration was written: see the PR description.
-- SECURITY DEFINER, pinned search_path, EXECUTE to service_role only.

CREATE OR REPLACE FUNCTION public.delete_pending_account(
  p_actor_id        uuid,
  p_user_id         uuid,
  p_expect_roles    text[],
  p_expect_status   text,
  p_expect_form_submitted_at timestamptz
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
  v_c_form     timestamptz;
  v_have_actor boolean := false;
  v_have_acct  boolean := false;
  v_email      text;
  v_n          int;
  c_system     CONSTANT uuid := '00000000-0000-0000-0000-0000000005a5';   -- SYSTEM_ACTOR_ID (replay-ok: a fixed, seeded reserved id)
BEGIN
  IF p_actor_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'delete_args_invalid';
  END IF;
  IF p_user_id = c_system THEN
    RETURN jsonb_build_object('status', 'forbidden', 'email', NULL);
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'delete_isolation';
  END IF;

  FOR v_pr IN
    SELECT id, status, roles, profile_form_submitted_at FROM public.profiles WHERE id IN (p_actor_id, p_user_id) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_have_actor := true; END IF;
    IF v_pr.id = p_user_id  THEN v_c_status := v_pr.status; v_c_roles := v_pr.roles; v_c_form := v_pr.profile_form_submitted_at; v_have_acct  := true; END IF;
  END LOOP;

  IF NOT v_have_actor OR v_a_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_a_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'email', NULL);
  END IF;
  IF NOT v_have_acct THEN
    IF EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
      RETURN jsonb_build_object('status', 'inconsistent', 'email', NULL);
    END IF;
    RETURN jsonb_build_object('status', 'not_found', 'email', NULL);
  END IF;
  IF NOT (v_a_roles @> ARRAY['super_admin']::text[]) AND COALESCE(public.has_admin_tier_role(v_c_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'email', NULL);
  END IF;

  IF p_expect_roles IS NULL OR p_expect_status IS NULL
     OR ARRAY(SELECT x FROM unnest(COALESCE(v_c_roles, ARRAY[]::text[])) x ORDER BY 1)
        IS DISTINCT FROM ARRAY(SELECT x FROM unnest(p_expect_roles) x ORDER BY 1)
     OR v_c_status IS DISTINCT FROM p_expect_status
     OR v_c_form IS DISTINCT FROM p_expect_form_submitted_at THEN
    RETURN jsonb_build_object('status', 'changed', 'email', NULL);
  END IF;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_actor_id, 'role', 'service_role')::text, true);

  -- lock every employee holding the account, then re-read in a fresh statement (READ COMMITTED)
  PERFORM 1 FROM public.employees WHERE user_id = p_user_id OR linked_user_ids @> ARRAY[p_user_id] ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.employees WHERE user_id = p_user_id OR linked_user_ids @> ARRAY[p_user_id]) THEN
    RETURN jsonb_build_object('status', 'refused_linked', 'email', NULL);
  END IF;
  IF v_c_status IS DISTINCT FROM 'pending' THEN
    RETURN jsonb_build_object('status', 'refused_active', 'email', NULL);
  END IF;

  BEGIN
    DELETE FROM auth.users WHERE id = p_user_id RETURNING email INTO v_email;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 1 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'delete_failed';
    END IF;
  EXCEPTION WHEN foreign_key_violation THEN
    RETURN jsonb_build_object('status', 'blocked', 'email', NULL);
  END;

  RETURN jsonb_build_object('status', 'ok', 'email', v_email);
END
$$;

REVOKE ALL ON FUNCTION public.delete_pending_account(uuid, uuid, text[], text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_pending_account(uuid, uuid, text[], text, timestamptz) TO service_role;
