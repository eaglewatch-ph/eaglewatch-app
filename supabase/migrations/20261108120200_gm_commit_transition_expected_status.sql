-- gm_commit_transition checks the guard it is about to overwrite, and locks it first (#1623, PR 4, migration 3 of 3).
--
-- PURPOSE. When an admin acknowledges a pending leave, `transitionMovement` (lib/movements/status-transitions.ts) reads the guard's
-- status and detachment WITHOUT a lock, stores them as `prior_status` / `prior_detachment_id` on the movement, and the RPC's step 2
-- then overwrote `employees.status` unconditionally. If the guard moved in between (a roster import, another filing, an Assignment
-- Order that changed only the detachment) the movement kept a stale prior and flipped a guard that had since changed.
-- This replaces the function (CREATE OR REPLACE; signature, SECURITY INVOKER, gm_apply_update and gm_updatable_columns unchanged) with
-- the 20261012100000 body plus exactly these hunks:
--   1. LOCK FIRST. When the payload carries an `employee` patch (apply AND revert), the guard's employees row is locked
--      `FOR UPDATE` BEFORE step 1, so the lock order is employees -> movement -> linked movement, the order gm_file_movement
--      (20261108120000) and bulk_apply_guard_movement use. A revert used to UPDATE the movement first and the employee second, the
--      opposite order of an apply, so a concurrent apply (or the PR 4b return) and a revert of the SAME movement could deadlock
--      (40P01). A missing guard (or one the caller's RLS hides from FOR UPDATE) now raises P0002 before anything is written, the
--      same error step 2 raised, one statement earlier. A payload with no `employee` patch (RBTD advance, duplicate park) locks
--      only the movement rows, in the same relative order.
--      KNOWN EXCEPTION: bulk_undo_guard_movement (20260602120000) still locks the movement first and the employee second; a
--      concurrent bulk undo and a cancel of the same movement can deadlock (40P01: a bounded abort, one side rolls back). Not
--      changed here (follow-up issue #1713).
--   2. TWO COMPARES, under that lock, only for the keys PRESENT in the employee patch: `expected_status` against employees.status
--      and `expected_detachment_id` against employees.detachment_id, both null-safe (IS DISTINCT FROM: a JSON null matches a guard
--      with no detachment and conflicts with a uuid). Either differing => {"status":"conflict","reason":"guard_status",
--      "current_status":<text>,"current_detachment_id":<uuid|null>} with NOTHING written (the check precedes step 1). A key that
--      is absent means no check for that key: an older client, a revert patch and the cron paths send none and behave as today
--      (an old client that sends only `expected_status` keeps the status-only compare). A malformed uuid raises 22P02 before any
--      write. The existing {"status":"conflict"} (the movement is no longer in `from`) keeps its shape.
--      Both keys are explicit payload keys (not derived from `update.prior_*`): auditable, and a revert patch carries none. A
--      payload key rather than a second parameter keeps ONE signature (an overload next to gm_commit_transition(jsonb) would make
--      rpc('gm_commit_transition') ambiguous, PGRST203, until the old overload is dropped).
--   3. `expected_status` and `expected_detachment_id` join v_allowed_employee (anything else is still refused with 22023).
--   4. SET lock_timeout = '5s' is ADDED (search_path = public, pg_temp is carried, hard rule h33). It bounds EACH lock wait, the new
--      employees lock, the step-1 movement row and the step-3 walk-back, which used to wait until the role's 8 s timeout (the
--      connection default lock_timeout is the authenticator's 8 s, a tie with statement_timeout). It is not a total-time guarantee:
--      57014 can fire first. Both are rolled-back errors the application maps to "busy".
--   5. The ACL is re-asserted EXACTLY as 20261012100000 left it (REVOKE ALL ... FROM PUBLIC, anon; GRANT EXECUTE ... TO
--      authenticated, service_role): this migration does not change who may call the function (hard rule h28).
-- Residue, named: the REVERT patch (cancel / withdraw of an applied movement writes prior_status and prior_detachment_id back) still
-- has no compare, so a guard that has moved on is overwritten by an older snapshot. Manual cancel / withdraw by an admin only.
--
-- ROLLBACK (the ORDER matters). Revert the APPLICATION commit FIRST: the new code sends employee.expected_status and
-- employee.expected_detachment_id, and the 20261012100000 allowlist refuses any other employee key with 22023, so every applying
-- acknowledge would fail against the old body. Only then re-apply the 20261012100000 definition of the function and its ACL, exactly:
--     sed -n '80,183p;189,190p' supabase/migrations/20261012100000_gm_commit_transition.sql
-- (lines 80-183 are CREATE OR REPLACE FUNCTION public.gm_commit_transition ... $$;, lines 189-190 its REVOKE / GRANT). That restores the
-- old body, drops the lock_timeout setting (CREATE OR REPLACE replaces the whole proconfig) and leaves the helpers as they are.
-- OLD code against the NEW body works throughout (key absent = no check), so only the rollback has an order.

CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id'];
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
      detachment_id = CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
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

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result);
END
$$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO authenticated, service_role;
