-- ================================================================
-- Bootstrap out-of-band COLUMNS
--
-- 38 columns exist on the live EWI database but are created by no
-- migration (added out-of-band via the dashboard, same story as the
-- bootstrap tables/functions in 000). Later migrations index them
-- (the 2026-05-09 perf sweep), read them in views/functions
-- (duty_end_for_shift reads detachments.duty_ds_end, get_orphan_storage_paths
-- reads sa_soundoffs.photo_url, the inspection-ref / score triggers read
-- sa_inspections*.{inspection_ref,overall_score} + sa_critical_incidents.*),
-- so a clean replay fails without them.
--
-- Placed at 20260508130000: after the last affected table is created
-- (sa_inspections_planet_sports_sp @ 20260508120000) and before the first
-- migration that references any of these columns (perf sweep @ 20260509120000).
-- ADD COLUMN IF NOT EXISTS so it is a no-op if a future migration ever
-- takes ownership. Definitions captured from EWI live on 2026-06-04.
-- ================================================================

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS store_type text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS store_code text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS contact_name text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS contact_position text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS has_parking boolean DEFAULT false;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS has_cctv boolean DEFAULT false;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS has_alarm boolean DEFAULT false;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS sa_name_raw text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_time_ds text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_time_ns text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_hrs_override numeric;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_ds_start time without time zone;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_ds_end time without time zone;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_ns_start time without time zone;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS duty_ns_end time without time zone;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS franchise_owner text;

ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS address_is_current boolean DEFAULT false;
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS mode_of_transportation text;
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS travel_time text;
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS address_is_confirmed boolean DEFAULT false;

ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS is_resolved boolean DEFAULT false;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS resolved_at timestamp with time zone;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS resolved_by uuid;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS resolution_notes text;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS incident_type text;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS criticality_rating smallint;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS agency_rating smallint;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS guard_rating smallint;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS status text DEFAULT 'unresolved'::text;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS cctv_requested boolean DEFAULT false;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS cctv_given_to_police boolean DEFAULT false;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS cctv_form_url text;
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS incident_ref text;

ALTER TABLE public.sa_inspections_planet_sports_sp ADD COLUMN IF NOT EXISTS inspection_ref text;
ALTER TABLE public.sa_inspections_planet_sports_sp ADD COLUMN IF NOT EXISTS overall_score numeric;

ALTER TABLE public.sa_inspections_sp ADD COLUMN IF NOT EXISTS inspection_ref text;
ALTER TABLE public.sa_inspections_sp ADD COLUMN IF NOT EXISTS overall_score numeric;

ALTER TABLE public.sa_soundoffs ADD COLUMN IF NOT EXISTS photo_url text;
ALTER TABLE public.sa_soundoffs ADD COLUMN IF NOT EXISTS cities text[] DEFAULT '{}'::text[];
