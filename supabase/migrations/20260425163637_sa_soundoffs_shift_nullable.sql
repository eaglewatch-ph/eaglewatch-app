-- Allow Day-Off SA sound-off submissions to insert.
--
-- The new-soundoff form has three options: Start of Duty, End of Duty,
-- Day-Off. The action writes type='day_off' and shift=NULL for Day-Off
-- rows, but the original schema (003_reports_attendance.sql) required
-- shift NOT NULL and restricted type to ('start','end') only — so every
-- Day-Off insert was being rejected.
ALTER TABLE public.sa_soundoffs
  ALTER COLUMN shift DROP NOT NULL;

ALTER TABLE public.sa_soundoffs
  DROP CONSTRAINT IF EXISTS sa_soundoffs_type_check;

ALTER TABLE public.sa_soundoffs
  ADD CONSTRAINT sa_soundoffs_type_check
  CHECK (type = ANY (ARRAY['start'::text, 'end'::text, 'day_off'::text]));
