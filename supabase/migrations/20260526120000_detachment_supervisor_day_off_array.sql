-- Convert supervisor_day_off from text → text[] so a detachment can have
-- multiple fixed days off (e.g. {saturday, sunday}). 'standard' represents
-- the rotating equitable day-off rule and is mutually exclusive with
-- specific weekdays in practice, but the constraint allows any combination
-- of allowed values.

ALTER TABLE public.detachments
  DROP CONSTRAINT IF EXISTS detachments_supervisor_day_off_check;

ALTER TABLE public.detachments
  ALTER COLUMN supervisor_day_off TYPE text[]
  USING CASE
    WHEN supervisor_day_off IS NULL THEN NULL
    ELSE ARRAY[supervisor_day_off]
  END;

ALTER TABLE public.detachments
  ADD CONSTRAINT detachments_supervisor_day_off_check
  CHECK (
    supervisor_day_off IS NULL OR (
      array_length(supervisor_day_off, 1) > 0
      AND supervisor_day_off <@ ARRAY[
        'standard','monday','tuesday','wednesday',
        'thursday','friday','saturday','sunday'
      ]::text[]
    )
  );
