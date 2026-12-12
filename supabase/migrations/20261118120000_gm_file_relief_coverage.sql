-- Recording a relief guard on a DAR commits ALL-OR-NOTHING (#1623, PR 4b, migration A of 4b).
--
-- PURPOSE. The DAR page's "relief arrived" form used to file the loan and its coverage record in TWO requests
-- (app/dashboard/manhour/dar/[detachment_id]/[date]/actions.ts): `submitMovement` filed the on_duty_borrowed movement and flipped /
-- moved the guard; a SEPARATE request inserted the dar_relief_coverage row; a failure of that insert ran a best-effort DELETE of the
-- movement and a status revert, and a retry could answer "already recorded" for a record that had been cancelled or lost.
-- gm_file_relief_coverage does the whole filing in ONE call = ONE transaction (any raise removes the movement, the status flip, the
-- detachment move, the audit rows and the coverage row together; there is no compensation to fail):
--   1. actor gate (42501) and payload validation (22023), before any write;
--   2. lock the relief guard's employees row FOR UPDATE (P0002 when missing or RLS-hidden), so two identical submissions serialize;
--   3. IDEMPOTENCY, the M2 rule (owner, 2026-11-11): look for the coverage row of the same key (dar_entry_id, relief_guard_id,
--      relief_arrived_at; ORDER BY created_at, id LIMIT 1). Its linked movement L counts as LIVE when L exists (the FK is ON DELETE
--      SET NULL, so the link can be NULL), is not cancelled / withdrawn, belongs to the same guard, its detachment_id (the guard's
--      home, as the action sends it) equals p_coverage.source_detachment_id AND its borrowed_to_detachment_id equals the borrowing
--      destination this filing would write (p_movement.row.borrowed_to_detachment_id; NULL equals only NULL: IS NOT DISTINCT FROM; owner
--      decision X3, 2026-11-12). LIVE => {"status":"already_recorded"}, nothing written.
--      Not live (cancelled, withdrawn, NULL link, other guard, other home, OTHER DESTINATION) => the filing goes on and the EXISTING row is
--      RE-LINKED. EFFECT of X3: the same coverage key retried with a changed destination (or NULL vs non-NULL, either way) is re-filed and the
--      row re-linked instead of answered already_recorded. When the earlier loan is still open it is not cancelled by this: the new filing
--      parks behind it as a duplicate (same guard, date and home; O23 does not refuse it) and the coverage row is linked to the parked row;
--   4. O23: if the guard has ANY open loan (on_duty_borrowed, review_status borrowed, returned_at NULL) that this filing would NOT park
--      as a duplicate (the duplicate predicate of gm_file_movement step 5: same guard, type, effective_date AND detachment_id,
--      canonical, not cancelled / withdrawn, not a system-filed loan) => {"status":"other_open_loan"}, nothing written. Without this
--      a second open loan for another home would apply and leave prior_status = 'borrowed' (the state the return rule refuses to
--      restore). A same-key open loan still parks as today (coverage saved, linked to the parked movement);
--   5. gm_file_movement(p_movement) runs inside the same call (as the caller); a reply that is not "committed" (today: conflict) is
--      returned unchanged, nothing written, the existing coverage row untouched;
--   6. a new coverage row is INSERTed (explicit column list, created_by = auth.uid()), or the existing one is UPDATEd (O10: BOTH
--      relief_movement_id and source_detachment_id, so the row and its new movement agree; nothing else on the row changes). A zero-row
--      re-link UPDATE raises P0002 and rolls the movement back.
-- Replies: {"status":"committed","id":<movement>,"duplicate_of":<uuid|null>,"applied":<bool>,"coverage_id":<uuid>,"relinked":<bool>};
-- {"status":"already_recorded","id":<movement>,"coverage_id":<uuid>}; {"status":"conflict","current_status":...} (gm_file_movement's reply,
-- passed through); {"status":"other_open_loan"}.
--
-- PAYLOADS. p_movement = the gm_file_movement payload ({row, expected_status[, dup_notes]}); the loan must be for the relief guard
-- (row.guard_id = p_coverage.relief_guard_id), from its home (row.detachment_id = p_coverage.source_detachment_id), movement_type
-- on_duty_borrowed (else 22023). p_coverage keys are a subset of {dar_entry_id, relief_guard_id, source_detachment_id, source_post_id,
-- relief_dispatched_at, relief_expected_at, relief_arrived_at, relief_departed_at, relief_lateness_reason, notes}; required:
-- dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at. RPC-owned keys (id, relief_movement_id, created_by,
-- created_at, updated_at, relief_lateness_minutes, a GENERATED column) are refused (22023), as is any unknown key.
--
-- WHY SECURITY INVOKER. Like gm_file_movement (20261108120000) every statement runs as the signed-in caller, so the same RLS judges it:
-- the coverage INSERT / UPDATE must pass dar_relief_coverage_write_admin (FOR ALL; is_active_user() AND the LEGACY literal
-- profiles.roles @> ARRAY['admin'], 20260520020300:36-39) or the supervisor / coverage policies (20260529010400:160-177). The wrapper
-- adds no authorization and removes none; the body only checks is_active_user() AND is_admin_tier() (42501) like gm_file_movement.
-- A caller in the tier WITHOUT the literal `admin` is refused cleanly by the coverage policy with the whole call rolled back, exactly
-- as today's direct insert would be (real accounts always carry the injected `admin`, mergeAdminRoles(); O26). Rewriting those legacy
-- policies is a separate RLS batch (migration E of 4b), not done here.
--
-- WHY lock_timeout = 5s: the same bounded lock wait as gm_file_movement (PostgREST caps `authenticated` at statement_timeout = 8s).
-- A wait longer than 5 s on the guard row raises 55P03 with nothing written (the app maps it to "busy"). It bounds each lock wait.
--
-- ERROR CODES. Every RAISE below carries an explicit ERRCODE that is not P0001 (pinned by supabase/tests/gm_file_relief_coverage.test.sql),
-- so a P0001 reaching a caller can only be a bug.
--
-- GRANTS (hard rule h28): REVOKE ALL from PUBLIC, anon, authenticated and service_role (the default-privilege migration keeps a
-- service_role grant and the born-closed trigger strips PUBLIC only), then GRANT EXECUTE to authenticated only.
--
-- DEPLOY / ROLLBACK. Additive: no existing code calls it. Apply BEFORE the application that calls it. Prerequisite: gm_file_movement
-- (20261108120000) is live. ROLLBACK (revert the app commit FIRST, then):  DROP FUNCTION IF EXISTS public.gm_file_relief_coverage(jsonb, jsonb);

CREATE OR REPLACE FUNCTION public.gm_file_relief_coverage(p_movement jsonb, p_coverage jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_cov_allowed  constant text[] := ARRAY[
    'dar_entry_id', 'relief_guard_id', 'source_detachment_id', 'source_post_id', 'relief_dispatched_at', 'relief_expected_at',
    'relief_arrived_at', 'relief_departed_at', 'relief_lateness_reason', 'notes'
  ];
  -- Columns this function owns; a coverage payload carrying any of them is refused.
  v_cov_owned    constant text[] := ARRAY[
    'id', 'relief_movement_id', 'created_by', 'created_at', 'updated_at', 'relief_lateness_minutes'
  ];
  v_actor     uuid;
  v_row       jsonb;
  v_key       text;
  v_guard     uuid;
  v_source    uuid;
  v_row_det   uuid;
  v_dest      uuid;
  v_eff       date;
  v_dar       uuid;
  v_arrived   timestamptz;
  v_e_id      uuid;
  v_e_link    uuid;
  v_live      boolean;
  v_relink    uuid;
  v_reply     jsonb;
  v_mv_id     uuid;
  v_cov_id    uuid;
  v_rows      integer;
BEGIN
  -- ---- 1. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: not authorized' USING ERRCODE = '42501';
  END IF;

  -- ---- 2. validation (22023, before any write) --------------------------------------------------------------------------
  IF p_movement IS NULL OR jsonb_typeof(p_movement) <> 'object' OR p_coverage IS NULL OR jsonb_typeof(p_coverage) <> 'object' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: arguments must be JSON objects' USING ERRCODE = '22023';
  END IF;
  v_row := p_movement->'row';
  IF jsonb_typeof(v_row) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement needs a row object' USING ERRCODE = '22023';
  END IF;

  SELECT k INTO v_key FROM jsonb_object_keys(p_coverage) AS k WHERE k = ANY (v_cov_owned) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: coverage key "%" is set by the function and may not be supplied', v_key USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_coverage) AS k WHERE k <> ALL (v_cov_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: coverage key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_coverage->'dar_entry_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_coverage->'relief_guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_coverage->'source_detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_coverage->'relief_arrived_at') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: coverage needs dar_entry_id, relief_guard_id, source_detachment_id and relief_arrived_at'
      USING ERRCODE = '22023';
  END IF;

  -- The movement must be the loan for this relief guard from its home (the shape the DAR action sends). Everything else about the
  -- movement is gm_file_movement's own validation.
  IF v_row->>'movement_type' IS DISTINCT FROM 'on_duty_borrowed' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement must be an on_duty_borrowed loan' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_row->'guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'effective_date') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement row needs guard_id, detachment_id and effective_date' USING ERRCODE = '22023';
  END IF;

  v_guard   := (p_coverage->>'relief_guard_id')::uuid;       -- a malformed value raises 22P02 / 22007 before any write
  v_source  := (p_coverage->>'source_detachment_id')::uuid;
  v_dar     := (p_coverage->>'dar_entry_id')::uuid;
  v_arrived := (p_coverage->>'relief_arrived_at')::timestamptz;
  v_row_det := (v_row->>'detachment_id')::uuid;
  v_dest    := (v_row->>'borrowed_to_detachment_id')::uuid;   -- NULL when the key is absent or JSON null; a malformed value raises 22P02 before any write
  v_eff     := (v_row->>'effective_date')::date;
  IF (v_row->>'guard_id')::uuid IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement guard must be the relief guard' USING ERRCODE = '22023';
  END IF;
  IF v_row_det IS DISTINCT FROM v_source THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement detachment must be the source detachment' USING ERRCODE = '22023';
  END IF;

  -- ---- 3. lock the guard first (a wait longer than 5 s raises 55P03 with nothing written) -------------------------------------
  PERFORM 1 FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): either way nothing is filed.
    RAISE EXCEPTION 'gm_file_relief_coverage: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- 4. idempotency, the M2 rule: already_recorded only for a LIVE linked movement of the same home ------------------------
  SELECT c.id, c.relief_movement_id INTO v_e_id, v_e_link
    FROM public.dar_relief_coverage c
   WHERE c.dar_entry_id = v_dar AND c.relief_guard_id = v_guard AND c.relief_arrived_at = v_arrived
   ORDER BY c.created_at, c.id
   LIMIT 1;
  IF FOUND THEN
    v_live := false;
    IF v_e_link IS NOT NULL THEN
      SELECT m.review_status NOT IN ('cancelled', 'withdrawn')
             AND m.guard_id = v_guard
             AND m.detachment_id IS NOT DISTINCT FROM v_source
             AND m.borrowed_to_detachment_id IS NOT DISTINCT FROM v_dest
        INTO v_live
        FROM public.guard_movement_reports m
       WHERE m.id = v_e_link;
    END IF;
    IF COALESCE(v_live, false) THEN
      RETURN jsonb_build_object('status', 'already_recorded', 'id', v_e_link, 'coverage_id', v_e_id);   -- nothing was written
    END IF;
    v_relink := v_e_id;
  END IF;

  -- ---- 5. O23: another open loan of this guard that the new filing would not park as a duplicate => refuse -----------------
  -- The predicate inside NOT (...) is gm_file_movement step 5 verbatim (IS NOT TRUE, so a NULL submitted_by still counts as "would
  -- not park"). An open loan is the shape the Borrowed Guards page lists: review_status 'borrowed' with no returned_at.
  IF EXISTS (
    SELECT 1
      FROM public.guard_movement_reports r
     WHERE r.guard_id = v_guard
       AND r.movement_type = 'on_duty_borrowed'
       AND r.review_status = 'borrowed'
       AND r.returned_at IS NULL
       AND (r.effective_date = v_eff
            AND r.detachment_id = v_row_det
            AND r.duplicate_of IS NULL
            AND r.review_status NOT IN ('cancelled', 'withdrawn')
            AND NOT (r.submitted_by = v_system_actor AND r.movement_type IN ('assignment_order', 'on_duty_borrowed'))) IS NOT TRUE
  ) THEN
    RETURN jsonb_build_object('status', 'other_open_loan');   -- nothing was written
  END IF;

  -- ---- 6. the movement (gm_file_movement re-locks the same employee row: a no-op inside one transaction) -------------------
  v_reply := public.gm_file_movement(p_movement);
  IF v_reply->>'status' IS DISTINCT FROM 'committed' THEN
    RETURN v_reply;   -- today: conflict. Nothing was written, so the existing coverage row is untouched.
  END IF;
  v_mv_id := (v_reply->>'id')::uuid;

  -- ---- 7. the coverage row: re-link the existing one (O10) or INSERT a new one --------------------------------------------
  IF v_relink IS NOT NULL THEN
    UPDATE public.dar_relief_coverage
       SET relief_movement_id = v_mv_id, source_detachment_id = v_source
     WHERE id = v_relink;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- A zero-row UPDATE returns no error (RLS, or a trigger that returns NULL): the filing must not half-apply.
      RAISE EXCEPTION 'gm_file_relief_coverage: the coverage record was not updated' USING ERRCODE = 'P0002';
    END IF;
    RETURN v_reply || jsonb_build_object('coverage_id', v_relink, 'relinked', true);
  END IF;

  INSERT INTO public.dar_relief_coverage (
    dar_entry_id, relief_guard_id, source_detachment_id, source_post_id, relief_dispatched_at, relief_expected_at,
    relief_arrived_at, relief_departed_at, relief_movement_id, relief_lateness_reason, notes, created_by
  ) VALUES (
    v_dar, v_guard, v_source, (p_coverage->>'source_post_id')::uuid, (p_coverage->>'relief_dispatched_at')::timestamptz,
    (p_coverage->>'relief_expected_at')::timestamptz, v_arrived, (p_coverage->>'relief_departed_at')::timestamptz, v_mv_id,
    p_coverage->>'relief_lateness_reason', p_coverage->>'notes', v_actor
  ) RETURNING id INTO v_cov_id;

  RETURN v_reply || jsonb_build_object('coverage_id', v_cov_id, 'relinked', false);
END
$$;

COMMENT ON FUNCTION public.gm_file_relief_coverage(jsonb, jsonb) IS
  'Atomic relief filing (#1623, PR 4b): locks the relief guard employees row FOR UPDATE, answers already_recorded only for a LIVE linked movement of the same home AND the same borrowing destination (M2 + X3; a cancelled, withdrawn or NULL-link one is re-filed and the existing coverage row RE-LINKED, with source_detachment_id), refuses with other_open_loan when the guard has another open loan the filing would not park as a duplicate, files the on_duty_borrowed movement through gm_file_movement and INSERTs / re-links the dar_relief_coverage row in ONE transaction. Payloads {p_movement = gm_file_movement payload, p_coverage}; RPC-owned coverage keys are refused. SECURITY INVOKER (RLS judges the writes), lock_timeout 5s, EXECUTE for authenticated only.';

REVOKE ALL ON FUNCTION public.gm_file_relief_coverage(jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_relief_coverage(jsonb, jsonb) TO authenticated;

-- ============================================================================================================
-- postcondition: the effect, not the ledger
-- ============================================================================================================
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $verify_relief_coverage$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     constant regprocedure := 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND NOT p.prosecdef AND p.provolatile = 'v'
                    AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN
    problems := problems || 'gm_file_relief_coverage is not SECURITY INVOKER VOLATILE with search_path=public, pg_temp and lock_timeout=5s'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
    problems := problems || 'gm_file_relief_coverage is not EXECUTE-able by authenticated only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'gm_file_relief_coverage postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_relief_coverage$;
