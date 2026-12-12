-- #2900 PR 7, file A (additive; applied BEFORE the merge): hr_create_employee_v2, the HR "create employee" write as ONE transaction. It inserts the employee AND, when the row has a
-- detachment, the guard's `new_guard` movement; the app used to write that movement in a second request that could fail after the employee was saved (the "movement not recorded" banner).
-- A new name, so the previous deploy (old hr_create_employee + its own new_guard insert, both untouched here) never meets a function that inserts a second movement.
--   * SECURITY DEFINER, first statement _gm_require('section:human-resources'): signed in, active, admin tier AND an HR section editor. That is stricter than what it bypasses (the
--     employees INSERT policy: active + admin tier; both tables have RLS on and not forced, so the owner skips their policies).
--   * POSITIVE column allowlist = the keys parseEmployee returns (the action's `fields`); pinned by a vitest that parses the literal below, so keep it ONE line, sorted. Any other key,
--     `id`, `created_at` and `updated_at` included, is 22023. Every listed column is INSERT-granted to authenticated today (a catalog test asserts it), so DEFINER widens nothing.
--   * Hazard check: the INVOKER triggers that pass `current_user` = owner (employees_created_at_write_once; the movement born-state gate, snapshot guard, ao_control_no, returned_by,
--     return-audit and rbtd-link guards) see the owner here. The row is a fixed shape that each of them accepts for an admin anyway (new_guard, acknowledged, applied, null priors,
--     no ao_control_no / returned_by / link columns); created_at takes the column default (now()), the value the trigger would stamp. JWT-reading triggers still see the caller.
--   * employee_type must equal the type the position implies (22023 otherwise; the CASE below mirrors lib/employees.ts, pinned by a vitest).
--   * A terminated store is refused first, under the store's lock (gm_closed_store_conflict, like hr_apply_employee_posting): reply conflict / store_closed, nothing written.
--   * The licence check is the old body unchanged (path label 'hr_create_employee', the one the app's audit event carries).
-- A failure of the movement insert raises (no handler), so the employee rolls back. Errors keep their SQLSTATE (23505 duplicate guard code, EWL01 ...).
-- BACKOUT: DROP FUNCTION public.hr_create_employee_v2(jsonb, text);   (the old function is untouched; redeploy the previous app first)
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); no table rows are counted.
DO $pre_hrc2$
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public._gm_today_pht()') IS NULL
     OR to_regprocedure('public.licence_is_posting(text, uuid, text, uuid, boolean)') IS NULL
     OR to_regprocedure('public.licence_posting_verdict(uuid, text, boolean, date, date)') IS NULL
     OR to_regprocedure('public.licence_posting_today()') IS NULL OR to_regprocedure('public.licence_posting_mode()') IS NULL
     OR to_regprocedure('public.licence_grant_override(uuid, text, uuid, text, text)') IS NULL OR to_regprocedure('public.licence_can_override()') IS NULL
     OR to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)') IS NULL THEN
    RAISE EXCEPTION 'hr_create_employee_v2: a helper it builds on is missing (20270122110000 / 20261227100100 / 20261111210000 not applied)';
  END IF;
END $pre_hrc2$;

