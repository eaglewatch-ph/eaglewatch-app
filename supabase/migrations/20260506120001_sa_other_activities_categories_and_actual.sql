-- Add snapshot column for actual time spent at submission
ALTER TABLE sa_other_activities
  ADD COLUMN IF NOT EXISTS actual_time_spent_mins integer;

-- Migrate existing 'client_meeting' rows to face-to-face variant
UPDATE sa_other_activities
   SET category = 'client_meeting_face_to_face'
 WHERE category = 'client_meeting';

-- Replace CHECK constraint with expanded value set (12 values)
ALTER TABLE sa_other_activities DROP CONSTRAINT IF EXISTS sa_other_activities_category_check;
ALTER TABLE sa_other_activities
  ADD CONSTRAINT sa_other_activities_category_check
  CHECK (category IN (
    'critical_incident_handling',
    'cctv_review',
    'store_opening',
    'guard_recruitment',
    'errand',
    'police_coordination',
    'dtr_encoding',
    'client_meeting_online',
    'client_meeting_face_to_face',
    'projection_monitoring_encoding',
    'manpower_handling',
    'other'
  ));
