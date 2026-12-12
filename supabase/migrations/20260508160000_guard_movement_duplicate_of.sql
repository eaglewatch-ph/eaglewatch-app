-- Duplicate detection: when a movement matches an existing row on
-- (guard_id, movement_type, effective_date, detachment_id), the new row is
-- linked to the original via duplicate_of and auto-flagged for admin review.
-- Both supervisor and admin can submit the same logical order independently
-- (e.g. supervisor files an AO; admin files the same one minutes later) —
-- the second submission lands as 'flagged' so an admin can resolve the
-- conflict instead of having two equivalent acknowledged rows.
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS duplicate_of uuid
    REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL;

-- Helps the per-insert duplicate lookup (small enough; non-unique because we
-- want to ALLOW the duplicate to land — just flagged.)
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_dup_lookup
  ON public.guard_movement_reports(guard_id, movement_type, effective_date, detachment_id);
