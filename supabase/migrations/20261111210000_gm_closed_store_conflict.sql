-- Closed-store guard on Guard Movement reverts (#1778, PR 3a): a write may not NEWLY put a working guard on a terminated store.
--
-- PURPOSE. A revert (cancel a deployed / acknowledged Assignment Order, undo a returned loan, undo an acknowledged exit), a manual
-- "Return now", a filing and a Guard Request cancel / undo-approval restored guards to a store with no look at that store's state, so a
-- guard could be put back on a store that had been closed (detachments.status = 'terminated') in the meantime. The comment in
-- planEmployeePatch that "ON DELETE SET NULL fired" was wrong: detachments are retired to 'terminated', never deleted. This migration adds
-- ONE shared predicate and calls it, under the guard's row lock and before anything is written, from every 3a writer:
--   gm_commit_transition                   (revert + apply employee patch)
--   gm_file_movement                       (filings)
--   gm_return_borrowed                     (NEW, atomic manual "Return now")
--   gm_restore_guard_after_request_revert  (NEW, Guard Request cancel / undo-approval restore of the guard alone)
--   gm_revert_request_restoring_guard      (NEW, the same restore AND the request's own status change in ONE transaction)
-- and gates the last-store fallback of v_employees_with_effective_detachment so a store-less ACTIVE guard no longer shows as still posted
-- on the closed store they were restored away from. The batch / cron / import / HR writers are PR 3b (migration 20261111220000).
--
-- THE "NEWLY" RULE. With cur_* the locked employees row and new_* what the write would leave behind, there is a conflict iff
--     NOT is_permanent_out_status(new_status)                            -- NULL new_status counts as not-inactive
--     AND new_det is a terminated detachment                             -- NULL / unknown new_det never conflicts
--     AND (new_det IS DISTINCT FROM cur_det                              -- arm 1: the guard MOVES onto the closed store
--          OR is_permanent_out_status(cur_status))                       -- arm 2: a LEGACY permanent-out row revived onto it
-- so a guard merely sitting on a closed store with an active status can still take a leave, be flagged, etc. Arm 2 only describes rows
-- that predate tr_employees_episode_lifecycle (which NULLs the store on every flip to a permanent-out status) or were written around it.
--
-- THE GUARANTEE, EXACTLY. The helper takes a bounded FOR SHARE lock on the store row, so it serializes with a termination of that store:
-- if the writer locked first, the termination waits and then commits on top of the new assignment; if the termination locked first, the
-- writer waits and reads 'terminated', so it is refused. That delivers "never restore a guard onto an ALREADY terminated store". It does
-- NOT deliver "a terminated store can never have active guards": the termination trigger checks authority and dates, not guards, and
-- takes no employee lock (the closed-store anomaly keeps reporting those). Lock order: guard employees row (FOR UPDATE) ->
-- store row (FOR SHARE, inside the helper) -> movement row, as gm_commit_transition does it (its closed-store check runs before
-- gm_apply_update locks the movement row); gm_return_borrowed locks its loan row before it asks the helper (guard -> loan -> store).
-- Both are harmless: every writer takes the guard row first, so two writers never interleave, and set_detachment_status locks its
-- stores ORDER BY id and never touches employees or movements, so no employee <-> detachment cycle exists.
--
-- AUTHORIZATION OF THE HELPER (INVOKER, no definer-grant-ok exemption). gm_closed_store_conflict is VOLATILE SECURITY INVOKER: a locking
-- SELECT is rejected in a STABLE function, and as INVOKER it adds no privilege. A caller sees only what the detachments read policy
-- shows (active users) and can take the FOR SHARE lock only where the detachments UPDATE policies admit them (admin_update, or sa_update
-- for an SA of the store's client); under RLS a FOR SHARE that is not permitted silently locks nothing, so the helper reads the row with
-- a plain select FIRST and keeps that answer when the lock returns no row: the refusal is never lost, only the serialization. Every
-- legitimate caller (the INVOKER writers below) already passed an employees FOR UPDATE, whose policy employees: admin_update is the same
-- is_active_user() AND is_admin_tier(). p_lock := false reads the state with no lock (dry runs, TS probes).
--
-- EFFECTIVE STORE per writer (the store the row will actually have AFTER the write):
--   gm_commit_transition   the patch's detachment_id when the key is present, else the guard's current store
--   gm_file_movement       COALESCE(v_new_det, v_cur_det), evaluated ONLY when v_dup IS NULL (a duplicate parks the row, employee untouched)
--   gm_return_borrowed     the loan's prior_detachment_id (NULL = no store)
--   gm_restore_...         p_restore_det for a transfer (p_restore_det_given), else the guard's current store
--
-- REPLY CONTRACT (nothing written): {"status":"conflict","reason":"store_closed","detachment_id","detachment_name","end_date"}. The
-- existing guard_status and bare conflict replies keep their shape and take precedence. gm_commit_transition and the two new functions
-- honor the payload flag unassign_if_store_closed: with a hit the planned status is written and detachment_id = NULL, and the committed
-- reply adds store_closed_unassigned: <detachment uuid>. gm_commit_transition honors the flag ONLY on a reverting transition
-- (acknowledged -> cancelled|pending, flagged -> pending|cancelled|withdrawn, deployed -> cancelled, borrowed -> cancelled, the edges of
-- isRevertingTransition, lib/movements/status-transitions.ts); on any other transition (acknowledge, flag, a crafted request) the flag is
-- ignored and the refusal stands. gm_file_movement has no flag: filing onto a closed store is a mistake. A junk flag raises 22P02 before
-- any write.
--
-- WHAT IS REPLACED, from the repo's latest migration (A1 baseline 2026-11-10: md5(pg_get_functiondef), proconfig, proacl of every 3a
-- function and the view MATCH prod, so the repo files are the live definitions), every SET carried (h33), every ACL re-asserted:
--   gm_commit_transition   20261108120200 + hunks (a) 'unassign_if_store_closed' joins the employee-key allowlist, (b) the closed-store check
--                          after the guard_status compare, (c) detachment_id = NULL when the flag was honored, (d) the reply field.
--                          SET search_path = public, pg_temp; SET lock_timeout = '5s'; ACL authenticated + service_role.
--   gm_file_movement       20261108120000 + the check between the duplicate lookup and the INSERT. SET search_path = public, pg_temp;
--                          SET lock_timeout = '5s'; COMMENT kept; ACL AUTHENTICATED ONLY (REVOKE ALL FROM PUBLIC, anon, authenticated,
--                          service_role; GRANT EXECUTE TO authenticated), exactly as live.
--   v_employees_with_effective_detachment  20260915190000 (the live definition) with ONE edit: the last-store lateral join `lce` is gated to
--                          the five permanent-out statuses (the view's own end-date CASE list). security_invoker = true and GRANT SELECT TO
--                          authenticated restated. After it an ACTIVE store-less guard has effective_detachment_id / _name NULL (the HR
--                          list, bulk selection and CSV already render NULL as no store); a resigned / dismissed guard still shows their
--                          last posting.
--   gm_return_borrowed / gm_restore_guard_after_request_revert / gm_revert_request_restoring_guard / gm_closed_store_conflict: new. All INVOKER, search_path = public, pg_temp,
--   lock_timeout = '5s', ACL REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated, service_role. gm_return_borrowed is the
--   atomic version of the old two unlocked writes of returnBorrowedMovement and, unlike them, only acts on a loan whose guard is
--   STILL 'borrowed' (the cron's own condition): a guard who resigned meanwhile answers not_borrowed and is never revived to on_duty
--   (deliberate behaviour change). An already-returned loan answers already_returned first (idempotent double click).
--
-- DEPLOY. Production gets this migration BEFORE the application commit (the app calls the new functions and sends the flag); old app code
-- against the new SQL keeps working (no flag = a refusal reply the old mapper reads as a bare conflict, nothing written; the old direct
-- writes of Return now / Guard Request cancel stay unguarded for those minutes). Apply and merge in the same sitting.
--
-- ROLLBACK (the ORDER matters; if 3b is applied, roll 3b back first, 3a's helper must have no other caller). Scripted and rehearsed by
-- scripts/sql-arms/20261111210000-closed-store-rollback.mjs, which also runs step 0 first:
--   0. PRECONDITION: SELECT p.oid::regprocedure FROM pg_proc p WHERE p.prosrc ILIKE '%gm_closed_store_conflict%' AND p.proname NOT IN
--      ('gm_closed_store_conflict','gm_commit_transition','gm_file_movement','gm_return_borrowed','gm_restore_guard_after_request_revert',
--      'gm_revert_request_restoring_guard','auto_close_ended_detachment')
--      (auto_close_ended_detachment, #1773: its source only NAMES the helper, in to_regprocedure() and a prosrc LIKE probe, to test that it exists; it never calls it;
--      without the helper it answers the fail-safe hold writer_guard_missing)
--      must return ZERO rows, else stop (plpgsql resolves names lazily, the DROP would break the caller at call time).
--   1. revert the APPLICATION commit first (it sends the flag, calls the two new functions and reads the no-store view; the old
--      allowlist refuses the flag with 22023).
--   2. gm_file_movement back to 20261108120000 (it calls the helper, so it goes BEFORE the helper drop), settings + COMMENT + ACL:
--        sed -n '56,240p;242,246p' supabase/migrations/20261108120000_gm_file_movement.sql   (CREATE OR REPLACE .. $$; then COMMENT, REVOKE, GRANT)
--   3. gm_commit_transition back to 20261108120200 (lock_timeout + ACL included):
--        sed -n '47,170p;172,173p' supabase/migrations/20261108120200_gm_commit_transition_expected_status.sql
--   4. DROP FUNCTION public.gm_return_borrowed(uuid, boolean); DROP FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb,
--      jsonb, uuid, uuid, boolean, boolean) FIRST (it calls the restore function), then DROP FUNCTION
--      public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean); the view back to 20260915190000 (reloptions + grant re-asserted; an active store-less guard shows the last store
--      again, the pre-3a behaviour):
--        sed -n '32,173p;179p' supabase/migrations/20260915190000_employee_office_cohort_lens.sql
--   5. DROP FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) LAST.
--
-- OUT OF THE GUARANTEE (PR body): merge_detachment(src, dst) moves every employee of src to dst (service_role only, no app caller); direct
-- SQL / service-role edits outside the listed writers. The remaining writers (cron, bulk apply / undo, reseed, materialize, HR forms,
-- revert_awol_unverified, apply_awol_unverified, DMC placeholders) are PR 3b.
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created (functions, the view's reloptions and
-- grants); it names no production row and holds on a from-zero replay exactly as on production.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the shared predicate
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_closed_store_conflict(
  p_cur_status text, p_cur_det uuid, p_new_status text, p_new_det uuid, p_lock boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_status text;
  v_name   text;
  v_end    date;
BEGIN
  IF p_new_det IS NULL OR public.is_permanent_out_status(p_new_status) THEN
    RETURN NULL;
  END IF;
  IF NOT (p_new_det IS DISTINCT FROM p_cur_det OR public.is_permanent_out_status(p_cur_status)) THEN
    RETURN NULL;
  END IF;

  -- plain read first: the state answer survives an RLS-restricted caller whose FOR SHARE below locks nothing
  SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
  IF NOT FOUND THEN
    RETURN NULL;   -- unknown or invisible detachment: never a conflict at the predicate level (the employees FK judges unknown ids)
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_new_det FOR SHARE;   -- bounded by lock_timeout; a no-op under RLS
    -- re-read after the lock wait: READ COMMITTED sees a termination that committed while we waited
    SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_status IS DISTINCT FROM 'terminated' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('detachment_id', p_new_det, 'detachment_name', v_name, 'end_date', v_end);
END
$$;

COMMENT ON FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) IS
  'Closed-store predicate (#1778): NULL, or {detachment_id, detachment_name, end_date} when the write would NEWLY put a not-permanently-out guard on a terminated store (resulting store differs from the current one, or the current status is permanent-out). p_lock (default true) takes a bounded FOR SHARE lock on the store row so a concurrent termination serializes with the write; false only reads. VOLATILE SECURITY INVOKER: adds no privilege.';

REVOKE ALL ON FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. gm_commit_transition: the 20261108120200 body plus the closed-store check (hunks marked "0b" and the flag in step 2 / the reply)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_cur_status text;
  v_cur_det    uuid;
  v_link_result text := NULL;
  v_to         text;
  v_unassign   boolean := false;
  v_conf       jsonb;
  v_unassigned uuid := NULL;      -- the closed store the guard was unassigned from (flag honored)
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- 0. the guard's row lock FIRST (employees -> movement -> linked), then the stale-guard compares ----------------------
  -- For EVERY payload with an employee patch (apply and revert), so a concurrent apply / return and a revert of the same movement
  -- lock in the same order. The compares run only for the keys PRESENT (a revert patch carries none); nothing is written yet.
  IF v_emp IS NOT NULL THEN
    SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det
      FROM public.employees e WHERE e.id = (v_emp->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    IF (v_emp ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp->>'expected_status'))
       OR (v_emp ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (v_emp->>'expected_detachment_id')::uuid) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status',
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;

    -- ---- 0b. closed-store guard (#1778): would this patch NEWLY put a working guard on a terminated store? --------------------
    -- Under the guard's row lock, before anything is written. The flag is parsed here (22P02 on junk, before any write) and honored
    -- ONLY on a reverting transition (the isRevertingTransition edges); on anything else the refusal stands.
    v_unassign := COALESCE((v_emp->>'unassign_if_store_closed')::boolean, false);
    v_to := p->'update'->>'review_status';
    -- COALESCE: an update without review_status (a notes-only edit) leaves v_to NULL, the IN list then answers NULL, and a NULL here
    -- would make `IF NOT v_unassign` below skip the refusal (fail OPEN). No target status is never a reverting transition.
    v_unassign := v_unassign AND COALESCE((v_from, v_to) IN (
      ('acknowledged', 'cancelled'), ('acknowledged', 'pending'),
      ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'),
      ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det,
      CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END,
      CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END);
    IF v_conf IS NOT NULL THEN
      IF NOT v_unassign THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;   -- confirmed: restore the status, leave the guard without a store
    END IF;
  END IF;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  IF v_emp IS NOT NULL THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_unassigned IS NOT NULL      THEN NULL
                           WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role', v_audit->>'reason');

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result)
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. gm_file_movement: the 20261108120000 body plus the check "5b" between the duplicate lookup and the INSERT. ACL: authenticated ONLY.
-- ---------------------------------------------------------------------------------------------------------------------------------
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
  v_conf      jsonb;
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

  -- ---- 5b. closed-store guard (#1778), AFTER the duplicate check and BEFORE the INSERT ----------------------------------------
  -- The store the guard will have is COALESCE(v_new_det, v_cur_det): a status-only filing keeps the current store. A duplicate only
  -- parks the row and writes nothing to the employee, so it is not asked. No confirm flag here: filing onto a closed store is a mistake.
  IF v_dup IS NULL THEN
    v_conf := public.gm_closed_store_conflict(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det));
    IF v_conf IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written (the INSERT has not run)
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

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. gm_return_borrowed: the atomic manual "Return now" (NEW)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- One call = one transaction. Lock order: guard employees row, then the loan, then (inside the helper) the store. INVOKER, so the
-- admin-tier UPDATE policies on employees / guard_movement_reports still decide who may write: a supervisor or guard-role caller is
-- stopped at the employees FOR UPDATE with P0002 and nothing is written. Replies:
--   {status:'returned'[, store_closed_unassigned]}  {status:'already_returned'}  {status:'not_borrowed'}  {status:'conflict', reason:'store_closed', ...}
-- An already-returned loan answers already_returned BEFORE the guard-status check (an idempotent double click: the guard is no longer
-- 'borrowed' by then). A loan that is not an unreturned on_duty_borrowed / borrowed row, or whose guard is no longer 'borrowed'
-- (resigned, dismissed, back on duty by another route), answers not_borrowed and writes nothing.
CREATE OR REPLACE FUNCTION public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_guard      uuid;
  v_m          record;
  v_cur_status text;
  v_cur_det    uuid;
  v_conf       jsonb;
  v_unassigned uuid;
  v_rows       integer;
BEGIN
  IF p_movement_id IS NULL THEN
    RAISE EXCEPTION 'gm_return_borrowed: p_movement_id is required' USING ERRCODE = '22023';
  END IF;

  -- plain read of the guard id (no lock yet): the guard row must be locked BEFORE the loan, the order every other writer uses
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_movement_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
    RAISE EXCEPTION 'gm_return_borrowed: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT m.guard_id, m.movement_type, m.review_status, m.returned_at, m.prior_detachment_id
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not found' USING ERRCODE = 'P0002';
  END IF;

  -- re-verified under the locks
  IF v_m.guard_id IS DISTINCT FROM v_guard OR v_m.movement_type IS DISTINCT FROM 'on_duty_borrowed'
     OR v_m.review_status IS DISTINCT FROM 'borrowed' THEN
    RETURN jsonb_build_object('status', 'not_borrowed');
  END IF;
  IF v_m.returned_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_returned');
  END IF;
  IF v_cur_status IS DISTINCT FROM 'borrowed' THEN
    RETURN jsonb_build_object('status', 'not_borrowed');   -- the guard moved on: never revive them to on_duty
  END IF;

  v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_m.prior_detachment_id);
  IF v_conf IS NOT NULL THEN
    IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
    END IF;
    v_unassigned := (v_conf->>'detachment_id')::uuid;
  END IF;

  UPDATE public.employees e
     SET status = 'on_duty',
         detachment_id = CASE WHEN v_unassigned IS NOT NULL THEN NULL ELSE v_m.prior_detachment_id END
   WHERE e.id = v_guard;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.guard_movement_reports m SET returned_at = now() WHERE m.id = p_movement_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';   -- rolls the employee write back too
  END IF;

  RETURN jsonb_build_object('status', 'returned')
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$$;

COMMENT ON FUNCTION public.gm_return_borrowed(uuid, boolean) IS
  'Atomic manual Return now (#1778): locks the guard employees row then the loan, re-verifies the loan is an unreturned borrowed on_duty_borrowed row and the guard is still borrowed, asks gm_closed_store_conflict for the prior store, then writes status on_duty + store (NULL when p_unassign_if_store_closed was honored) and returned_at together. Replies returned / already_returned / not_borrowed / conflict store_closed. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.gm_return_borrowed(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(uuid, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. gm_restore_guard_after_request_revert: Guard Request cancel / undo-approval restore (NEW)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The TypeScript order is: probe (gm_closed_store_conflict with p_lock := false), then transitionStatus, which calls
-- gm_revert_request_restoring_guard (below; the restore AND the request's status change in ONE transaction), then the movement delete
-- and the request-link clear. A transfer request restores status AND the requester's home store (p_restore_det_given = true); any other
-- request restores the status only and keeps the guard's own store.
-- A guard who is now PERMANENTLY out (resigned, dismissed, backout, awol_permanent, deceased: is_permanent_out_status) is never revived:
-- the function answers {"status":"guard_out"} and writes nothing (R1-F2; the same rule gm_return_borrowed has). It sits BEFORE the
-- closed-store check (R2-F3): nothing is written for such a guard, so there is no placement to refuse, and asking the admin to confirm a
-- "restore without a store" that would restore nobody (a resigned guard whose home store closed) would only strand the request.
CREATE OR REPLACE FUNCTION public.gm_restore_guard_after_request_revert(
  p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_cur_status text;
  v_cur_det    uuid;
  v_new_det    uuid;
  v_conf       jsonb;
  v_unassigned uuid;
  v_rows       integer;
BEGIN
  IF p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_restore_guard_after_request_revert: p_guard_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
    RAISE EXCEPTION 'gm_restore_guard_after_request_revert: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  v_new_det := CASE WHEN COALESCE(p_restore_det_given, false) THEN p_restore_det ELSE v_cur_det END;

  IF public.is_permanent_out_status(v_cur_status) THEN
    RETURN jsonb_build_object('status', 'guard_out', 'current_status', v_cur_status);   -- nothing was written: never revive them to on_duty
  END IF;

  v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_new_det);
  IF v_conf IS NOT NULL THEN
    IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
    END IF;
    v_unassigned := (v_conf->>'detachment_id')::uuid;
  END IF;

  UPDATE public.employees e
     SET status = 'on_duty',
         detachment_id = CASE WHEN v_unassigned IS NOT NULL THEN NULL ELSE v_new_det END
   WHERE e.id = p_guard_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_restore_guard_after_request_revert: the guard record was not updated' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object('status', 'restored')
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$$;

COMMENT ON FUNCTION public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean) IS
  'Guard Request cancel / undo-approval restore (#1778): locks the guard employees row, answers guard_out first for a permanently-out guard (nothing written, no closed-store question), else asks gm_closed_store_conflict for the store the guard will have (p_restore_det for a transfer, else the current one), then writes status on_duty + store (NULL when p_unassign_if_store_closed was honored). Replies restored / guard_out (the guard is permanently out, nothing written) / conflict store_closed. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5b. gm_revert_request_restoring_guard: the request's status change and the guard restore commit together or not at all (NEW, R1-B1)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Why. The TypeScript probe is unlocked, so a store could terminate between it and the locked restore. When transitionStatus committed the
-- request FIRST and the restore refused afterwards, the request sat cancelled / pending with the guard unmoved and the action could not be
-- retried (cancelRequest rejects a cancelled request, unapproveRequest a pending one). Here ONE transaction does: lock the guard and restore
-- it (gm_restore_guard_after_request_revert), then the request's guarded status UPDATE and its audit row. Any refusal returns the
-- restore's own reply with NOTHING written (the request keeps its status, the action is retryable and the admin gets the store-closed
-- prompt); a request that is no longer in p_from_status (a concurrent change) rolls the restore back with a nested block and answers
-- {"status":"conflict","reason":"request_state"}. A permanently-out guard (reply guard_out) is not a refusal: the request change still
-- commits, the guard is simply left alone, and the caller reports it.
-- transitionStatus (lib/guard-requests/status-transitions.ts, invariant #12) stays the only entry point: it validates the edge, rate-limits,
-- builds p_update (the same column set it writes directly) and calls this function instead of its own UPDATE + audit insert.
-- p_update: only these keys, each applied when PRESENT (JSON null = NULL), the way gm_apply_update does it; status is required and the
-- edge must be one of pending|flagged|approved -> cancelled or approved -> pending (the two reverts that restore a guard).
-- p_audit: {actor_id, actor_role, reason}; from / to come from p_from_status and p_update.
CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(
  p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb,
  p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
BEGIN
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3', v_set)
      USING p_update, p_request_id, p_from_status;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role', p_audit->>'reason');

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END
$$;

COMMENT ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean) IS
  'Guard Request cancel / undo-approval (#1778, R1-B1): in ONE transaction restores the guard (gm_restore_guard_after_request_revert: guard row lock, closed-store check) and then applies the request''s guarded status UPDATE (id + expected status, allowlisted columns) plus its guard_request_audit row. A closed-store refusal returns the restore reply with nothing written; a request no longer in p_from_status returns conflict request_state with the restore rolled back; reply guard_out (guard permanently out) still commits the request change. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. v_employees_with_effective_detachment: the last-store fallback only for permanent-out statuses
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Restated from the live definition (20260915190000; A1 confirmed prod MATCHES). ONE edit: `lce` joins only when the guard's status is one
-- of the five permanent-out statuses, so a store-less active guard (a confirmed "restore without a store") shows no store instead of the
-- closed one. CREATE OR REPLACE keeps the ACL; security_invoker and the grant are restated (npm run lint:invoker).
CREATE OR REPLACE VIEW public.v_employees_with_effective_detachment
WITH (security_invoker = true) AS
 WITH xparams AS (
         SELECT (now() AT TIME ZONE 'Asia/Manila'::text)::date AS today
        ), x_ew_ivals AS (
         SELECT ep.employee_id,
            ep.start_date AS s,
                CASE
                    WHEN ep.exit_reason IS NULL THEN xp.today
                    ELSE COALESCE(ep.end_date, xp.today)
                END AS e_end
           FROM employee_employment_episodes ep
             CROSS JOIN xparams xp
          WHERE ep.start_date IS NOT NULL
        ), x_ew_ordered AS (
         SELECT x_ew_ivals.employee_id,
            x_ew_ivals.s,
            x_ew_ivals.e_end,
            max(x_ew_ivals.e_end) OVER (PARTITION BY x_ew_ivals.employee_id ORDER BY x_ew_ivals.s, x_ew_ivals.e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
           FROM x_ew_ivals
        ), x_ew_grouped AS (
         SELECT x_ew_ordered.employee_id,
            x_ew_ordered.s,
            x_ew_ordered.e_end,
            sum(
                CASE
                    WHEN x_ew_ordered.prev_max IS NULL OR x_ew_ordered.s > x_ew_ordered.prev_max THEN 1
                    ELSE 0
                END) OVER (PARTITION BY x_ew_ordered.employee_id ORDER BY x_ew_ordered.s, x_ew_ordered.e_end) AS island
           FROM x_ew_ordered
        ), x_ew_islands AS (
         SELECT x_ew_grouped.employee_id,
            min(x_ew_grouped.s) AS s,
            max(x_ew_grouped.e_end) AS e_end
           FROM x_ew_grouped
          GROUP BY x_ew_grouped.employee_id, x_ew_grouped.island
        ), x_ew_sum AS (
         SELECT x_ew_islands.employee_id,
            sum(GREATEST(x_ew_islands.e_end - x_ew_islands.s, 0))::integer AS ew_days
           FROM x_ew_islands
          GROUP BY x_ew_islands.employee_id
        ), x_out_ivals AS (
         SELECT pe.employee_id,
            pe.start_date AS s,
            pe.end_date AS e_end
           FROM employee_prior_employment pe
          WHERE pe.start_date IS NOT NULL AND pe.end_date IS NOT NULL AND pe.end_date >= pe.start_date
        ), x_out_ordered AS (
         SELECT x_out_ivals.employee_id,
            x_out_ivals.s,
            x_out_ivals.e_end,
            max(x_out_ivals.e_end) OVER (PARTITION BY x_out_ivals.employee_id ORDER BY x_out_ivals.s, x_out_ivals.e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
           FROM x_out_ivals
        ), x_out_grouped AS (
         SELECT x_out_ordered.employee_id,
            x_out_ordered.s,
            x_out_ordered.e_end,
            sum(
                CASE
                    WHEN x_out_ordered.prev_max IS NULL OR x_out_ordered.s > x_out_ordered.prev_max THEN 1
                    ELSE 0
                END) OVER (PARTITION BY x_out_ordered.employee_id ORDER BY x_out_ordered.s, x_out_ordered.e_end) AS island
           FROM x_out_ordered
        ), x_out_islands AS (
         SELECT x_out_grouped.employee_id,
            min(x_out_grouped.s) AS s,
            max(x_out_grouped.e_end) AS e_end
           FROM x_out_grouped
          GROUP BY x_out_grouped.employee_id, x_out_grouped.island
        ), x_out_sum AS (
         SELECT x_out_islands.employee_id,
            sum(GREATEST(x_out_islands.e_end - x_out_islands.s, 0))::integer AS out_days
           FROM x_out_islands
          GROUP BY x_out_islands.employee_id
        )
 SELECT e.id,
    e.user_id,
    e.linked_user_ids,
    e.person_group_id,
    e.guard_code,
    e.previous_guard_codes,
    e.full_name,
    e.full_name_unaccent,
    e.first_name,
    e.middle_name,
    e.last_name,
    e.suffix,
    e.employee_type,
    e.employment_type,
    e."position",
    e.shift,
    e.status,
    e.is_non_confirming,
    e.is_placeholder,
    e.detachment_id,
    e.store_id,
    e.area,
    e.photo_url,
    e.start_date,
    e.end_date,
    e.created_at,
    e.awol_notice_sequence,
    e.license_expiry_date,
    e.training_enrollment_synced_at,
    e.latest_uniform_release,
    COALESCE(e.detachment_id, lce.detachment_id) AS effective_detachment_id,
    COALESCE(dc.name, dl.name) AS effective_detachment_name,
        CASE
            WHEN e.employee_type = 'guard'::text THEN COALESCE(xew.ew_days,
            CASE
                WHEN NOT (EXISTS ( SELECT 1
                   FROM employee_employment_episodes e2
                  WHERE e2.employee_id = e.id)) AND e.start_date IS NOT NULL THEN GREATEST(
                CASE
                    WHEN e.status = ANY (ARRAY['dismissed'::text, 'backout'::text, 'resigned'::text, 'awol_permanent'::text, 'deceased'::text]) THEN COALESCE(e.end_date, xp2.today)
                    ELSE xp2.today
                END - e.start_date, 0)
                ELSE 0
            END)
            ELSE NULL::integer
        END AS experience_ew_days,
        CASE
            WHEN e.employee_type = 'guard'::text THEN COALESCE(xout.out_days, 0)
            ELSE NULL::integer
        END AS experience_outside_days,
        CASE
            WHEN e.employee_type = 'guard'::text THEN (EXISTS ( SELECT 1
               FROM employee_employment_episodes e3
              WHERE e3.employee_id = e.id AND e3.start_date IS NOT NULL)) OR e.start_date IS NOT NULL
            ELSE NULL::boolean
        END AS experience_has_usable_start
   FROM employees e
     CROSS JOIN xparams xp2
     LEFT JOIN detachments dc ON dc.id = e.detachment_id
     LEFT JOIN LATERAL ( SELECT ep.detachment_id
           FROM employee_employment_episodes ep
          WHERE ep.employee_id = e.id AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
          ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
         LIMIT 1) lce ON e.detachment_id IS NULL
      AND e.status = ANY (ARRAY['dismissed'::text, 'backout'::text, 'resigned'::text, 'awol_permanent'::text, 'deceased'::text])
     LEFT JOIN detachments dl ON dl.id = lce.detachment_id
     LEFT JOIN x_ew_sum xew ON xew.employee_id = e.id
     LEFT JOIN x_out_sum xout ON xout.employee_id = e.id;

GRANT SELECT ON public.v_employees_with_effective_detachment TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 7. postcondition: the catalog must hold what this header promises (pg_catalog only; replay-safe, idempotent)
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_oid oid;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)', true,  true),
    ('public.gm_commit_transition(jsonb)',                                false, true),
    ('public.gm_file_movement(jsonb)',                                    false, false),   -- authenticated ONLY
    ('public.gm_return_borrowed(uuid, boolean)',                          false, true),
    ('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)', false, true),
    ('public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean)', false, true)
  ) AS t(sig, is_helper, service_role_ok)
  LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'closed-store postcondition: % does not exist', r.sig;
    END IF;
    IF (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = v_oid) THEN
      RAISE EXCEPTION 'closed-store postcondition: % must be SECURITY INVOKER', r.sig;
    END IF;
    IF r.is_helper AND (SELECT p.provolatile FROM pg_catalog.pg_proc p WHERE p.oid = v_oid) <> 'v' THEN
      RAISE EXCEPTION 'closed-store postcondition: % must be VOLATILE (it takes a FOR SHARE lock)', r.sig;
    END IF;
    IF NOT (SELECT 'search_path=public, pg_temp' = ANY (p.proconfig) AND 'lock_timeout=5s' = ANY (p.proconfig)
              FROM pg_catalog.pg_proc p WHERE p.oid = v_oid) THEN
      RAISE EXCEPTION 'closed-store postcondition: % lost its search_path / lock_timeout settings (h33)', r.sig;
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'closed-store postcondition: anon can execute %', r.sig;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_oid AND a.grantee = 0) THEN
      RAISE EXCEPTION 'closed-store postcondition: PUBLIC can execute %', r.sig;
    END IF;
    IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'closed-store postcondition: authenticated cannot execute %', r.sig;
    END IF;
    IF has_function_privilege('service_role', v_oid, 'EXECUTE') IS DISTINCT FROM r.service_role_ok THEN
      RAISE EXCEPTION 'closed-store postcondition: service_role EXECUTE on % is not as intended (%)', r.sig, r.service_role_ok;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                  WHERE c.oid = 'public.v_employees_with_effective_detachment'::regclass
                    AND 'security_invoker=true' = ANY (c.reloptions)) THEN
    RAISE EXCEPTION 'closed-store postcondition: v_employees_with_effective_detachment lost security_invoker';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.v_employees_with_effective_detachment', 'SELECT') THEN
    RAISE EXCEPTION 'closed-store postcondition: authenticated lost SELECT on v_employees_with_effective_detachment';
  END IF;
END
$$;
