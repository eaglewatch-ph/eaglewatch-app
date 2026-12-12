-- E3 Fit engine (PR6c): home-location geocode for the distance sub-score.
-- Geocoded lazily from the existing street/city form columns (no new address
-- fields). Mirrors detachments.{latitude,longitude,geocode_precision,geocoded_at}.
-- ADD COLUMN inherits the employees table grants — no GRANT block needed.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS latitude          double precision,
  ADD COLUMN IF NOT EXISTS longitude         double precision,
  ADD COLUMN IF NOT EXISTS geocode_precision text,
  ADD COLUMN IF NOT EXISTS geocoded_at       timestamptz;

COMMENT ON COLUMN public.employees.latitude  IS 'Home-address latitude (E3 fit engine); geocoded from street/city. Null = not yet geocoded.';
COMMENT ON COLUMN public.employees.longitude IS 'Home-address longitude (E3 fit engine).';
COMMENT ON COLUMN public.employees.geocode_precision IS 'rooftop|range|approximate|manual|failed (from lib/detachments/geocode.ts).';
COMMENT ON COLUMN public.employees.geocoded_at IS 'When the home address was last geocoded.';
