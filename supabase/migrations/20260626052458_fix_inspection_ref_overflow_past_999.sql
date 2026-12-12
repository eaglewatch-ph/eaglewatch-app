-- Hotfix: single-post inspection reference generators truncated 4-digit sequences.
--
-- Both set_inspection_ref() (McDo) and set_planet_sports_inspection_ref() (Planet
-- Sports) formatted the yearly sequence with LPAD(seq::text, 3, '0'). PostgreSQL's
-- LPAD *truncates* when the string is longer than the width, so once the yearly
-- count passed 999 the next value (1000) was rendered as '100' -- colliding with the
-- already-existing INS-2026-100 and failing every new insert with a unique-constraint
-- violation (sa_inspections_sp_inspection_ref_key). This broke ALL new McDo single-post
-- inspections agency-wide starting 2026-06-26 ~00:05 PHT (the 1000th of the year).
--
-- Fix: pad to a MINIMUM of 3 digits but never truncate, so 1000 -> 'INS-2026-1000'.
-- Existing refs are unaffected; no backfill required.

CREATE OR REPLACE FUNCTION public.set_inspection_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  yr   text;
  seq  int;
BEGIN
  IF NEW.inspection_ref IS NOT NULL THEN
    RETURN NEW;
  END IF;
  yr := to_char(NOW() AT TIME ZONE 'Asia/Manila', 'YYYY');
  SELECT COALESCE(MAX(
    CAST(NULLIF(split_part(inspection_ref, '-', 3), '') AS int)
  ), 0) + 1
  INTO seq
  FROM sa_inspections_sp
  WHERE inspection_ref LIKE 'INS-' || yr || '-%';
  NEW.inspection_ref := 'INS-' || yr || '-' || LPAD(seq::text, GREATEST(3, char_length(seq::text)), '0');
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_planet_sports_inspection_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  yr  text;
  seq int;
BEGIN
  IF NEW.inspection_ref IS NOT NULL THEN
    RETURN NEW;
  END IF;
  yr := to_char(NOW() AT TIME ZONE 'Asia/Manila', 'YYYY');
  SELECT COALESCE(MAX(
    CAST(NULLIF(split_part(inspection_ref, '-', 4), '') AS int)
  ), 0) + 1
  INTO seq
  FROM public.sa_inspections_planet_sports_sp
  WHERE inspection_ref LIKE 'INS-PS-' || yr || '-%';
  NEW.inspection_ref := 'INS-PS-' || yr || '-' || LPAD(seq::text, GREATEST(3, char_length(seq::text)), '0');
  RETURN NEW;
END;
$function$;
