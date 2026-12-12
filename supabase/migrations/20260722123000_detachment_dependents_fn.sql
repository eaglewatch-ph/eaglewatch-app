-- detachment_dependents(p_id): returns every child table that currently has
-- rows referencing this detachment, with the row count.
--
-- Used to pre-flight a detachment hard-delete. A detachment with ANY dependent
-- rows must be retired via status = 'terminated', NEVER destroyed: a hard
-- DELETE would CASCADE-wipe DAR / IDOF / inspection / supervisor history and
-- NULL the detachment off employees + sound-offs + movements. Only a truly
-- empty, never-used detachment is safe to delete.
--
-- Built dynamically over the FK catalog (every FK whose parent is
-- detachments.id) so newly-added references are covered automatically without
-- ever editing this function again.

CREATE OR REPLACE FUNCTION public.detachment_dependents(p_id uuid)
RETURNS TABLE (referencing_table text, referencing_column text, row_count bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r record;
  n bigint;
BEGIN
  FOR r IN
    SELECT tc.table_name AS tbl, kcu.column_name AS col
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
     AND tc.constraint_schema = kcu.constraint_schema
    JOIN information_schema.constraint_column_usage ccu
      ON tc.constraint_name = ccu.constraint_name
     AND tc.constraint_schema = ccu.constraint_schema
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND tc.table_schema = 'public'
      AND ccu.table_schema = 'public'
      AND ccu.table_name = 'detachments'
      AND ccu.column_name = 'id'
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE %I = $1', r.tbl, r.col)
      INTO n USING p_id;
    IF n > 0 THEN
      referencing_table  := r.tbl;
      referencing_column := r.col;
      row_count          := n;
      RETURN NEXT;
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.detachment_dependents(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.detachment_dependents(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.detachment_dependents(uuid) TO service_role;
