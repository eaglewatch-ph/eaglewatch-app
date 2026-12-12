-- Step 9: drop legacy columns now that no code references them.
-- - haircut_facial_hair, uniform_checklist → replaced by uniform_hygiene_deviations (jsonb)
-- - cctv_dvr_ok → replaced by cctv_defective_count + dvr_defective_count
-- - last_incident_report → removed entirely from the form
-- - violation_form_done → removed entirely from the form
-- - travel_time, time_spent_inside → never used (added then reverted same session); the form uses travel_time_mins / time_spent_mins
-- - last_inspection_date → now derived from last_inspection_at_detachment(uuid) RPC
ALTER TABLE public.sa_inspections_sp
  DROP COLUMN IF EXISTS haircut_facial_hair,
  DROP COLUMN IF EXISTS uniform_checklist,
  DROP COLUMN IF EXISTS cctv_dvr_ok,
  DROP COLUMN IF EXISTS last_incident_report,
  DROP COLUMN IF EXISTS violation_form_done,
  DROP COLUMN IF EXISTS travel_time,
  DROP COLUMN IF EXISTS time_spent_inside,
  DROP COLUMN IF EXISTS last_inspection_date;
