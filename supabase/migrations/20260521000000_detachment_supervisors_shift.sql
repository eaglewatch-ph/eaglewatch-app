-- 20260521000000_detachment_supervisors_shift.sql
-- Adds the `shift` column to detachment_supervisors. Drives per-supervisor
-- scope in the allowance Standard formula:
--   DC          → detachment-wide scope (shift irrelevant)
--   ADC, SIC    → own-shift scope (subtract same-shift siblings only)
--   SA          → roving (shift is NULL)

ALTER TABLE public.detachment_supervisors
  ADD COLUMN shift text NULL
  CHECK (shift IN ('DS', 'NS') OR shift IS NULL);

COMMENT ON COLUMN public.detachment_supervisors.shift IS
  'DS / NS / NULL. Drives the on-shift scope in allowance Standard formula. Roving SAs are always NULL.';
