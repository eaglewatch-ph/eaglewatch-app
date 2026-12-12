-- Map View P1: geocoding columns on detachments.
-- Coordinates + provenance so the (future) Map View can plot active sites and
-- so we can distinguish precise vs approximate vs manually-set vs failed pins.
-- New columns inherit the existing detachments RLS (authenticated read,
-- admin write, SA-scoped update) — no policy changes needed.

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS latitude double precision;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS longitude double precision;

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS geocode_precision text
  CHECK (geocode_precision IS NULL OR geocode_precision IN
    ('rooftop','range','approximate','manual','failed'));

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS geocode_source text
  CHECK (geocode_source IS NULL OR geocode_source IN ('google','manual'));

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS geocoded_at timestamptz;

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS geocode_stale boolean NOT NULL DEFAULT false;

ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS geocode_query text;

COMMENT ON COLUMN public.detachments.geocode_precision IS
  'rooftop|range|approximate from Google location_type; manual when set via pasted link; failed when geocoding returned nothing';
COMMENT ON COLUMN public.detachments.geocode_source IS 'google = batch geocoded; manual = set from a pasted Maps link (locked from batch overwrite)';
COMMENT ON COLUMN public.detachments.geocode_stale IS 'true when the address changed after last geocode; batch geocoder re-processes these (unless source = manual)';
