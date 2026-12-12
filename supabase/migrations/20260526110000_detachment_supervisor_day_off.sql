-- 20260526110000_detachment_supervisor_day_off.sql
-- Per-detachment supervisor day-off rule:
--   'standard' = follows the Equitable Day-off rotation (no fixed weekday)
--   'saturday' = supervisor takes Saturday off
--   'sunday'   = supervisor takes Sunday off
-- NULL = unset (will be treated as 'standard' by consumers).

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS supervisor_day_off text
    CHECK (supervisor_day_off IS NULL
           OR supervisor_day_off IN ('standard','saturday','sunday'));
