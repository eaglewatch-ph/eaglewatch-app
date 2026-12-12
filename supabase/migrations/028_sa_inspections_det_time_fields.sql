-- ================================================================
-- Migration 028: sa_inspections_det — time_in / time_out / time_spent_mins
-- Aligns the Detachment inspection form with Single Post (which already
-- has time_spent_mins) so the payroll grid can span cells correctly.
-- ================================================================

ALTER TABLE public.sa_inspections_det
  ADD COLUMN IF NOT EXISTS time_in         time,
  ADD COLUMN IF NOT EXISTS time_out        time,
  ADD COLUMN IF NOT EXISTS time_spent_mins integer;
