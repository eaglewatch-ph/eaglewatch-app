-- 20261212100000_guard_slot_atomic_writes.sql
-- Stores master list: every guard-slot save, clear and move is ONE database transaction (issue #2147).
--
-- THE DEFECT. The server actions in app/dashboard/admin/master-lists/_shared/slot-actions.ts wrote slots through several separate
-- PostgREST calls, each its own transaction, with the errors ignored. moveSlot read both slots, DELETED both rows, INSERTed them back
-- swapped and INSERTed two history rows: if an insert failed after the delete, the guard(s) vanished from BOTH slots while the screen
-- said the move worked (and offered "undo"). saveSlot / clearSlot had the same shape (slot write and history line in separate
-- transactions, a 0-row delete reported as success), and nothing stopped a move or an undo from acting on a slot that had changed since
-- it was read.
--
-- THE FIX. Two functions that do the whole job, history line included, in one transaction:
--   public.set_guard_slot(p_detachment_id, p_slot, p_name, p_phone, p_employee_id, p_check_current, p_cur_employee_id, p_cur_name,
--                         p_cur_phone) RETURNS text   -- 'saved' | 'cleared' | 'unchanged' | 'stale'
--   public.move_guard_slot(p_detachment_id, p_from, p_to, p_src_employee_id, p_src_name, p_src_phone, p_check_dst, p_dst_employee_id,
--                          p_dst_name, p_dst_phone) RETURNS jsonb
--                                                     -- {"status":"moved","displaced":{employee_id,guard_name,guard_phone}|null}
--                                                     -- | {"status":"stale"} | {"status":"same_slot"}
-- 'stale' is the compare-and-swap refusal: the caller passes the slot identity (employee_id, guard_name, guard_phone) it last SAW and
-- nothing is written when the row no longer holds it. Expected values are compared verbatim (a legacy row with guard_name = '' or a
-- padded phone still matches); only the NEW target values of set_guard_slot are normalised (btrim, empty -> NULL), as the TS did.
--
-- SECURITY INVOKER (no privilege widens, no new surface). The callers are the server actions' cookie (authenticated) client, so the
-- EXISTING row-level security on branch_guard_slots (admin-tier insert/update/delete; SA-scope, linked-account and head-client arms,
-- 20261008150000_sa_client_heads.sql / 20260514003001_sa_scope_linked_user_ids.sql) and guard_slot_history (admin + SA insert) still
-- decide who may write. No table, policy or grant changes, so no policy snapshot / admin-tier baseline change.
--
-- COMMON PROLOGUE (both functions, in this order):
--   1. argument checks: NULL ids / slots or a slot < 1 -> 22023 (move_guard_slot: p_from = p_to -> {"status":"same_slot"} right after,
--      before any gate or lock; it writes nothing);
--   2. an inactive caller -> 42501. Such a caller fails the read policy too, so without this gate it would see an occupied slot as
--      "empty" and get a false 'unchanged'. service_role (BYPASSRLS, auth.uid() NULL by design) is exempt: RLS does not apply to it;
--   3. serialize: pg_advisory_xact_lock(hashtext('guard_slot:' || detachment), slot) for every slot touched, ascending slot order, each
--      its own statement BEFORE any read (the precedent is 20261014140200_sa_soundoff_insert_lock.sql). Under READ COMMITTED every
--      later statement takes a fresh snapshot, so a call that waited reads what the previous holder committed;
--   4. visibility vs lock: a plain read (SELECT policies only) and then the FOR UPDATE read (adds the UPDATE policies' USING). A row
--      the plain read sees that the locked read does not means the caller may SEE the slot but may not CHANGE it: 42501 (a refusal),
--      never "empty" or "stale". (A slot neither read sees is treated as empty: the caller cannot see it in the UI either.)
-- Every DELETE / UPDATE checks ROW_COUNT and raises 42501 when RLS hid the row; INSERT is a plain INSERT (no ON CONFLICT), so a row
-- someone inserted meanwhile raises 23505 and the whole call rolls back: a concurrent assignment is never overwritten silently nor
-- recorded as 'assign'. Any failure (RLS refusal on slot or history, 23505, 40P01, lock timeout) aborts the call: the slot change and
-- its history line commit together or not at all.
--
-- WRITERS OUTSIDE THIS PROTOCOL: no app code is left that writes branch_guard_slots directly (every save, move and dq-fix path goes
-- through these two functions). The plain INSERT / 23505 arm is a defence against any writer that is outside the protocol anyway (a
-- future caller, a manual repair): such a writer takes row locks on existing rows only (so it serializes on those), and an INSERT
-- racing into a slot we found empty makes ours raise 23505. A row-lock deadlock with its heap-order delete (40P01) is possible but
-- harmless: it rolls back and the caller rejects with its retry text.
--
-- move_guard_slot keeps today's DELETE + INSERT row semantics (nothing references branch_guard_slots.id; an in-place swap would need a
-- temporary slot number because the unique key is not deferrable).
--
-- Additive: two new functions, nothing existing changes. Safe to apply before the code (nothing calls them until the code ships); the
-- code must not ship before them (every save / move would fail loudly: no data loss, but broken).
-- Grants: born closed (functions_born_closed), then REVOKE FROM PUBLIC, anon by name and GRANT to authenticated + service_role (h28).

-- ── 1. set_guard_slot ───────────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.set_guard_slot(
  p_detachment_id uuid,
  p_slot int,
  p_name text,
  p_phone text,
  p_employee_id uuid,
  p_check_current boolean DEFAULT false,
  p_cur_employee_id uuid DEFAULT NULL,
  p_cur_name text DEFAULT NULL,
  p_cur_phone text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_name text := NULLIF(btrim(p_name), '');
  v_phone text := NULLIF(btrim(p_phone), '');
  v_seen int;
  v_row public.branch_guard_slots%ROWTYPE;
  v_found boolean;
  v_n int;
  v_was_empty boolean;
  v_is_empty boolean;
  v_action text;
BEGIN
  -- 1. arguments
  IF p_detachment_id IS NULL OR p_slot IS NULL OR p_slot < 1 THEN
    RAISE EXCEPTION 'set_guard_slot: a detachment and a slot number >= 1 are required' USING ERRCODE = '22023';
  END IF;

  -- 2. an inactive caller sees every slot as empty through the read policy: refuse instead of answering 'unchanged'.
  IF current_user <> 'service_role' AND NOT COALESCE((SELECT public.is_active_user()), false) THEN
    RAISE EXCEPTION 'set_guard_slot: not an active user' USING ERRCODE = '42501';
  END IF;

  -- 3. serialize writers of this slot BEFORE any read.
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), p_slot);

  -- 4. visible (SELECT policies) vs lockable (also the UPDATE policies' USING).
  SELECT count(*) INTO v_seen
    FROM public.branch_guard_slots s
   WHERE s.detachment_id = p_detachment_id AND s.slot_number = p_slot;
  SELECT * INTO v_row
    FROM public.branch_guard_slots s
   WHERE s.detachment_id = p_detachment_id AND s.slot_number = p_slot
   FOR UPDATE;
  v_found := FOUND;
  IF v_seen > 0 AND NOT v_found THEN
    RAISE EXCEPTION 'set_guard_slot: this slot cannot be changed by the current user' USING ERRCODE = '42501';
  END IF;

  -- Compare-and-swap: the row (absent = all NULL) must still hold what the caller last saw.
  IF p_check_current
     AND ROW(v_row.employee_id, v_row.guard_name, v_row.guard_phone)
         IS DISTINCT FROM ROW(p_cur_employee_id, p_cur_name, p_cur_phone) THEN
    RETURN 'stale';
  END IF;

  IF v_name IS NULL AND v_phone IS NULL AND p_employee_id IS NULL THEN
    -- Clear. The prologue verified the slot is absent (no write, no history) or locked it.
    IF NOT v_found THEN
      RETURN 'unchanged';
    END IF;
    DELETE FROM public.branch_guard_slots WHERE id = v_row.id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'set_guard_slot: the slot could not be cleared by the current user' USING ERRCODE = '42501';
    END IF;
    -- A removal is history only when there was a named guard / phone to remove (clearSlot's rule).
    IF COALESCE(v_row.guard_name, '') <> '' OR COALESCE(v_row.guard_phone, '') <> '' THEN
      INSERT INTO public.guard_slot_history (
        detachment_id, slot_number, action,
        old_employee_id, old_guard_name, old_guard_phone,
        new_employee_id, new_guard_name, new_guard_phone, changed_by
      ) VALUES (
        p_detachment_id, p_slot, 'remove',
        v_row.employee_id, v_row.guard_name, v_row.guard_phone,
        NULL, NULL, NULL, (SELECT auth.uid())
      );
    END IF;
    RETURN 'cleared';
  END IF;

  -- Save. No ON CONFLICT: a row inserted since the prologue raises 23505 and rolls everything back.
  IF NOT v_found THEN
    INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id, updated_at)
    VALUES (p_detachment_id, p_slot, v_name, v_phone, p_employee_id, now());
  ELSE
    UPDATE public.branch_guard_slots
       SET guard_name = v_name, guard_phone = v_phone, employee_id = p_employee_id, updated_at = now()
     WHERE id = v_row.id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'set_guard_slot: the slot could not be changed by the current user' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- History action, saveSlot's rule: assign when the old row had no name/phone, remove when the new values are empty, else reassign.
  v_was_empty := NOT v_found OR (COALESCE(v_row.guard_name, '') = '' AND COALESCE(v_row.guard_phone, '') = '');
  v_is_empty := v_name IS NULL AND v_phone IS NULL;
  v_action := CASE WHEN v_was_empty THEN 'assign' WHEN v_is_empty THEN 'remove' ELSE 'reassign' END;
  INSERT INTO public.guard_slot_history (
    detachment_id, slot_number, action,
    old_employee_id, old_guard_name, old_guard_phone,
    new_employee_id, new_guard_name, new_guard_phone, changed_by
  ) VALUES (
    p_detachment_id, p_slot, v_action,
    v_row.employee_id, v_row.guard_name, v_row.guard_phone,
    p_employee_id, v_name, v_phone, (SELECT auth.uid())
  );
  RETURN 'saved';
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text) IS
  'Atomic guard-slot save/clear (#2147): slot write + guard_slot_history line in one transaction, per-slot advisory lock, optional compare-and-swap (p_check_current). SECURITY INVOKER: existing RLS decides who may write; a refused write raises 42501. Returns saved | cleared | unchanged | stale.';

