-- Add SA visit start_time / end_time (clock times). Allow sa_id null so the
-- superadmin (who has no employees row) can submit test records.
ALTER TABLE public.sa_inspections_sp
  ADD COLUMN IF NOT EXISTS start_time time,
  ADD COLUMN IF NOT EXISTS end_time time;

ALTER TABLE public.sa_inspections_sp
  ALTER COLUMN sa_id DROP NOT NULL;
