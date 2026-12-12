-- ================================================================
-- Migration: sa_other_activities — add explicit end_date for overnight activities
--
-- Adds end_date (defaults to activity_date so existing same-day rows are
-- unaffected). CHECK constraint enforces a positive total duration using
-- (end_date + time_out) > (activity_date + time_in).
--
-- After this migration, downstream consumers (duration helper, payroll
-- grid) must read end_date and may no longer assume end_date == activity_date.
-- ================================================================

ALTER TABLE public.sa_other_activities
  ADD COLUMN IF NOT EXISTS end_date date;

-- Backfill existing rows to current activity_date (they were all same-day
-- under the prior model).
UPDATE public.sa_other_activities
  SET end_date = activity_date
  WHERE end_date IS NULL;

ALTER TABLE public.sa_other_activities
  ALTER COLUMN end_date SET NOT NULL;

-- Total-duration positive: combined end timestamp must exceed start timestamp.
-- This replaces the implicit time_out > time_in constraint that previously
-- lived only in the server action.
ALTER TABLE public.sa_other_activities
  DROP CONSTRAINT IF EXISTS sa_other_activities_positive_duration_check;

ALTER TABLE public.sa_other_activities
  ADD CONSTRAINT sa_other_activities_positive_duration_check
  CHECK ((end_date + time_out) > (activity_date + time_in));

-- Sanity: end_date never precedes activity_date.
ALTER TABLE public.sa_other_activities
  DROP CONSTRAINT IF EXISTS sa_other_activities_end_after_start_check;

ALTER TABLE public.sa_other_activities
  ADD CONSTRAINT sa_other_activities_end_after_start_check
  CHECK (end_date >= activity_date);

-- Re-create the "with_prev" view so end_date is included via select o.*.
-- Drop and recreate instead of CREATE OR REPLACE because column structure changed.
drop view if exists public.sa_other_activities_with_prev;

create view public.sa_other_activities_with_prev as
with all_subs as (
  select submitted_by, submitted_at as filed_at from public.sa_soundoffs
  union all
  select submitted_by, submitted_at from public.sa_inspections_sp
  union all
  select submitted_by, submitted_at from public.sa_inspections_det
  union all
  select submitted_by, created_at  from public.sa_critical_incidents
  union all
  select submitted_by, created_at  from public.sa_accessibility_reports
  union all
  select submitted_by, created_at  from public.sa_other_activities
)
select
  o.*,
  (
    select max(a.filed_at)
    from all_subs a
    where a.submitted_by = o.submitted_by
      and a.filed_at < o.created_at
  ) as previous_activity_at
from public.sa_other_activities o;

grant select on public.sa_other_activities_with_prev to authenticated;
