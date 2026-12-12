-- Section-level N/A toggle for the Logbook Checking section. When true, the
-- 6 logbook bools and the logbook_rating are excluded from compliance scoring.
-- Used today for non-McDo detachments (Planet Sports, Foot Locker) where the
-- logbook items don't apply; will be removed once those clients get their own
-- inspection forms.
ALTER TABLE public.sa_inspections_sp
  ADD COLUMN IF NOT EXISTS logbook_na boolean NOT NULL DEFAULT false;

-- Logbook rating moved to 1-5 (was 1-10). 0 rows currently >5 so safe to
-- tighten without a backfill.
DO $$
DECLARE
  cname text;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'public.sa_inspections_sp'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%logbook_rating%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.sa_inspections_sp DROP CONSTRAINT %I', cname);
  END IF;
END $$;

ALTER TABLE public.sa_inspections_sp
  ADD CONSTRAINT sa_inspections_sp_logbook_rating_check
  CHECK (logbook_rating BETWEEN 1 AND 5);
