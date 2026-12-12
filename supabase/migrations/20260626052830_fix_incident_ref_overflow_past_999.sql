-- Same LPAD-truncation class of bug as the inspection ref generators:
-- set_incident_ref() formats INC-YYYY-NNN with LPAD(n::text, 3, '0'), which truncates
-- 4-digit sequences once a year exceeds 999 critical incidents (e.g. 1000 -> '100',
-- colliding with the existing INC-YYYY-100). Pad to a minimum of 3 digits without
-- truncating. No behaviour change below 1000; no backfill required.
-- (2026 is currently at ~35 incidents, so this is a latent fix, not an active outage.)

CREATE OR REPLACE FUNCTION public.set_incident_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  yr text;
  n   int;
BEGIN
  yr := TO_CHAR(NEW.incident_date, 'YYYY');
  SELECT COALESCE(MAX(CAST(SPLIT_PART(incident_ref, '-', 3) AS int)), 0) + 1
    INTO n
    FROM sa_critical_incidents
   WHERE incident_ref LIKE 'INC-' || yr || '-%';
  NEW.incident_ref := 'INC-' || yr || '-' || LPAD(n::text, GREATEST(3, char_length(n::text)), '0');
  RETURN NEW;
END;
$function$;
