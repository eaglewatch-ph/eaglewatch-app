-- gm_file_movement: opt-in key `require_no_tracker_report` (R3-B1, guard-movement UX PR). The Out-Guards bulk backfill re-checks in the app that a guard has
-- no tracker report, but two admins can both pass that check before either filing commits; a backfill keeps the guard's status, so the second
-- filing also passes the expected_status compare and, with another effective date, the duplicate check, and is applied as a second record.
-- With the key set the function refuses under the guard's row lock (reason report_exists, nothing written). Key absent = behaviour unchanged.
-- Restated from its NEWEST body (20261227100100_licence_posting_wired_paths.sql): the only differences are the new top-level key in the allowlist,
-- step 4b and the COMMENT. Signature, SECURITY INVOKER, search_path, lock_timeout and the grants are carried.

CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_top_allowed  constant text[] := ARRAY['row', 'expected_status', 'dup_notes', 'licence_override_reason', 'require_no_tracker_report'];
  -- Columns this function owns; a row carrying any of them is refused.
  v_owned        constant text[] := ARRAY[
    'id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status',
    'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id',
    'licence_override_reason', 'licence_override_by', 'licence_override_at'
  ];
  v_actor     uuid;
  v_row       jsonb;
  v_key       text;
  v_guard     uuid;
  v_row_det   uuid;
  v_type      text;
  v_eff       date;
  v_target    text;
  v_new_det   uuid;
  v_review    text;
  v_status    text;
  v_cur_det   uuid;
  v_dup       uuid;
  v_dup_notes text;
  v_all       jsonb;
  v_cols      text;
  v_id        uuid;
  v_rows      integer;
  v_conf      jsonb;
  v_lstate    text;
  v_ldate     date;
  v_lkind     text;
  v_lreason   text;
  v_lover     boolean := false;
