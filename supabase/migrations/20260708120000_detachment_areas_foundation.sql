-- 20260708120000_detachment_areas_foundation.sql
-- Detachment Areas foundation: unify the DAR area model with Post Inspections.
-- ADDITIVE / non-breaking. Keeps all inspection reads working (compat via the
-- preserved tables + a two-way sync trigger, see 20260708120100).

-- 1) Areas gain a colour (DAR area accent). Nullable; UI falls back to a palette.
ALTER TABLE public.inspection_quadrants
  ADD COLUMN IF NOT EXISTS color text;

COMMENT ON COLUMN public.inspection_quadrants.color IS
  'DAR area accent colour (hex, e.g. #2563eb). NULL = fall back to palette by sort_order.';

-- 2) Post -> area membership for the DAR (canonical for grouping).
--    NB: distinct from detachments.area (region text). This is a post grouping FK.
ALTER TABLE public.detachment_posts
  ADD COLUMN IF NOT EXISTS area_id uuid
    REFERENCES public.inspection_quadrants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS detachment_posts_area_idx
  ON public.detachment_posts (area_id) WHERE area_id IS NOT NULL;

COMMENT ON COLUMN public.detachment_posts.area_id IS
  'DAR display area (FK inspection_quadrants). Kept in sync with inspection_quadrant_posts by trigger. NULL = ungrouped.';

-- 3) Per-post scheduled-hours override. NULL = inherit detachment default
--    (detachments.duty_ds_start/end, duty_ns_start/end).
ALTER TABLE public.detachment_posts
  ADD COLUMN IF NOT EXISTS ds_start time,
  ADD COLUMN IF NOT EXISTS ds_end   time,
  ADD COLUMN IF NOT EXISTS ns_start time,
  ADD COLUMN IF NOT EXISTS ns_end   time;

-- 4) Backfill area_id from the existing 1:1 membership (post_id is UNIQUE there).
--    Runs BEFORE the sync trigger is created, so no trigger churn.
UPDATE public.detachment_posts dp
   SET area_id = qp.quadrant_id
  FROM public.inspection_quadrant_posts qp
 WHERE qp.post_id = dp.id
   AND dp.area_id IS DISTINCT FROM qp.quadrant_id;
