-- A contact-number REPLACE during an account link holds the Human Resources edit right from before its check to its commit (#3476, R4-B1 of #3469).
--
-- WHAT. public.link_account_to_employee keeps its exact signature, grants and every check of 20270201123000_link_account_replace_contact_number.sql.
-- ONE change: when p_patch.replace_contact_number is set (a non-blank number after btrim), the call takes the shared advisory key
-- K = hashtextextended('website_leads_edit_right', 0) right after the argument validation (step 0) and BEFORE the profile locks (step 1), as its own
-- statement. The step-1 HR-right check and the step-3 re-check stay; they now run with K held.
--
-- WHY. The HR right is read from admin_section_restrictions. A restriction editor can INSERT a `human-resources` write restriction for the actor's only
-- classification and leave it UNCOMMITTED: the link's checks (a plain read of committed rows) cannot see it, the editor then commits before the link's
-- employees UPDATE, and the number is written after the right was revoked. The restriction writers already take K EXCLUSIVELY in the statement trigger
-- trg_admin_section_restrictions_lock_edit_right (20270116100700_website_leads_scaffold_client_rpc.sql: website_leads_lock_edit_right(), before the
-- statement touches any row, held to the end of the writer's transaction), and website_leads_scaffold_client and the IAS void retry
-- (20270126110200_ias_void_source_retry.sql) already take it SHARED before their check. The replace now does the same, so the two serialise either way round:
--   * a restriction write PENDING when the replace starts: the replace waits on K, and the checks that follow are separate statements that, under READ
--     COMMITTED (step 0 already refuses anything else, link_isolation), take a fresh snapshot after the wait, so the committed restriction is seen and the
--     replace is refused forbidden/contact_number;
--   * a restriction write that starts AFTER the replace took K: it waits for the link's commit or rollback, so no restriction can commit between the
--     check and the write of the number (the revocation is then ordered after the link, as if it had arrived one instant later).
-- A restriction DELETE takes no K (it only grants the right); a link WITHOUT a replace takes no K and is not slowed or blocked by a restriction editor.
--
-- LOCK ORDER (no cycle): K shared -> the actor's and the account's profile rows (id order) -> employee rows (id order) -> the per-address email key.
-- Restriction writers take K first, in a statement trigger, and then lock nothing the link holds (no profile or employee row, no email key); no SQL function
-- writes admin_section_restrictions. A profile or employee writer that holds its row never takes K, so it cannot close a cycle with the link.
--
-- ROLLBACK. Re-apply the previous body (20270201123000_link_account_replace_contact_number.sql): CREATE OR REPLACE with the same signature, then the same
-- REVOKE / GRANT below. No data change to undo.
--
-- Grants: CREATE OR REPLACE keeps the ACL; the REVOKE / GRANT below restate it (service_role only), as every earlier body did.

-- Body of 20270201123000 plus the shared K lock for a replace (marked 'K (#3476)' below).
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
  v_a_cls     text[];
  v_c_status  text;
  v_c_roles   text[];
  v_c_stamp   timestamptz;
  v_c_contact text;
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
  v_replace_phone text;
  v_patch_keys CONSTANT text[] := ARRAY['first_name','middle_name','last_name','suffix','contact_number','position','employment_type','add_email','replace_contact_number'];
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
  -- replace: the new number (trimmed; blank = no replace) needs the number on file the admin saw (string or null), else the request is
  -- malformed and nothing is written (fail closed).
  v_replace_phone := NULLIF(btrim(p_patch ->> 'replace_contact_number'), '');
  IF p_expect ? 'contact_number' AND jsonb_typeof(p_expect -> 'contact_number') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
  IF v_replace_phone IS NOT NULL AND NOT (p_expect ? 'contact_number') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
  IF p_expect ? 'profile_contact_number' AND jsonb_typeof(p_expect -> 'profile_contact_number') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'link_expect_invalid';
  END IF;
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

  -- K (#3476): a replace holds the HR edit right from here to the commit. A restriction writer takes K exclusively in its statement trigger before it
  -- writes, so a pending write is waited for here and a later one waits for this transaction. A separate statement on purpose: under READ COMMITTED (checked
  -- in step 0) every statement after this wait reads a fresh snapshot, so a restriction committed meanwhile is seen by the checks below. A link without a
  -- replace takes no K.
  IF v_replace_phone IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));
  END IF;

  -- ---- 1. lock the actor's and the account's profiles together, in id order ---------------------------------------------------
  FOR v_pr IN
    SELECT id, status, roles, admin_classifications, profile_form_submitted_at, contact_number FROM public.profiles WHERE id IN (p_actor_id, p_account_id) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id   THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_a_cls := v_pr.admin_classifications; v_have_actor := true; END IF;
    IF v_pr.id = p_account_id THEN v_c_status := v_pr.status; v_c_roles := v_pr.roles; v_c_stamp := v_pr.profile_form_submitted_at; v_c_contact := v_pr.contact_number; v_have_acct  := true; END IF;
  END LOOP;

  IF NOT v_have_actor OR v_a_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_a_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL, 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
  END IF;
  -- replace: the HR form's rule, checked here with K held since step 0 and under the actor's profile lock (the app checked it earlier, so a revocation
  -- in between must not slip through; a restriction write still pending is waited for at K): super admin / department manager, or some
  -- classification with no all/write restriction on human-resources (the SQL twin of
  -- canEditSection, resignation_section_edit_ok). Refused => nothing written.
  IF v_replace_phone IS NOT NULL
     AND NOT (v_a_roles && ARRAY['super_admin', 'department_manager']::text[]
              OR public.resignation_section_edit_ok(v_a_cls, 'human-resources')) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', 'contact_number', 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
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
    -- the number on file must still be the one the admin saw (a replace always sends it; an unticked offer sends it too)
    WHEN p_expect ? 'contact_number'
         AND COALESCE(btrim(v_t.contact_number), '') IS DISTINCT FROM COALESCE(btrim(p_expect ->> 'contact_number'), '') THEN 'contact_number'
    -- and the account's typed number the one the admin saw
    WHEN p_expect ? 'profile_contact_number'
         AND COALESCE(btrim(v_c_contact), '') IS DISTINCT FROM COALESCE(btrim(p_expect ->> 'profile_contact_number'), '') THEN 'profile_contact_number'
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

  -- replace: the HR right once more, now that every wait is over (the employee rows and the per-address lock): the check in step 1 ran before
  -- those waits. K has been held since step 0, so no restriction write can commit from there to the end of this transaction (a pending one was waited
  -- for at K); this re-check stays as the second line of defence for the rows read before the later waits. The actor's profile has been locked since
  -- step 1, so v_a_roles / v_a_cls are current; this statement reads the restriction table afresh. Nothing is written.
  IF v_replace_phone IS NOT NULL
     AND NOT (v_a_roles && ARRAY['super_admin', 'department_manager']::text[]
              OR public.resignation_section_edit_ok(v_a_cls, 'human-resources')) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', 'contact_number', 'employee_status', NULL, 'granted_roles', NULL, 'moved_from', '[]'::jsonb);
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
      contact_number  = CASE WHEN v_replace_phone IS NOT NULL THEN v_replace_phone
                             WHEN NULLIF(btrim(p_patch ->> 'contact_number'), '') IS NOT NULL AND COALESCE(btrim(e.contact_number), '') = '' THEN p_patch ->> 'contact_number' ELSE e.contact_number END,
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