BEGIN
  -- ---- 1. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_file_movement: not authorized' USING ERRCODE = '42501';
  END IF;

  -- ---- 2. validation (22023, before any write) --------------------------------------------------------------------------
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_file_movement: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p) AS k WHERE k <> ALL (v_top_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: top-level key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;

  v_row := p->'row';
  IF jsonb_typeof(v_row) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_file_movement: row must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF NOT (p ? 'expected_status') OR jsonb_typeof(p->'expected_status') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement: expected_status is required (text or null)' USING ERRCODE = '22023';
  END IF;
  IF p ? 'dup_notes' AND jsonb_typeof(p->'dup_notes') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement: dup_notes must be text' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_row->'guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'movement_type') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'effective_date') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_movement: row needs guard_id, movement_type, detachment_id and effective_date' USING ERRCODE = '22023';
  END IF;

  SELECT k INTO v_key FROM jsonb_object_keys(v_row) AS k WHERE k = ANY (v_owned) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: column "%" is set by the function and may not be supplied', v_key USING ERRCODE = '22023';
  END IF;
  -- Every key must be a real, live column, so the %I quoting in the INSERT below only ever sees catalog names.
  SELECT k INTO v_key
    FROM jsonb_object_keys(v_row) AS k
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                      WHERE a.attrelid = 'public.guard_movement_reports'::regclass
                        AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: "%" is not a column of guard_movement_reports', v_key USING ERRCODE = '22023';
  END IF;
  -- Only the roster import may carry its provenance note (roster_import_movement_record keys on this prefix).
  IF (v_row->>'notes') LIKE 'Auto-filed by roster reseed%' THEN
    RAISE EXCEPTION 'gm_file_movement: the roster-import note prefix is reserved' USING ERRCODE = '22023';
  END IF;

  v_guard   := (v_row->>'guard_id')::uuid;        -- a malformed value raises 22P02 before any write
  v_row_det := (v_row->>'detachment_id')::uuid;
  v_type    := v_row->>'movement_type';
  v_eff     := (v_row->>'effective_date')::date;

  -- Derived apply (D13, D14): inline mirror of public._movement_target_status(); that function is service_role-only.
  v_target := CASE v_type
                WHEN 'request_back_to_duty' THEN NULL
                WHEN 'assignment_order'     THEN 'on_duty'
                WHEN 'on_duty_borrowed'     THEN 'borrowed'
                ELSE v_type
              END;
  IF v_target IS NULL THEN
    RAISE EXCEPTION 'gm_file_movement: movement type "%" applies no status', v_type USING ERRCODE = '22023';
  END IF;
  v_new_det := CASE v_type
                 WHEN 'assignment_order' THEN v_row_det
                 WHEN 'on_duty_borrowed' THEN (v_row->>'borrowed_to_detachment_id')::uuid
               END;
  v_review  := CASE v_type
                 WHEN 'assignment_order' THEN 'deployed'
                 WHEN 'on_duty_borrowed' THEN 'borrowed'
                 ELSE 'acknowledged'
               END;
  v_dup_notes := p->>'dup_notes';
  v_lreason := btrim(p->>'licence_override_reason');

  -- ---- 3. lock the guard (a wait longer than 5 s raises 55P03 with nothing written) --------------------------------------
  SELECT e.status, e.detachment_id INTO v_status, v_cur_det
    FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): either way nothing is filed.
    RAISE EXCEPTION 'gm_file_movement: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- 4. the status the app read must still be the status ---------------------------------------------------------------
  IF v_status IS DISTINCT FROM (p->>'expected_status') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', v_status);   -- nothing was written
  END IF;

  -- ---- 4b. opt-in (bulk backfill): the guard must still have NO tracker report --------------------------------------------------
  -- A backfill documents the status the guard already holds, so two admins filing it for the same guard both pass the status compare above
  -- (the first filing keeps the status) and, with different effective dates, the duplicate check below as well. Under the guard's lock the
  -- second one finds the first one's report here. The statuses and types mirror, exactly, the app re-check in
  -- app/dashboard/admin/deployment/guard-movement/tracker/backfill-actions.ts (review_status set) and ALL_TRACKER_MOVEMENTS in
  -- tracker/categories.ts (ON_LEAVE + DISCIPLINE + OVERDUE + AWOL_NOTICE_SENT movements): keep the three in step.
  IF p->>'require_no_tracker_report' = 'true' AND EXISTS (
       SELECT 1 FROM public.guard_movement_reports r
        WHERE r.guard_id = v_guard
          AND r.review_status IN ('pending', 'needs_review', 'acknowledged', 'flagged', 'approved_back_to_duty')
          AND r.movement_type IN (
            'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave', 'on_paternity_leave', 'on_maternity_leave',
            'on_201_completion_leave', 'on_training_leave',
            'under_investigation', 'awol_confirmed', 'request_back_to_duty', 'suspended',
            'awol_unverified',
            'awol_notice_sent')) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'report_exists');   -- nothing was written
  END IF;

  -- ---- 5. duplicate under the lock ---------------------------------------------------------------------------------------
  -- ONE predicate with lib/movements/duplicate.ts findDuplicateMovement (pinned by duplicate-predicate-parity.test.ts): canonical
  -- rows only, never a cancelled or withdrawn one (Q-A), never a system-filed assignment_order / on_duty_borrowed (the roster
  -- import's returns, the stale-leave sweep's closers: DB mirror of KEEP_NON_SYSTEM_FILED_AOS_OR). Oldest wins (h17: id tiebreak).
  SELECT r.id INTO v_dup
    FROM public.guard_movement_reports r
   WHERE r.guard_id = v_guard
     AND r.movement_type = v_type
     AND r.effective_date = v_eff
     AND r.detachment_id = v_row_det
     AND r.duplicate_of IS NULL
     AND r.review_status NOT IN ('cancelled', 'withdrawn')
     AND NOT (r.submitted_by = v_system_actor AND r.movement_type IN ('assignment_order', 'on_duty_borrowed'))
   ORDER BY r.created_at, r.id
   LIMIT 1;

  -- ---- 5b. closed-store guard (#1778), AFTER the duplicate check and BEFORE the INSERT ----------------------------------------
  -- The store the guard will have is COALESCE(v_new_det, v_cur_det): a status-only filing keeps the current store. A duplicate only
  -- parks the row and writes nothing to the employee, so it is not asked. No confirm flag here: filing onto a closed store is a mistake.
  IF v_dup IS NULL THEN
    v_conf := public.gm_closed_store_conflict(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det));
    IF v_conf IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written (the INSERT has not run)
    END IF;
  END IF;

  -- ---- 5c. expired-licence duty block (plan 2026-11-17): only a filing that POSTS the guard is judged. Report mode labels every posting for the
  -- coverage count and never refuses; enforce refuses a blocked person unless a Deployment editor gave a reason (the issuer decides, never this code).
  IF v_dup IS NULL AND public.licence_is_posting(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det), false) THEN
    SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
    IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
      v_lkind := public.licence_grant_override(v_guard, v_target, COALESCE(v_new_det, v_cur_det), v_lreason, 'gm_file_movement');
    END IF;
    IF v_lstate IN ('expired', 'missing') THEN
      IF v_lkind = 'override' THEN
        v_lover := true;
      ELSIF public.licence_posting_mode() = 'enforce' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
      END IF;
    END IF;
  END IF;

  -- ---- 6. INSERT with a projection that keeps column defaults -------------------------------------------------------------
  -- jsonb_populate_record(NULL::table, ...) alone yields NULL for every omitted column and would override defaults (created_at,
  -- id, updated_at, photo_urls), so only the keys present and non-null are written.
  v_all := (SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
              FROM jsonb_each(v_row) AS e WHERE jsonb_typeof(e.value) <> 'null');
  IF v_dup IS NULL THEN
    v_all := v_all || jsonb_build_object(
      'submitted_by', v_actor, 'reviewer_id', v_actor, 'reviewed_at', now(),
      'review_status', v_review, 'applied_to_status', true,
      'prior_status', v_status, 'prior_detachment_id', v_cur_det);
    IF v_lover THEN
      v_all := v_all || jsonb_build_object('licence_override_reason', v_lreason, 'licence_override_by', v_actor, 'licence_override_at', now());   -- display only (D7)
    END IF;
  ELSE
    -- Parked: nothing applied, the employee is untouched, prior_* stay null.
    v_all := v_all || jsonb_build_object(
      'submitted_by', v_actor, 'reviewer_id', v_actor, 'reviewed_at', now(),
      'review_status', 'needs_review', 'applied_to_status', false, 'duplicate_of', v_dup);
    IF v_dup_notes IS NOT NULL THEN
      v_all := v_all || jsonb_build_object('reviewer_notes', v_dup_notes);
    END IF;
  END IF;

  SELECT string_agg(quote_ident(k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(v_all) AS k;
  EXECUTE format(
    'INSERT INTO public.guard_movement_reports (%1$s) SELECT %1$s FROM jsonb_populate_record(NULL::public.guard_movement_reports, $1) RETURNING id',
    v_cols)
    INTO v_id USING v_all;
  IF v_lover THEN
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, NULL, v_review, v_actor, 'deployment_editor', 'Licence override: ' || v_lreason);
  END IF;

  -- ---- 7. apply, AFTER the INSERT (awol_auto_offramp points closing_movement_id at the newest movement of the last hour) ----
  IF v_dup IS NULL THEN
    PERFORM public.licence_note_applied_op(v_id, NULL, v_guard);   -- provenance ledger: which operation made the change
    IF v_new_det IS NOT NULL THEN
      UPDATE public.employees SET status = v_target, detachment_id = v_new_det WHERE id = v_guard;
    ELSE
      UPDATE public.employees SET status = v_target WHERE id = v_guard;
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- A zero-row UPDATE returns no error (RLS, or a trigger that returns NULL): the filing must not half-apply.
      RAISE EXCEPTION 'gm_file_movement: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'duplicate_of', v_dup, 'applied', v_dup IS NULL);
END
$function$;

REVOKE ALL ON FUNCTION public.gm_file_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement(jsonb) TO authenticated;
COMMENT ON FUNCTION public.gm_file_movement(jsonb) IS $cmt$Atomic admin movement filing (#1623): locks the guard employees row FOR UPDATE, compares expected_status (conflict = nothing written), checks for a duplicate (ignoring cancelled / withdrawn / system-filed AO rows), INSERTs the guard_movement_reports row and flips employees.status (+ detachment for assignment_order / on_duty_borrowed) in ONE transaction. Payload {row, expected_status, dup_notes, licence_override_reason, require_no_tracker_report (opt-in: refuses with reason report_exists when the guard already has a tracker report)}; status, detachment move, review_status and RPC-owned columns are derived here, never accepted. SECURITY INVOKER (RLS judges the writes), lock_timeout 5s, EXECUTE for authenticated only.$cmt$;
