-- 20260606210400_apply_awol_unverified_fix_dates.sql
-- Fix the date semantics of apply_awol_unverified (supersedes the version in
-- 20260606210100). The original stored effective_date = today (the flip date)
-- while expected_return carried the LEAVE's already-past end date — so the
-- tracker's fmtDateRangeParts(effective_date, expected_return) rendered a
-- reversed range + a NEGATIVE day count ("May 30 – Jun 6, −5 days").
--
-- Store the SOURCE LEAVE's window instead (effective_date = the leave's start,
-- expected_return = the leave's end). This makes a real auto-flipped row render
-- IDENTICALLY to the pre-flip derived overdue row (same date range, same "Nd
-- overdue" badge from expected_return, same "from <leave>" caption) — the row
-- simply now has a real movement backing it. The flip date itself lives in
-- created_at / reviewed_at and the notes string, which is the right place for it.
--
-- Forward-only CREATE OR REPLACE; the only change vs 210100 is the
-- effective_date value (v_today → v_src.effective_date) and dropping the now-
-- unused v_today local.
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
    v_src.effective_date, v_src.expected_return, v_system_actor, v_system_actor, now(),
    COALESCE(v_src.detachment_id, v_det), v_status, v_det,
    'Auto: ' || v_src.movement_type || ' lapsed ' || v_src.effective_date || '→' ||
      COALESCE(v_src.expected_return::text, '?') || ', no return filed'
  ) RETURNING id INTO v_new_id;

  UPDATE employees SET status = 'awol_unverified' WHERE id = p_guard_id;
  RETURN v_new_id;
END $$;

REVOKE ALL ON FUNCTION public.apply_awol_unverified(uuid, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_awol_unverified(uuid, uuid) TO service_role;
