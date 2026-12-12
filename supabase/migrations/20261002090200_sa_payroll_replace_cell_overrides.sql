-- SA payroll: replace a cell override range in ONE statement.
--
-- WHY. saveCellOverride replaced an hour range with two PostgREST calls: DELETE
-- the range, then INSERT one row per hour. While the table had no DELETE policy
-- the DELETE did nothing (stacking duplicates). Now that 20261002090000 makes it
-- real, an INSERT that fails after it — a transient error, or a concurrent save
-- winning the UNIQUE cell key from 20261002090100 — would leave the SA's hours
-- with NO label. One function call is one transaction: all of it or none.
--
-- HOW. SECURITY INVOKER: every row is still judged by the caller's own RLS —
-- own (primary or linked login) or admin, refused on a submitted or approved
-- DMC — so this grants nothing the two separate calls did not. edited_by is
-- auth.uid(), which the INSERT policy requires anyway. The app keeps its own
-- ownership + lock checks in front (authorizeDmcSubmit, isDmcLocked).
-- Hours are integers 0–24 (end exclusive); 24 is stored as time '24:00'.

CREATE OR REPLACE FUNCTION public.sa_payroll_replace_cell_overrides(
  p_payroll_dmc_id uuid,
  p_cell_date date,
  p_start_hour integer,
  p_end_hour integer,
  p_original_value text,
  p_override_value text,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_start_hour IS NULL OR p_end_hour IS NULL
     OR p_start_hour < 0 OR p_end_hour > 24 OR p_end_hour <= p_start_hour THEN
    RAISE EXCEPTION 'Invalid hour range % to %', p_start_hour, p_end_hour
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.sa_payroll_cell_overrides
  WHERE payroll_dmc_id = p_payroll_dmc_id
    AND cell_date = p_cell_date
    AND cell_hour_start >= format('%s:00', p_start_hour)::time
    AND cell_hour_start <  format('%s:00', p_end_hour)::time;

  INSERT INTO public.sa_payroll_cell_overrides
    (payroll_dmc_id, cell_date, cell_hour_start, cell_hour_end,
     original_value, override_value, reason, edited_by)
  SELECT p_payroll_dmc_id, p_cell_date,
         format('%s:00', h)::time, format('%s:00', h + 1)::time,
         CASE WHEN h = p_start_hour THEN p_original_value END,
         p_override_value, p_reason, (SELECT auth.uid())
  FROM generate_series(p_start_hour, p_end_hour - 1) AS h;
END;
$$;

REVOKE ALL ON FUNCTION public.sa_payroll_replace_cell_overrides(uuid, date, integer, integer, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sa_payroll_replace_cell_overrides(uuid, date, integer, integer, text, text, text) TO authenticated;
