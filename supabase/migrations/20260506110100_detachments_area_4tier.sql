-- ================================================================
-- Detachments area: 2-tier -> 4-tier (NCR / Luzon / Visayas / Mindanao)
--
-- Replaces the legacy 'Metro Manila' / 'Province' enum with the four
-- standard Philippine regional groupings used by the user. After this
-- migration `detachments.area` IS the section — `sectionForCluster`
-- becomes a no-op identity in the app code.
--
-- Backfill rules (applied to live rows):
--   'Metro Manila' -> 'NCR'
--   'Province' + city in (Bacolod, Cebu, Dumaguete, Iloilo, Tacloban) -> 'Visayas'
--   'Province' + city in (Cagayan De Oro, Cotabato, Davao, General Santos) -> 'Mindanao'
--   'Province' + everything else -> 'Luzon'
-- ================================================================

ALTER TABLE public.detachments
  DROP CONSTRAINT IF EXISTS detachments_area_check;

UPDATE public.detachments
   SET area = 'NCR'
 WHERE area = 'Metro Manila';

UPDATE public.detachments
   SET area = 'Visayas'
 WHERE area = 'Province'
   AND city IN ('Bacolod', 'Cebu', 'Dumaguete', 'Iloilo', 'Tacloban');

UPDATE public.detachments
   SET area = 'Mindanao'
 WHERE area = 'Province'
   AND city IN ('Cagayan De Oro', 'Cotabato', 'Davao', 'General Santos');

UPDATE public.detachments
   SET area = 'Luzon'
 WHERE area = 'Province';

ALTER TABLE public.detachments
  ADD CONSTRAINT detachments_area_check
  CHECK (area IN ('NCR', 'Luzon', 'Visayas', 'Mindanao'));
