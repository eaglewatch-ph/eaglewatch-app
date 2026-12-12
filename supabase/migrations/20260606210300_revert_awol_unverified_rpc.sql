-- 20260606210300_revert_awol_unverified_rpc.sql
-- The daily cron's "backup equivalent": undo a single auto-filed AWOL-Unverified
-- flip. Deletes the awol_unverified movement and restores employees.status to the
-- movement's prior_status (the leave) + prior_detachment_id — NEVER a hardcoded
-- 'on_duty' (unlike cancelRequest). Refuses to act unless the target is an
-- awol_unverified movement that actually recorded a prior_status, so it can never
-- strand a guard in a NULL/invented status (also guards the 6 legacy
-- awol_unverified rows, which have no movement + no prior_status).
--
-- Toggle the AWOL_UNVERIFIED_SWEEP_ENABLED kill-switch OFF before reverting in
-- bulk, else the next cron run re-flips.
CREATE OR REPLACE FUNCTION public.revert_awol_unverified(p_movement_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mv record;
BEGIN
  SELECT guard_id, movement_type, prior_status, prior_detachment_id
    INTO v_mv FROM guard_movement_reports WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_mv.movement_type <> 'awol_unverified' THEN RETURN false; END IF;
  IF v_mv.prior_status IS NULL THEN RETURN false; END IF;

  UPDATE employees
     SET status = v_mv.prior_status,
         detachment_id = COALESCE(v_mv.prior_detachment_id, detachment_id)
   WHERE id = v_mv.guard_id;

  DELETE FROM guard_movement_reports WHERE id = p_movement_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.revert_awol_unverified(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revert_awol_unverified(uuid) TO service_role;
