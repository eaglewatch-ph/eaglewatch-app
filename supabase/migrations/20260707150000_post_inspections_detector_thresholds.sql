-- Post Inspections follow-up: make the findings detector thresholds
-- per-detachment configurable (were v1 constants in lib/post-inspections/
-- findings.ts). Defaults preserve the shipped behavior exactly.
ALTER TABLE public.inspection_configs
  ADD COLUMN distance_threshold_m  integer NOT NULL DEFAULT 200,
  ADD COLUMN backfill_min_count    integer NOT NULL DEFAULT 5,
  ADD COLUMN backfill_window_min   integer NOT NULL DEFAULT 20,
  ADD COLUMN backfill_near_end_min integer NOT NULL DEFAULT 45;
