-- Exit sub-reason on AWOL (Verified) — owner pre-merge addition to D5 (#815).
--
-- WHY: the reason an AWOL guard gives usually surfaces at CONFIRMATION time
-- ("texted that he found another job"), weeks before the case escalates to
-- awol_permanent. Widening the type gate lets AwolVerifiedForm capture it
-- then; the AWOL-notices batch approval carries it forward onto the
-- auto-filed awol_permanent movement (4th notice), whose apply stamps the
-- episode via the existing lifecycle trigger.
--
-- awol_confirmed itself is NOT terminal — its movement never closes an
-- episode and never gets an exit_movement_id link, so the sub-reason lives
-- only on the movement row until the escalation carry-forward. TS twin:
-- EXIT_SUB_REASON_MOVEMENT_TYPES in lib/movements/labels.ts.
ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_exit_sub_reason_check;
ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_exit_sub_reason_check
  CHECK (
    exit_sub_reason IS NULL OR (
      movement_type IN ('resigned', 'dismissed', 'backout', 'awol_permanent', 'awol_confirmed')
      AND exit_sub_reason IN (
        'pay', 'distance', 'family_personal', 'health', 'another_job',
        'abroad', 'schooling', 'post_assignment', 'client_conflict',
        'attendance', 'performance', 'misconduct', 'client_request',
        'requirements', 'other'
      )
    )
  );
