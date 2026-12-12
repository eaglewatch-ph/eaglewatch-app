-- Revert: per user request, the logbook section is always shown for now.
-- The N/A toggle (added in 20260507120000) is being removed; per-client
-- inspection forms will replace the multi-client toggle approach.
ALTER TABLE public.sa_inspections_sp DROP COLUMN IF EXISTS logbook_na;
