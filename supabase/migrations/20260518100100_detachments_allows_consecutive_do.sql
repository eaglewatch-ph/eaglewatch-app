-- supabase/migrations/20260518100100_detachments_allows_consecutive_do.sql
--
-- Gates the "Request Consecutive Day-off" form for province detachments.
-- Default backfill: area != 'NCR'. Admin can override per detachment.

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS allows_consecutive_do boolean NOT NULL DEFAULT FALSE;

UPDATE public.detachments
SET    allows_consecutive_do = TRUE
WHERE  area IS DISTINCT FROM 'NCR';

COMMENT ON COLUMN public.detachments.allows_consecutive_do IS
  'When TRUE, supervisors can file Consecutive Day-off requests for guards at this detachment. Defaults to area != ''NCR'' but admin-overridable.';
