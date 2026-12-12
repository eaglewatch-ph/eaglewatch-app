-- ================================================================
-- Migration 027: sa_other_activities — GPS + travel/time-spent fields
-- Brings the Other Activities form in line with the inspection forms.
-- ================================================================

ALTER TABLE public.sa_other_activities
  ADD COLUMN IF NOT EXISTS latitude          double precision,
  ADD COLUMN IF NOT EXISTS longitude         double precision,
  ADD COLUMN IF NOT EXISTS travel_time_mins  integer,
  ADD COLUMN IF NOT EXISTS time_spent_mins   integer;
