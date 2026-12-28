-- 20270313100000_awol_apply_notice.sql
-- Record one approved AWOL letter in ONE all-or-nothing step (public issue #345).
--
-- In plain English: when an admin approves the weekly batch, each letter used to be recorded in several
-- separate database writes (a case write, then a stamp on the notice; for the 2nd and 3rd letters a stamp,
-- then an unconditional "bump" of the case that never looked at whether the case had closed). A lost reply or
-- a crash between two of those writes left a letter stamped but its case unchanged (or the reverse), and a
-- 2nd / 3rd letter could be recorded on a case the roster import had already closed.
--
-- awol_apply_notice does the whole record inside one transaction and is safe to ask twice:
--   'applied'         the notice is stamped and the case moved on (sequence 4 also closes the case as permanent)
--   'already_applied' an earlier call already did it (a replay after a lost reply), nothing changes
--   'off_ramped'      the case closed meanwhile (guard returned / cleared): nothing is written
--   'stale'           the notice no longer matches its case or batch (another batch took it, or its sequence is not the
--                     next one), or the filing behind a 1st or 4th notice no longer stands (the guard is not at the status
--                     that filing sets, awol_notice_sent for the 1st and awol_permanent for the 4th, or p_closing_movement_id
--                     is not that guard's applied movement of that type): nothing is written
--   'not_found'       no such notice or case
-- A NULL p_batch_id or p_approved_at raises (22004): approved_at is what tells a replay from a first call.
-- p_closing_movement_id names the filing behind the letter: required for the 1st and 4th, ignored for the 2nd and 3rd.
-- Only the 4th closes the case, so only there is it stored (awol_cases.closing_movement_id).
--
-- Callers are service_role only (the batch approve action), which bypasses RLS, so the function is SECURITY INVOKER.

CREATE OR REPLACE FUNCTION public.awol_apply_notice(
  p_notice_id           uuid,
  p_batch_id            uuid,
  p_approved_by         uuid,
  p_approved_at         timestamptz,
  p_closing_movement_id uuid DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_case_id      uuid;
  v_employee_id  uuid;
  v_seq          smallint;
  v_notice_batch uuid;
  v_notice_appr  timestamptz;
  v_case_seq     smallint;
  v_case_closed  timestamptz;
  v_status       text;
  v_filed_type   text;
BEGIN
  IF p_approved_at IS NULL OR p_batch_id IS NULL THEN
    RAISE EXCEPTION 'awol_apply_notice: approval time and batch are required' USING ERRCODE = '22004';
  END IF;

  -- Find the rows first, without a lock: the lock order below needs the employee id.
  SELECT case_id INTO v_case_id FROM awol_notices WHERE id = p_notice_id;
  IF v_case_id IS NULL THEN RETURN 'not_found'; END IF;
  SELECT employee_id INTO v_employee_id FROM awol_cases WHERE id = v_case_id;
  IF v_employee_id IS NULL THEN RETURN 'not_found'; END IF;

  -- Lock order employee -> case -> notice. The off-ramp is an employees status UPDATE whose AFTER trigger
  -- (awol_auto_offramp) then updates the case, i.e. employee -> case; taking the same order here means the two
  -- never deadlock, and awol_sync_seq_trg's update of the employee (when the case row changes) re-uses the lock
  -- already held. NO KEY UPDATE is enough: nothing here changes the employee's key.
  SELECT status INTO v_status FROM employees WHERE id = v_employee_id FOR NO KEY UPDATE;
  SELECT current_notice_sequence, closed_at INTO v_case_seq, v_case_closed
    FROM awol_cases WHERE id = v_case_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT sequence, awol_batch_id, approved_at INTO v_seq, v_notice_batch, v_notice_appr
    FROM awol_notices WHERE id = p_notice_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;

  -- Already recorded: checked BEFORE closed_at, so a replay of a 4th notice (whose own call closed the case)
  -- reports already_applied, not off_ramped.
  IF v_notice_appr IS NOT NULL THEN
    RETURN CASE WHEN v_notice_batch IS NOT DISTINCT FROM p_batch_id THEN 'already_applied' ELSE 'stale' END;
  END IF;

  IF v_notice_batch IS DISTINCT FROM p_batch_id THEN RETURN 'stale'; END IF;

  IF v_case_closed IS NOT NULL THEN RETURN 'off_ramped'; END IF;

  -- Never move a sequence backwards or skip one.
  IF v_case_seq <> v_seq - 1 THEN RETURN 'stale'; END IF;

  -- The 1st and 4th notices rest on a movement filed by an earlier call: it must still stand. A cancel in between does not
  -- close the case, and may leave the guard's status as it is (a movement with no prior status, or filed on a guard already
  -- at that status), so both the status and the movement itself are checked. No lock on the movement: gm_revert_movement
  -- locks the employee first, so the employee lock already held serialises the two.
  IF v_seq IN (1, 4) THEN
    v_filed_type := CASE v_seq WHEN 1 THEN 'awol_notice_sent' ELSE 'awol_permanent' END;
    IF v_status IS DISTINCT FROM v_filed_type OR NOT EXISTS (
         SELECT 1 FROM guard_movement_reports
          WHERE id = p_closing_movement_id AND guard_id = v_employee_id AND movement_type = v_filed_type
            AND applied_to_status AND review_status IN ('acknowledged', 'flagged')) THEN
      RETURN 'stale';
    END IF;
  END IF;

  UPDATE awol_notices
     SET approved_by = p_approved_by,
         approved_at = p_approved_at,
         date_sent   = (SELECT week_of FROM awol_batches WHERE id = p_batch_id)
   WHERE id = p_notice_id;

  IF v_seq = 4 THEN
    UPDATE awol_cases
       SET current_notice_sequence = 4,
           closed_at = p_approved_at,
           outcome = 'permanent',
           closing_movement_id = p_closing_movement_id
     WHERE id = v_case_id;
  ELSE
    UPDATE awol_cases SET current_notice_sequence = v_seq WHERE id = v_case_id;
  END IF;

  RETURN 'applied';
END;
$$;

REVOKE ALL ON FUNCTION public.awol_apply_notice(uuid, uuid, uuid, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.awol_apply_notice(uuid, uuid, uuid, timestamptz, uuid) TO service_role;
