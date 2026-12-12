-- 20260607161000_awol_offramp_closing_movement.sql
-- Capture the closing movement on auto-off-ramp.
--
-- The awol_auto_offramp trigger (PR1) closed the case (closed_at + outcome) but
-- never recorded WHICH movement closed it, so awol_cases.closing_movement_id was
-- always NULL on the returned/cleared paths — leaving the Resolved page's
-- "Closing movement" column blank. submitMovement inserts the guard_movement_reports
-- row BEFORE syncing employees.status, so when this AFTER-UPDATE-OF-status trigger
-- fires the causing movement already exists and is the most-recent NON-AWOL-pipeline
-- movement for the guard. We capture it with a recency bound so a status change that
-- happens without a fresh movement row doesn't mis-attribute a stale movement
-- (stays NULL in that case — honest).
--
-- The awol_permanent path is closed by approveBatch (the 4th-notice movement), not
-- by this trigger (awol_permanent is in the exclusion set), and is handled in the
-- application layer (batch/actions.ts) — it stamps closing_movement_id directly.

CREATE OR REPLACE FUNCTION public.awol_auto_offramp()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_case_id uuid;
  v_outcome text;
  v_movement_id uuid;
BEGIN
  -- Only act on real status changes.
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;

  -- Exclusion set: transitions INTO the AWOL pipeline must NOT close the case
  -- (otherwise confirming AWOL / advancing a notice self-closes it).
  IF NEW.status IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent') THEN
    RETURN NEW;
  END IF;

  SELECT id INTO v_case_id FROM public.awol_cases
   WHERE employee_id = NEW.id AND closed_at IS NULL
   LIMIT 1;
  IF v_case_id IS NULL THEN RETURN NEW; END IF;

  v_outcome := CASE WHEN NEW.status IN ('on_duty','borrowed') THEN 'returned' ELSE 'cleared' END;

  -- The movement that drove this status change = the most-recent non-AWOL-pipeline
  -- movement for this guard, created within the same window as this status update.
  SELECT id INTO v_movement_id
    FROM public.guard_movement_reports
   WHERE guard_id = NEW.id
     AND created_at >= now() - interval '1 hour'
     AND movement_type NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent')
   ORDER BY created_at DESC
   LIMIT 1;

  UPDATE public.awol_cases
     SET closed_at = now(), outcome = v_outcome, closing_movement_id = v_movement_id
   WHERE id = v_case_id;

  -- sequence mirror resets to 0 via the awol_sync_notice_sequence trigger on the case update.
  RETURN NEW;
END; $$;

REVOKE EXECUTE ON FUNCTION public.awol_auto_offramp() FROM public, anon, authenticated;
