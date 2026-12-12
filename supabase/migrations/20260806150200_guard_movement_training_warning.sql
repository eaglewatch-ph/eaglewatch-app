-- training-assignment-gate: advisory training-eligibility snapshot stamped by
-- submitMovement on assignment_order filings when the retro-enforcement gate
-- reports a gap. Nullable, no backfill, written server-side only.
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS training_warning jsonb;

COMMENT ON COLUMN public.guard_movement_reports.training_warning IS
  'Advisory training-gap snapshot at filing time: {reason, curriculum_id, curriculum_name, worst_due_at, grace_ends_at, past_grace, mode, checked_at}. NULL = compliant or check skipped.';
