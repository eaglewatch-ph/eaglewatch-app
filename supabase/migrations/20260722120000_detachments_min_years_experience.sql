-- 20260722120000_detachments_min_years_experience.sql
-- Optional per-site minimum guard experience (years). NULL = no minimum enforced.
-- Consumed by the "below site minimum" anomaly + Placement Finder / Guard Fit badge.
ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS min_years_experience numeric;

COMMENT ON COLUMN public.detachments.min_years_experience IS
  'Optional minimum total guard experience (years, EW + outside) expected for guards posted here. NULL = no minimum.';