-- ── 2. move_guard_slot ──────────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.move_guard_slot(
  p_detachment_id uuid,
  p_from int,
  p_to int,
  p_src_employee_id uuid,
  p_src_name text,
  p_src_phone text,
  p_check_dst boolean DEFAULT false,
  p_dst_employee_id uuid DEFAULT NULL,
  p_dst_name text DEFAULT NULL,
  p_dst_phone text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_seen int;
  v_locked int := 0;
  v_row public.branch_guard_slots%ROWTYPE;
  v_src public.branch_guard_slots%ROWTYPE;
  v_dst public.branch_guard_slots%ROWTYPE;
  v_src_found boolean := false;
  v_dst_found boolean := false;
  v_n int;
BEGIN
  -- 1. arguments
  IF p_detachment_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from < 1 OR p_to < 1 THEN
    RAISE EXCEPTION 'move_guard_slot: a detachment and slot numbers >= 1 are required' USING ERRCODE = '22023';
  END IF;
  IF p_from = p_to THEN
    RETURN jsonb_build_object('status', 'same_slot');
  END IF;

  -- 2. an inactive caller sees every slot as empty through the read policy: refuse instead of answering 'stale'.
  IF current_user <> 'service_role' AND NOT COALESCE((SELECT public.is_active_user()), false) THEN
    RAISE EXCEPTION 'move_guard_slot: not an active user' USING ERRCODE = '42501';
  END IF;

  -- 3. serialize both slots, ascending slot order (opposite moves of one pair queue instead of deadlocking).
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), LEAST(p_from, p_to));
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), GREATEST(p_from, p_to));

  -- 4. visible (SELECT policies) vs lockable (also the UPDATE policies' USING).
  SELECT count(*) INTO v_seen
    FROM public.branch_guard_slots s
   WHERE s.detachment_id = p_detachment_id AND s.slot_number IN (p_from, p_to);
  FOR v_row IN
    SELECT * FROM public.branch_guard_slots s
     WHERE s.detachment_id = p_detachment_id AND s.slot_number IN (p_from, p_to)
     ORDER BY s.slot_number
       FOR UPDATE
  LOOP
    v_locked := v_locked + 1;
    IF v_row.slot_number = p_from THEN
      v_src := v_row; v_src_found := true;
    ELSE
      v_dst := v_row; v_dst_found := true;
    END IF;
  END LOOP;
  IF v_seen <> v_locked THEN
    RAISE EXCEPTION 'move_guard_slot: these slots cannot be changed by the current user' USING ERRCODE = '42501';
  END IF;

  -- Compare-and-swap: the source must still hold the guard the caller saw (an empty source is stale, never a phantom move); with
  -- p_check_dst the destination (absent = all NULL) must still hold what the caller saw too. Nothing is changed on 'stale'.
  IF NOT v_src_found
     OR ROW(v_src.employee_id, v_src.guard_name, v_src.guard_phone)
        IS DISTINCT FROM ROW(p_src_employee_id, p_src_name, p_src_phone) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF p_check_dst
     AND ROW(v_dst.employee_id, v_dst.guard_name, v_dst.guard_phone)
         IS DISTINCT FROM ROW(p_dst_employee_id, p_dst_name, p_dst_phone) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  -- Swap: delete the locked rows, insert the guards back in each other's slot (today's row semantics).
  DELETE FROM public.branch_guard_slots
   WHERE id = ANY (array_remove(ARRAY[v_src.id, v_dst.id], NULL));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> v_locked THEN
    RAISE EXCEPTION 'move_guard_slot: the slots could not be changed by the current user' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id, updated_at)
  VALUES (p_detachment_id, p_to, v_src.guard_name, v_src.guard_phone, v_src.employee_id, now());
  IF v_dst_found THEN
    INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id, updated_at)
    VALUES (p_detachment_id, p_from, v_dst.guard_name, v_dst.guard_phone, v_dst.employee_id, now());
  END IF;

  -- History: a 'swap' line for each slot (destination first, as the TS wrote them).
  INSERT INTO public.guard_slot_history (
    detachment_id, slot_number, action,
    old_employee_id, old_guard_name, old_guard_phone,
    new_employee_id, new_guard_name, new_guard_phone, changed_by
  ) VALUES
  (
    p_detachment_id, p_to, 'swap',
    v_dst.employee_id, v_dst.guard_name, v_dst.guard_phone,
    v_src.employee_id, v_src.guard_name, v_src.guard_phone, (SELECT auth.uid())
  ),
  (
    p_detachment_id, p_from, 'swap',
    v_src.employee_id, v_src.guard_name, v_src.guard_phone,
    v_dst.employee_id, v_dst.guard_name, v_dst.guard_phone, (SELECT auth.uid())
  );

  RETURN jsonb_build_object(
    'status', 'moved',
    'displaced', CASE WHEN v_dst_found
                      THEN jsonb_build_object('employee_id', v_dst.employee_id, 'guard_name', v_dst.guard_name, 'guard_phone', v_dst.guard_phone)
                      ELSE NULL END
  );
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.move_guard_slot(uuid, int, int, uuid, text, text, boolean, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.move_guard_slot(uuid, int, int, uuid, text, text, boolean, uuid, text, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.move_guard_slot(uuid, int, int, uuid, text, text, boolean, uuid, text, text) IS
  'Atomic guard-slot move/swap (#2147): compare-and-swap on the source (and optionally the destination), both slots locked in ascending order, two swap history lines, all in one transaction. SECURITY INVOKER: existing RLS decides who may write; a refused write raises 42501. Returns {status: moved|stale|same_slot, displaced}.';
