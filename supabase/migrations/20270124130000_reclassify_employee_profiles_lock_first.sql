-- #3153: reclassify_employee/9 locked the employee row (FOR UPDATE) and, much later in section 8, each selected login profile (FOR UPDATE). The guard's
-- accessibility filing (submit_accessibility_report/16, 20270122085000) locks the guard's login profiles FIRST and the employee row second, and the
-- codebase convention is profiles before employees (reset_profile_setup and link_account_to_employee, 20270116150000). HR reclassifying a guard with that
-- guard's login selected while the guard filed was a lock cycle: 40P01, one side failed. This file re-creates the function byte-for-byte from
-- 20270110100100_reclassify_employee_active_gate_opt_out.sql EXCEPT section 1, which now locks the profiles named in p_update_login_account_ids (ordered by id)
-- after the store-group advisory lock and BEFORE the employee row. The section-8 FOR UPDATE re-read stays (the lock is already held, so it never waits).
-- The #2176 opt-out below is carried over unchanged: the active-account gate lint reads it from the latest definition of the function (docs/rls/README.md).
-- Same signature, SET search_path, SECURITY INVOKER and grants (service_role only). The 10-argument wrapper (20261113100000) is not touched.
-- Known exceptions: trg_revoke_account_on_offboard (20260603160001: status UPDATE, then the linked profiles) and sync_accessibility_on_account_link
-- (20260723140000: user_id / linked_user_ids UPDATE, then the linked profiles) lock the employee row first and a profile second, so 40P01 is possible
-- against this function; Postgres aborts one side, nothing is half-written (the revocation commits or rolls back with the status change), and the app
-- maps 40P01 to retry text (lib/employees/reclassify-pure.ts:185).
--
-- active-gate-ok: reclassify_employee — rewrites the roles of the employee's own login accounts (pending ones included, owner 2026-11-28, #2176); it is not a caller gate

