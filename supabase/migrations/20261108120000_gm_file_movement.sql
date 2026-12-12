-- Guard Movement filings commit ALL-OR-NOTHING (#1623, PR 4, migration 1 of 3).
--
-- PURPOSE. `submitMovement` (lib/movements/submit.ts) and `createAOLikeMovement` (guard-movement/actions.ts) used to file an
-- admin movement in TWO requests: INSERT into guard_movement_reports, then a separate UPDATE of employees.status. Between the
-- two a roster import (or another filing) could move the guard, so the movement kept a stale `prior_status` / `prior_detachment_id`
-- and the flip overwrote a newer status; a failed or zero-row UPDATE left the movement filed but the guard unsynced
-- (`statusSyncFailed`). gm_file_movement does the whole filing in ONE call = ONE transaction:
--   1. lock the guard's employees row FOR UPDATE (first statement after validation), so a concurrent import / filing waits;
--   2. compare the status the app read (`expected_status`): not equal => {"status":"conflict","current_status":...}, NOTHING written;
--   3. duplicate check under the lock (same guard, type, effective_date, detachment; canonical rows only; cancelled and withdrawn
--      rows are ignored; system-filed assignment_order / on_duty_borrowed rows are ignored);
--   4. INSERT the movement (a duplicate is parked: needs_review, applied false, employee untouched);
--   5. otherwise UPDATE employees (status, and the detachment for assignment_order / on_duty_borrowed). 0 rows or any error (CHECK,
--      status triggers: episodes, AWOL off-ramp, offboarding, status audit) RAISEs and rolls the INSERT back.
-- Returns {"status":"committed","id":<uuid>,"duplicate_of":<uuid>|null,"applied":<bool>}.
--
-- Payload `p`: {row:{...}, expected_status:<text|null>, dup_notes:<text>} and NOTHING else (any other top-level key => 22023).
--   row              the movement columns the app already builds (parseMovementPayload columns, photo_urls, attachment URLs,
--                    training_warning, ao_* ...). guard_id, movement_type, detachment_id and effective_date are required.
--                    JSON-null keys are dropped so the column default applies (created_at, id, updated_at, photo_urls ...).
--   expected_status  REQUIRED key (JSON null = "the guard had no status"); the status the app read.
--   dup_notes        reviewer_notes of a parked duplicate (DUP_AUTOFLAG_NOTES).
-- DERIVED here, never accepted (a movement can not be filed with a status or review state of its own choosing):
--   target status    inline mirror of public._movement_target_status() (that function is service_role only; the mirror is pinned
--                    to it by supabase/tests/gm_file_movement.test.sql and to statusForMovement() by a vitest): assignment_order
--                    -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> none (REFUSED: it applies no status),
--                    every other type is its own status.
--   detachment move  assignment_order -> row.detachment_id; on_duty_borrowed -> row.borrowed_to_detachment_id when set.
--   review_status    assignment_order -> deployed, on_duty_borrowed -> borrowed, else acknowledged.
--   RPC-owned columns (id, created_at, submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status, prior_status,
--   prior_detachment_id, duplicate_of, cancelled_*, cancel_reason, withdrawn_*, resulting_movement_id) are set here; a row that
--   carries one is refused (22023), as is any key that is not a column of guard_movement_reports. submitted_by = reviewer_id =
--   auth.uid(); reviewed_at = the DB clock (now()), the same transaction start as created_at, the movement audit entry and the
--   employees_status_audit row. prior_* come from the LOCKED row. A note that starts "Auto-filed by roster reseed" is refused
--   (22023): only the import may carry that provenance (roster_import_movement_record keys on it).
--
-- WHY SECURITY INVOKER. Siblings gm_commit_transition (20261012100000) and bulk_apply_guard_movement (20260602120000) are INVOKER
-- for this exact insert + flip. Every statement runs as the signed-in caller, so the same RLS judges it ("employees: admin_update",
-- "gmv: insert own"): the caller gains no privilege and INVOKER column guards (invariant 17: judged on current_user) keep working.
-- A DEFINER body would move the write authorization out of RLS (20260908000000 argues that trade is bad). The body also checks
-- is_active_user() AND is_admin_tier() explicitly and refuses a caller with no user (42501).
--
-- WHY lock_timeout = 5s. PostgREST caps `authenticated` at statement_timeout = 8s and the connection default lock_timeout is the
-- authenticator's 8s (prod rolconfig read 2026-11-06), a tie between 55P03 and 57014. The function's own SET clause is in force from
-- the first statement, is restored on return and shows in proconfig. It bounds EACH lock acquisition, not the total elapsed time;
-- a guard in the middle of a roster-import chunk fails fast (55P03 or 57014, both rolled back and mapped to "busy" by the app).
--
-- NO AUTOMATIC RETRY by any caller: a `conflict` means nothing was saved; the user re-files after re-checking the guard.
--
-- GRANTS (hard rule h28): REVOKE ALL from PUBLIC, anon, authenticated and service_role (the default-privilege migration keeps a
-- service_role grant and the born-closed trigger strips PUBLIC only), then GRANT EXECUTE to authenticated only.
--
-- DEPLOY / ROLLBACK. Additive: old code never calls it. Apply BEFORE the application that calls it (the app falls back to nothing:
-- a missing function is a refusal). ROLLBACK (revert the app commit FIRST, then):  DROP FUNCTION IF EXISTS public.gm_file_movement(jsonb);

CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_top_allowed  constant text[] := ARRAY['row', 'expected_status', 'dup_notes'];
  -- Columns this function owns; a row carrying any of them is refused.
  v_owned        constant text[] := ARRAY[
    'id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status',
    'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id'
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

  -- ---- 7. apply, AFTER the INSERT (awol_auto_offramp points closing_movement_id at the newest movement of the last hour) ----
  IF v_dup IS NULL THEN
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
$$;

COMMENT ON FUNCTION public.gm_file_movement(jsonb) IS
  'Atomic admin movement filing (#1623): locks the guard employees row FOR UPDATE, compares expected_status (conflict = nothing written), checks for a duplicate (ignoring cancelled / withdrawn / system-filed AO rows), INSERTs the guard_movement_reports row and flips employees.status (+ detachment for assignment_order / on_duty_borrowed) in ONE transaction. Payload {row, expected_status, dup_notes}; status, detachment move, review_status and RPC-owned columns are derived here, never accepted. SECURITY INVOKER (RLS judges the writes), lock_timeout 5s, EXECUTE for authenticated only.';

REVOKE ALL ON FUNCTION public.gm_file_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement(jsonb) TO authenticated;
