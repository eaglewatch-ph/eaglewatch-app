-- 20260606210100_apply_awol_unverified_rpc.sql
-- The atomic AWOL-Unverified flip. ONE transaction: insert the awol_unverified
-- movement (mirroring submitMovement's admin apply path, lib/movements/submit.ts)
-- + flip employees.status. A TS two-write helper is NOT acceptable — a partial
-- write would re-flip + double-notify on the next cron run.
--
-- Re-checks the live status under the row lock (TOCTOU guard): only flips if the
-- guard is STILL on the exact leave the source movement records. Returns the new
-- movement id, or NULL when skipped (guard gone / source gone / status moved on).
--
-- review_status='acknowledged' (not 'pending') so the BEFORE-INSERT
-- enforce_admin_movement_acked trigger is a no-op. reviewed_at=now() is
-- load-bearing: the tracker dedups by reviewed_at DESC, so without it the guard
-- would still resolve to "On Leave". The guard_movement audit row is captured by
-- the trg_guard_movement_audit trigger — do NOT hand-write it here.
CREATE OR REPLACE FUNCTION public.apply_awol_unverified(p_guard_id uuid, p_source_movement_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_system_actor uuid := '00000000-0000-0000-0000-0000000005a5';
  v_status text;
  v_det    uuid;
  v_src    record;
  v_new_id uuid;
  v_today  date := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  -- Fresh snapshot under the row lock (TOCTOU guard).
  SELECT status, detachment_id INTO v_status, v_det
    FROM employees WHERE id = p_guard_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT movement_type, effective_date, expected_return, detachment_id
    INTO v_src FROM guard_movement_reports WHERE id = p_source_movement_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Idempotency + safety: only flip if STILL on that exact leave.
  IF v_status IS DISTINCT FROM v_src.movement_type THEN RETURN NULL; END IF;

  INSERT INTO guard_movement_reports (
    guard_id, movement_type, review_status, applied_to_status,
    effective_date, expected_return, submitted_by, reviewer_id, reviewed_at,
    detachment_id, prior_status, prior_detachment_id, notes
  ) VALUES (
    p_guard_id, 'awol_unverified', 'acknowledged', true,
    v_today, v_src.expected_return, v_system_actor, v_system_actor, now(),
    COALESCE(v_src.detachment_id, v_det), v_status, v_det,
    'Auto: ' || v_src.movement_type || ' lapsed ' || v_src.effective_date || '→' ||
      COALESCE(v_src.expected_return::text, '?') || ', no return filed'
  ) RETURNING id INTO v_new_id;

  UPDATE employees SET status = 'awol_unverified' WHERE id = p_guard_id;
  RETURN v_new_id;
END $$;

REVOKE ALL ON FUNCTION public.apply_awol_unverified(uuid, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_awol_unverified(uuid, uuid) TO service_role;