CREATE OR REPLACE FUNCTION public.reclassify_employee(
  p_employee_id              uuid,
  p_expected_type            text,
  p_to_type                  text,
  p_reason                   text   DEFAULT NULL,
  p_changed_by               uuid   DEFAULT NULL,
  p_update_login_account_ids uuid[] DEFAULT '{}',
  p_detachment_id            uuid   DEFAULT NULL,
  p_slot_position            text   DEFAULT NULL,
  p_context_detachment_id    uuid   DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- the supervisory titles a slot / supervisor position may carry (lib/employees.ts POSITION_TO_TYPE 'supervisor' leg)
  c_supervisor_titles CONSTANT text[] :=
    ARRAY['Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever'];
  c_operational       CONSTANT text[] := ARRAY['supervisor', 'sa', 'guard'];   -- OPERATIONAL_ROLE_VALUES (types/auth.ts)
  c_terminal          CONSTANT text[] := ARRAY['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'];  -- EMPLOYEE_INACTIVE_STATUSES

  v_emp         record;
  v_det_status  text;
  v_direction   text;
  v_slot_title  text := nullif(btrim(p_slot_position), '');
  v_position    text;
  v_reason      text := nullif(btrim(p_reason), '');
  v_n           int;
  v_slots_removed jsonb := '[]'::jsonb;
  v_slot_added    jsonb := NULL;
  v_roles         jsonb := '[]'::jsonb;
  v_skipped       jsonb := '[]'::jsonb;
  v_acc         uuid;
  v_prof        record;
  v_other       boolean;
  v_preserved   text[];
  v_after       text[];
BEGIN
  -- 0. Arguments -----------------------------------------------------------------------------------------------------
  IF p_employee_id IS NULL OR p_expected_type IS NULL OR p_to_type IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'reclassify_unsupported: employee, expected type and target type are required';
  END IF;
  IF p_expected_type NOT IN ('guard', 'supervisor', 'sa') OR p_to_type NOT IN ('guard', 'supervisor', 'sa') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_unsupported: only guard, supervisor and sa can be reclassified';
  END IF;
  IF p_expected_type = p_to_type THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'reclassify_unsupported: the employee is already of that type';
  END IF;

  v_direction := CASE WHEN p_expected_type = 'guard' THEN 'promote'
                      WHEN p_to_type = 'guard'       THEN 'demote'
                      ELSE 'lateral' END;

  -- Slot title rules (F2)
  IF p_to_type = 'guard' THEN
    IF p_detachment_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_slot_not_allowed: a guard holds no supervisor slot';
    END IF;
    v_slot_title := NULL;
    v_position := 'Security Guard';
  ELSIF p_to_type = 'sa' THEN
    v_slot_title := 'Security Assistant';   -- forced; the caller's title is ignored
    v_position := 'Security Assistant';
  ELSE
    IF v_slot_title IS NOT NULL AND v_slot_title = 'Security Assistant' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_slot_title_invalid: Security Assistant is not a supervisor title';
    END IF;
    IF v_slot_title IS NOT NULL AND NOT (v_slot_title = ANY (c_supervisor_titles)) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_slot_title_invalid: not a chain-of-command title';
    END IF;
    IF p_detachment_id IS NOT NULL AND v_slot_title IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_slot_title_required: choose a chain-of-command title for the slot';
    END IF;
    v_position := coalesce(v_slot_title, 'Supervisor');
  END IF;

  -- 1. Lock order: store-group advisory lock FIRST (as store_groups_lock_first), THEN the login profiles, THEN the employee row ------------------
  IF EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;

  -- #3153: the selected login profiles BEFORE the employee row, the codebase order (profiles, then employees: reset_profile_setup, link_account_to_employee, the
  -- guard's accessibility filing). ORDER BY id so two callers with overlapping selections lock in one order. Section 8 re-reads each profile FOR UPDATE: already held here.
  PERFORM 1
     FROM public.profiles p
    WHERE p.id = ANY (SELECT DISTINCT a FROM unnest(coalesce(p_update_login_account_ids, '{}'::uuid[])) AS a WHERE a IS NOT NULL)
    ORDER BY p.id
      FOR UPDATE;

  SELECT e.employee_type, e.status, e.guard_code, e.user_id, e.linked_user_ids
    INTO v_emp
    FROM public.employees e
   WHERE e.id = p_employee_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_not_found: employee not found';
  END IF;

  -- 2. Expected-type compare-and-set -----------------------------------------------------------------------------------
  IF v_emp.employee_type IS DISTINCT FROM p_expected_type THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_stale: the employee changed since it was read';
  END IF;

  -- 3. Status guard (F7): demote stays allowed, everything that grants authority is refused for a permanent-out employee
  IF v_direction <> 'demote' AND v_emp.status = ANY (c_terminal) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_terminal_status: a separated employee cannot be promoted or moved';
  END IF;

  IF p_detachment_id IS NOT NULL THEN
    -- FOR NO KEY UPDATE, not FOR SHARE: two calls for DIFFERENT employees at one detachment lock different employee rows, and FOR SHARE
    -- is self-compatible, so with no gapless client (no advisory lock) both could add an SA slot that neither SA check can see. This
    -- serializes reclassify RPC slot adds against each other per detachment, whatever the flag; it stays compatible with the FOR KEY SHARE
    -- the slot insert's FK takes. A concurrent Supervisors-tab roster save (sync_detachment_supervisors) takes no detachment lock, so it
    -- is not serialized with this (tracked in #1805).
    SELECT d.status INTO v_det_status FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_detachment_not_found: detachment not found';
    END IF;
    IF v_det_status = 'terminated' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_detachment_terminated: the store is terminated';
    END IF;
  END IF;
  IF p_context_detachment_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = p_context_detachment_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_detachment_not_found: detachment not found';
  END IF;

  -- 4. F1: the employee's OWN slots go first, on every transition (leftover slots from silent reverts included) ---------
  WITH del AS (
    DELETE FROM public.detachment_supervisors ds
     WHERE ds.employee_id = p_employee_id
    RETURNING ds.detachment_id, ds.position
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', del.detachment_id, 'position', del.position)
                            ORDER BY del.detachment_id), '[]'::jsonb)
    INTO v_slots_removed
    FROM del;

  -- 5. The type + position change, exactly one row -----------------------------------------------------------------------
  UPDATE public.employees
     SET employee_type = p_to_type,
         position      = v_position
   WHERE id = p_employee_id
     AND employee_type = p_expected_type;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_update_failed: expected to change exactly one employee row';
  END IF;

  IF p_to_type IN ('supervisor', 'sa') THEN
    INSERT INTO public.supervisor_profiles (employee_id) VALUES (p_employee_id)
    ON CONFLICT (employee_id) DO NOTHING;
  END IF;

  -- 6. Optional additive slot ----------------------------------------------------------------------------------------------
  IF p_detachment_id IS NOT NULL THEN
    IF p_to_type = 'sa' THEN
      -- explicit, readable refusal; the BEFORE INSERT trigger and the assertion below are the backstops
      IF EXISTS (SELECT 1
                   FROM public.detachment_supervisors ds
                   JOIN public.employees e ON e.id = ds.employee_id
                  WHERE ds.detachment_id = p_detachment_id
                    AND ds.employee_id <> p_employee_id
                    AND (e.employee_type = 'sa' OR ds.position = 'Security Assistant')) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_sa_conflict: that store already has a Security Assistant';
      END IF;
    END IF;

    INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position)
    VALUES (p_detachment_id, p_employee_id, v_slot_title)
    ON CONFLICT (detachment_id, employee_id) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n = 1 THEN
      v_slot_added := jsonb_build_object('detachment_id', p_detachment_id, 'position', v_slot_title);
    END IF;

    -- No OTHER SA holder on the resulting detachment (the uniqueness trigger only fires on slot writes)
    IF p_to_type = 'sa' AND EXISTS (SELECT 1
                                      FROM public.detachment_supervisors ds
                                      JOIN public.employees e ON e.id = ds.employee_id
                                     WHERE ds.detachment_id = p_detachment_id
                                       AND ds.employee_id <> p_employee_id
                                       AND (e.employee_type = 'sa' OR ds.position = 'Security Assistant')) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reclassify_sa_conflict: that store already has a Security Assistant';
    END IF;
  END IF;

  -- 7. History -----------------------------------------------------------------------------------------------------------------
  INSERT INTO public.employee_classification_changes
    (employee_id, guard_code, from_type, to_type, direction, detachment_id, position, reason, changed_by)
  VALUES
    (p_employee_id, v_emp.guard_code, p_expected_type, p_to_type, v_direction,
     coalesce(p_detachment_id, p_context_detachment_id), v_position, v_reason, p_changed_by);

  -- 8. Login roles (F3 / F4) ------------------------------------------------------------------------------------------------------
  FOR v_acc IN
    SELECT DISTINCT a FROM unnest(coalesce(p_update_login_account_ids, '{}'::uuid[])) AS a WHERE a IS NOT NULL ORDER BY a
  LOOP
    v_other := EXISTS (SELECT 1 FROM public.employees o
                        WHERE o.id <> p_employee_id
                          AND (o.user_id = v_acc OR v_acc = ANY (o.linked_user_ids)));
    -- coalesce: user_id may be NULL, and NOT (NULL OR false) is NULL, which would let an unlinked account through
    IF NOT (coalesce(v_acc = v_emp.user_id, false) OR v_acc = ANY (v_emp.linked_user_ids)) THEN
      v_skipped := v_skipped || jsonb_build_object('account_id', v_acc, 'reason', 'not_linked_to_employee');
      CONTINUE;
    END IF;
    IF v_acc IS DISTINCT FROM v_emp.user_id AND v_other THEN
      v_skipped := v_skipped || jsonb_build_object('account_id', v_acc, 'reason', 'linked_to_other_employee');
      CONTINUE;
    END IF;

    SELECT p.roles, p.status INTO v_prof FROM public.profiles p WHERE p.id = v_acc FOR UPDATE;
    IF NOT FOUND THEN
      v_skipped := v_skipped || jsonb_build_object('account_id', v_acc, 'reason', 'no_profile');
      CONTINUE;
    END IF;
    IF v_prof.status = 'inactive' THEN
      v_skipped := v_skipped || jsonb_build_object('account_id', v_acc, 'reason', 'account_deactivated');
      CONTINUE;
    END IF;

    -- withPreservedRbacRoles(prev, computeRolesForEmployeeType(to_type)): operational set first, then everything the
    -- account carries that is NOT operational (super_admin / department_manager / the 'admin' RLS bit / retired roles)
    SELECT coalesce(array_agg(r ORDER BY first_ord), ARRAY[]::text[]) INTO v_preserved
      FROM (SELECT r, min(ord) AS first_ord
              FROM unnest(coalesce(v_prof.roles, ARRAY[]::text[])) WITH ORDINALITY AS t(r, ord)
             WHERE NOT (r = ANY (c_operational))
             GROUP BY r) x;
    v_after := public.operational_roles_for_employee_type(p_to_type) || v_preserved;

    UPDATE public.profiles SET roles = v_after WHERE id = v_acc;
    v_roles := v_roles || jsonb_build_object('account_id', v_acc,
                                             'before', to_jsonb(coalesce(v_prof.roles, ARRAY[]::text[])),
                                             'after',  to_jsonb(v_after));
  END LOOP;

  RETURN jsonb_build_object(
    'from_type', p_expected_type,
    'to_type', p_to_type,
    'direction', v_direction,
    'position', v_position,
    'slots_removed', v_slots_removed,
    'slot_added', v_slot_added,
    'roles', v_roles,
    'skipped_accounts', v_skipped);
END
$$;

REVOKE ALL ON FUNCTION public.reclassify_employee(uuid, text, text, text, uuid, uuid[], uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reclassify_employee(uuid, text, text, text, uuid, uuid[], uuid, text, uuid) TO service_role;
