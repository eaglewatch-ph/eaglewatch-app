-- ============================================================================
-- enforce_admin_movement_acked()
--
-- Defensive trigger: any INSERT into guard_movement_reports where the
-- submitter is an admin and review_status would land on 'pending' is
-- auto-flipped to 'acknowledged'. Mirrors what lib/movements/submit.ts
-- (audience='admin') already does in app code — this trigger is the
-- structural backstop for raw-SQL writes (seed scripts, manual fixes,
-- bulk imports) that bypass the unified entry point.
--
-- What it does NOT do
--   * Touch applied_to_status. The app-side admin path explicitly flips
--     employees.status alongside applied_to_status=TRUE in a single unit
--     of work; the trigger can't sync employees safely (we don't know
--     the prior status to revert if the row is later cancelled). Leaving
--     applied_to_status=FALSE means any downstream "needs sync" worker
--     will pick the row up — safe default.
--   * Override an explicit 'flagged' or 'cancelled' (admin-filed duplicates
--     correctly land on 'flagged'; admin-cancelled rows stay cancelled).
--   * Fire on UPDATE — only on INSERT. An admin who actively flips a row
--     back to 'pending' via the UI (rare, but possible during a reset)
--     keeps that intent.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.enforce_admin_movement_acked()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.review_status = 'pending' THEN
    IF EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = NEW.submitted_by
        AND 'admin' = ANY(p.roles)
    ) THEN
      NEW.review_status := 'acknowledged';
      NEW.reviewer_id   := COALESCE(NEW.reviewer_id, NEW.submitted_by);
      NEW.reviewed_at   := COALESCE(NEW.reviewed_at, now());
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.enforce_admin_movement_acked IS
  'Auto-acknowledge admin-submitted guard movements on INSERT. Backstop for raw-SQL paths bypassing lib/movements/submit.ts (audience=admin).';

DROP TRIGGER IF EXISTS enforce_admin_movement_acked_tr ON public.guard_movement_reports;

CREATE TRIGGER enforce_admin_movement_acked_tr
BEFORE INSERT ON public.guard_movement_reports
FOR EACH ROW
EXECUTE FUNCTION public.enforce_admin_movement_acked();