CREATE OR REPLACE FUNCTION public.hr_create_employee_v2(p_row jsonb, p_override_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_allowed constant text[] := ARRAY['address_is_confirmed', 'address_is_current', 'atm_bank_name', 'atm_card_number', 'atm_number', 'barangay', 'bir_tin', 'birth_date', 'build', 'city', 'civil_status', 'contact_number', 'detachment_id', 'distance_from_home', 'educational_attainment', 'email', 'emails', 'employee_type', 'employment_type', 'end_date', 'father_name', 'father_occupation', 'first_name', 'frequency_of_seeing_wife', 'full_name', 'gender', 'gss_number', 'guard_code', 'hdmf_id', 'health', 'height_feet', 'height_inches', 'is_non_confirming', 'language', 'last_name', 'latest_uniform_release', 'latest_vitamins_release', 'linked_user_ids', 'middle_name', 'mode_of_transportation', 'mother_name', 'mother_occupation', 'net_worth', 'personality', 'philhealth_prn', 'photo_url', 'position', 'postal_code', 'pre_orientation_score', 'province', 'regularization_date', 'religion', 'shift', 'skills', 'sss_number', 'start_date', 'status', 'store_id', 'street', 'suffix', 'supervisor_appraisal_score', 'temporary_residence', 'travel_time', 'user_id', 'with_atm', 'writing'];
  v_uid    uuid := (SELECT auth.uid());
  v_key    text;
  v_id     uuid := gen_random_uuid();
  v_mid    uuid;
  v_status text;
  v_det    uuid;
  v_lstate text;
  v_exp    date;
  v_conf   jsonb;
  v_kind   text;
  v_cols   text;
  v_type   text;
BEGIN
  PERFORM public._gm_require('section:human-resources', NULL, NULL);
  IF p_row IS NULL OR jsonb_typeof(p_row) <> 'object' OR p_row = '{}'::jsonb THEN
    RAISE EXCEPTION 'hr_create_employee_v2: row must be a non-empty JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_row) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'hr_create_employee_v2: "%" is not a writable column of employees', v_key USING ERRCODE = '22023';
  END IF;
  v_status := p_row->>'status';
  v_det    := nullif(p_row->>'detachment_id', '')::uuid;
  v_exp    := nullif(p_row->>'license_expiry_date', '')::date;

  -- employee_type must be the type the position implies: an exact mirror of employeeTypeFromPosition(position) in lib/employees.ts (POSITION_TO_TYPE[position] ?? 'guard'; blank or unknown -> guard;
  -- the raw position, no canonicalisation). One WHEN/THEN pair per line: a vitest parses them and asserts they equal POSITION_TO_TYPE, so a position added in TS cannot be refused here.
  -- Without it an HR-only editor could post an on-duty 'Security Guard' as employee_type 'office', which the licence verdict and the employees insert trigger both exempt.
  v_type := CASE p_row->>'position'
    WHEN 'Security Guard' THEN 'guard'
    WHEN 'Reliever' THEN 'guard'
    WHEN 'Detachment Commander' THEN 'supervisor'
    WHEN 'Assistant Detachment Commander' THEN 'supervisor'
    WHEN 'Supervisor' THEN 'supervisor'
    WHEN 'Supervisor Reliever' THEN 'supervisor'
    WHEN 'Safety Marshal' THEN 'guard'
    WHEN 'CCTV' THEN 'guard'
    WHEN 'Security Assistant' THEN 'sa'
    WHEN 'Administrator' THEN 'office'
    WHEN 'Department Manager' THEN 'office'
    WHEN 'Super Admin' THEN 'office'
    WHEN 'Perf Test Fixture' THEN 'office'
    WHEN 'Asst. Detachment Commander' THEN 'supervisor'
    WHEN 'Detachment Head' THEN 'supervisor'
    ELSE 'guard'
  END;
  IF p_row->>'employee_type' IS DISTINCT FROM v_type THEN
    RAISE EXCEPTION 'hr_create_employee_v2: employee_type does not match position' USING ERRCODE = '22023';
  END IF;

  v_conf := public.gm_closed_store_conflict(NULL, NULL, v_status, v_det);   -- locked (FOR SHARE on the store) in THIS transaction, before any write; a create has no current status / store
  IF v_conf IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing inserted; the reply shape of hr_apply_employee_posting
  END IF;

  IF public.licence_is_posting(NULL, NULL, v_status, v_det, true) THEN
    v_lstate := public.licence_posting_verdict(NULL, p_row->>'employee_type', COALESCE((p_row->>'is_placeholder')::boolean, false), v_exp, public.licence_posting_today());
    IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
      v_kind := public.licence_grant_override(v_id, v_status, v_det, p_override_reason, 'hr_create_employee');
    END IF;
    IF v_lstate IN ('expired', 'missing') AND v_kind IS DISTINCT FROM 'override' AND public.licence_posting_mode() = 'enforce' THEN
      RETURN jsonb_build_object('status', 'licence_blocked', 'state', v_lstate, 'licence_expiry_date', v_exp, 'can_override', public.licence_can_override());   -- nothing inserted
    END IF;
  END IF;

  SELECT string_agg(quote_ident(k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(p_row) AS k;
  EXECUTE format(
    'INSERT INTO public.employees (id, %1$s) SELECT $2, %1$s FROM jsonb_populate_record(NULL::public.employees, $1)', v_cols)
    USING p_row, v_id;

  -- R2-B1: a permanent-out status (resigned, dismissed, ...) is a historical create: the employee keeps its detachment, but no new_guard posting is recorded for it (so none lands at a closed store;
  -- gm_closed_store_conflict above already exempts these statuses, which is consistent). v_mid stays NULL and the reply shape is unchanged.
  IF v_det IS NOT NULL AND NOT public.is_permanent_out_status(v_status) THEN
    INSERT INTO public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, submitted_by, reviewer_id, reviewed_at)
    VALUES (v_id, v_det, 'new_guard', public._gm_today_pht(), 'acknowledged', true, v_uid, v_uid, now())
    RETURNING id INTO v_mid;
  END IF;
  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'employee_status', v_status, 'detachment_id', v_det, 'movement_id', v_mid);
END
$fn$;
COMMENT ON FUNCTION public.hr_create_employee_v2(jsonb, text) IS
  'HR create employee (#2900 PR 7): _gm_require(section:human-resources), a positive column allowlist (22023 for any other key, id / created_at / updated_at included), the licence posting check of hr_create_employee, then the employee INSERT and, for a row with a detachment and a status that is not permanent-out, its new_guard movement (a permanent-out create keeps its detachment but records no movement; movement_id is then null) (acknowledged, applied, PHT today, submitted_by = reviewer_id = caller) in the same transaction. Reply {status committed, id, employee_status, detachment_id, movement_id} licence_blocked or conflict (reason store_closed, checked first under the store lock). SECURITY DEFINER, EXECUTE authenticated only.';
REVOKE ALL ON FUNCTION public.hr_create_employee_v2(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.hr_create_employee_v2(jsonb, text) TO authenticated;
