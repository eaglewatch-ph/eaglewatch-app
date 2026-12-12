-- set_incident_ref(): stamp the Critical Incident reference year in PHT.
--
-- `TO_CHAR(NEW.incident_date, 'YYYY')` on a timestamptz renders in the SESSION
-- timezone, which is UTC for PostgREST / the Supabase pooler. Once
-- `incident_date` holds a true instant (the incident_date timezone fix), an
-- incident filed in the first 8 hours of Jan 1 PHT is 16:00-23:59 Dec 31 UTC
-- and would be stamped `INC-<previous year>-…`.
--
-- `generate_uir_ref()` already converts with `AT TIME ZONE 'Asia/Manila'`; this
-- brings its Critical Incident sibling in line. Sequencing is unchanged — the
-- MAX() scan is keyed on the year string, so it follows the corrected year.
--
-- Trigger wiring is untouched: `trg_incident_ref` stays BEFORE INSERT ... WHEN
-- (new.incident_ref IS NULL), so no existing reference is ever regenerated —
-- including by the -8h backfill, which is an UPDATE.
--
-- Body copied from the live `pg_get_functiondef` output; only the TO_CHAR line
-- changes.

CREATE OR REPLACE FUNCTION public.set_incident_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  yr text;
  n   int;
BEGIN
  yr := TO_CHAR(NEW.incident_date AT TIME ZONE 'Asia/Manila', 'YYYY');
  SELECT COALESCE(MAX(CAST(SPLIT_PART(incident_ref, '-', 3) AS int)), 0) + 1
    INTO n
    FROM sa_critical_incidents
   WHERE incident_ref LIKE 'INC-' || yr || '-%';
  NEW.incident_ref := 'INC-' || yr || '-' || LPAD(n::text, GREATEST(3, char_length(n::text)), '0');
  RETURN NEW;
END;
$function$;
