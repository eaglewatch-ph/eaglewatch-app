-- Fix: last_inspection_at_detachment now excludes soft-deleted inspections.
-- A trashed sa_inspections_sp row should not surface as "last inspection here"
-- on the new-inspection form.

CREATE OR REPLACE FUNCTION public.last_inspection_at_detachment(p_detachment_id uuid)
  RETURNS TABLE(last_inspection_at timestamp with time zone, last_inspection_id uuid)
  LANGUAGE sql
  STABLE
  SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT submitted_at, id FROM public.sa_inspections_sp
  WHERE store_id = p_detachment_id
    AND deleted_at IS NULL
  ORDER BY submitted_at DESC LIMIT 1;
$function$;
