-- Allow 'places' as a geocode_source so we can distinguish coordinates resolved
-- via Google Places Text Search (establishment-first) from the address-first
-- Geocoding API ('google') and hand-pinned coords ('manual'). Provenance only —
-- 'places' hits are written with geocode_precision = 'rooftop'.

ALTER TABLE public.detachments
  DROP CONSTRAINT IF EXISTS detachments_geocode_source_check;

ALTER TABLE public.detachments
  ADD CONSTRAINT detachments_geocode_source_check
  CHECK (
    geocode_source IS NULL
    OR geocode_source = ANY (ARRAY['google'::text, 'places'::text, 'manual'::text])
  );
