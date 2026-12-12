-- Family-visit cadence questions (only filled when civil_status is married
-- or separated; spouse question is hidden for separated). Stored as free
-- text — typical answers are short Filipino frequency phrases like
-- "araw-araw", "lingguhan", "buwanan".
ALTER TABLE public.accessibility_reports
  ADD COLUMN IF NOT EXISTS children_visit_frequency text,
  ADD COLUMN IF NOT EXISTS spouse_visit_frequency   text;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS children_visit_frequency text,
  ADD COLUMN IF NOT EXISTS spouse_visit_frequency   text;

-- Travel time is now captured per direction. The legacy single-value
-- travel_time column on employees stays in place for backwards compatibility
-- with HR-side data; new submissions write to the split columns.
ALTER TABLE public.accessibility_reports
  ADD COLUMN IF NOT EXISTS travel_time_to_detachment text,
  ADD COLUMN IF NOT EXISTS travel_time_home          text;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS travel_time_to_detachment text,
  ADD COLUMN IF NOT EXISTS travel_time_home          text;
