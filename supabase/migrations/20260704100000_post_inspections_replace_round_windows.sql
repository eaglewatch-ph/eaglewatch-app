-- Post Inspections PR1 review fix: replace one shift's round windows
-- atomically (the action's delete-then-insert could lose data if the
-- insert failed after the delete). SECURITY INVOKER — the table's RLS
-- admin-write policies gate the caller; a non-admin INSERT raises and
-- rolls back the whole transaction.
CREATE OR REPLACE FUNCTION public.replace_inspection_round_windows(
  p_detachment_id uuid,
  p_shift text,
  p_windows jsonb
) RETURNS void
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF p_shift NOT IN ('DS','NS') THEN
    RAISE EXCEPTION 'shift must be DS or NS';
  END IF;
  DELETE FROM public.inspection_round_windows
   WHERE detachment_id = p_detachment_id AND shift = p_shift;
  INSERT INTO public.inspection_round_windows
    (detachment_id, shift, round_no, start_time, end_time)
  SELECT p_detachment_id, p_shift,
         (w->>'round_no')::int, (w->>'start_time')::time, (w->>'end_time')::time
    FROM jsonb_array_elements(p_windows) AS w;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.replace_inspection_round_windows(uuid, text, jsonb) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.replace_inspection_round_windows(uuid, text, jsonb) TO authenticated, service_role;
