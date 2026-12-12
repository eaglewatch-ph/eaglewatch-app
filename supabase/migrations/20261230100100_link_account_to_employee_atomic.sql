-- One locked, all-or-nothing "link this sign-in account to this employee".
--
-- App computes, DB writes, DB re-authorises: linkEmployeeByGuardCode decides roles, slot, carried fields and defaults on the server,
-- then calls this ONE function with the computed writes, the snapshot it decided from and the acting admin's id. Under row locks the
-- function re-checks the actor and the snapshot and writes everything or nothing.
--
--   public.link_account_to_employee(
--     p_actor_id uuid,        -- the admin, as returned by the TS gate (authorizeUserEdit)
--     p_account_id uuid,      -- auth.users / profiles id being linked
--     p_employee_id uuid,     -- target employee
--     p_slot text,            -- 'primary' | 'alias' (the app's choice; changed/slot when the locked row disagrees)
--     p_new_roles text[],     -- FINAL profiles.roles, computed by the server action only; SQL never recomputes roles
--     p_patch jsonb,          -- fill-if-blank employee fields: first_name, middle_name, last_name, suffix, contact_number, position,
--                             --   employment_type, add_email (lower-cased account email). Values: JSON string or JSON null (= no value).
--     p_expect jsonb          -- the snapshot the decision was made from (see below)
--   ) RETURNS jsonb {status, detail, employee_status, granted_roles, moved_from}
--
--   p_expect REQUIRED keys (checked with ?&): profile_status, profile_roles (string array), employee_status, employee_type, position,
--   user_id, linked_user_ids (uuid array, NO null elements: NULL means "no account", the app drops it and the locked comparison ignores a
--   NULL element of the stored array), holder_ids (uuid array: every employee id holding the account), guard_code (the STORED code
--   the lookup matched). OPTIONAL keys: full_name, employment_type. An ABSENT optional key is not compared; a key PRESENT with JSON null
--   means "expected SQL NULL" (IS NOT DISTINCT FROM). profile_status / profile_roles must come from the permission gate's read.
--   Bad JSON shapes raise 22023 (link_patch_invalid / link_expect_invalid / link_slot_invalid / link_roles_invalid).
--
--   status: ok | already_linked | changed | inactive | forbidden | not_found | email_conflict
--   detail: for changed one of profile_status, profile_roles, employee_status, employee_type, position, user_id, linked_user_ids,
--           holders, slot, guard_code, full_name, employment_type; for not_found 'profile' | 'employee'; else null.
--   Refusals are RETURNED; only unexpected states raise (P0001 link_update_failed). The app shows fixed text, never exception text (h14).
--
-- LOCK ORDER (the same as the one-holder trigger and delete_pending_account): (1) the actor's and the account's profiles rows in ONE
-- statement ORDER BY id FOR NO KEY UPDATE; (2) employee rows by id FOR UPDATE. FOR NO KEY UPDATE, so rows that merely reference a
-- profile are not blocked by an admin's action; link, delete and the trigger all take the SAME mode, which conflicts with itself.
-- Known exceptions: trg_revoke_account_on_offboard (employee, then profile) and sync_accessibility_on_account_link (20260723140000)
-- lock in the other order, so 40P01 is possible; Postgres aborts one side, nothing is half-written, and the app maps it to retry text.
--
-- ACTOR RE-CHECK (P1-1): the actor must still be an ACTIVE admin-tier profile; a non-super-admin may not touch an account whose CURRENT
-- roles are admin-tier. The JWT claims are set transaction-locally so audit triggers record the admin, not NULL.
--
-- MOVE rule for add_email (owner 2026-11-23): an address that sits on a HOLDER row this call clears is removed there and put on the target
-- in the same transaction (into `email` if blank, else appended to `emails`); on a NON-holder row the call returns email_conflict and
-- writes nothing; on no other row it is simply added; already on the target = nothing to do. This keeps the HR form's pruneStaleLinks
-- from dropping the link on the target's next save. Two transactions filing the same NEW address at once are serialised: this function takes
-- pg_advisory_xact_lock(hashtext('employee_email:' || lower(btrim(address)))) before its email_conflict check, and the email trigger
-- (check_employee_email_uniqueness, restated in 20261230100000) takes the same lock for each newly added address before its own lookup. The
-- check is a fresh statement after the lock, so it sees the other writer's commit: here it returns email_conflict, in the trigger it raises
-- unique_violation (no unique constraint spans email and emails[]; the lock is what prevents the duplicate). Row locks come first, the
-- advisory lock after them, in this function and in an HR save alike.
--
-- SYSTEM ACTOR: the built-in automation account (lib/system-actor.ts) is never linked: forbidden, by uuid equality (every spelling of the
-- id that Postgres accepts is the same uuid). ISOLATION: the holder re-read needs READ COMMITTED; any other level raises P0001
-- link_isolation before anything is locked (pattern: 20261019121900_storage_retirements.sql).
--
-- Terminal employee statuses (a copy of EMPLOYEE_INACTIVE_STATUSES): dismissed, backout, resigned, awol_permanent, deceased.
-- SECURITY DEFINER (writes profiles + employees across RLS), pinned search_path, EXECUTE to service_role only.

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
    SELECT id, status, roles FROM public.profiles WHERE id IN (p_actor_id, p_account_id) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id   THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_have_actor := true; END IF;
    IF v_pr.id = p_account_id THEN v_c_status := v_pr.status; v_c_roles := v_pr.roles; v_have_acct  := true; END IF;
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
