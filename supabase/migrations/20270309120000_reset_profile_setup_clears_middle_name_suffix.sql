-- Manage Users > Delete — force re-submit also clears middle_name and suffix (#401).
--
-- Both are sign-up answers (submit_profile_setup writes them), but reset_profile_setup cleared only the other answers, so a reset login kept
-- a leftover fragment that the "Link this account?" dialog showed on its "Signed up as" line.
--   1. reset_profile_setup: restated from 20270127100000 (byte-identical to the live body), adding middle_name and suffix to the profile reset; the internal
--      code of the zero-row check is now reset_not_applied (no caller reads it).
--   2. A one-off clean-up of accounts the old function already reset: still pending, never re-submitted, every other answer blank. It touches
--      zero rows where there is nothing to clean. Non-pending accounts are deliberately left alone.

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
         middle_name               = NULL,
         last_name                 = NULL,
         suffix                    = NULL,
         contact_number            = NULL,
         office_staff_claim        = false,
         status                    = 'pending',
         roles                     = p_new_roles
   WHERE id = p_user_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset_not_applied';
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'unlinked', to_jsonb(v_unlinked));
END
$$;


REVOKE ALL ON FUNCTION public.reset_profile_setup(uuid, uuid, text[], text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_profile_setup(uuid, uuid, text[], text, text[]) TO service_role;

-- accounts already reset by the old function (profiles.full_name is not a sign-up answer and is left alone)
UPDATE public.profiles
   SET middle_name = NULL,
       suffix      = NULL
 WHERE status = 'pending'
   AND profile_form_submitted_at IS NULL
   AND first_name IS NULL
   AND last_name IS NULL
   AND contact_number IS NULL
   AND guard_code_input IS NULL
   AND (middle_name IS NOT NULL OR suffix IS NOT NULL);
