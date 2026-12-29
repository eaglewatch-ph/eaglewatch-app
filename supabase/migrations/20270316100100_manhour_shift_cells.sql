-- manhour_shift_cells: the duty side of Manhour Deviation in one request. One entry per (store, date, shift) with the
-- filed hours and whether an end report is still owed, as ONE jsonb value (PostgREST's 1000-row cap does not apply).
-- SECURITY INVOKER: row-level security of dtr_entries decides what each viewer sees, as in compute_dtr_shift_sums.
-- The comparison against the authorization stays in TypeScript (lib/deviations/shift-hours.ts).
-- Shape: { "<detachment_id>": [["YYYY-MM-DD", "DS"|"NS", hours, open], ...], ... }; {} when nothing.

CREATE OR REPLACE FUNCTION public.manhour_shift_cells(
  p_detachment_ids uuid[],
  p_period_start date,
  p_period_end date
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_object_agg(store.detachment_id, store.cells), '{}'::jsonb)
  FROM (
    SELECT cell.detachment_id,
           jsonb_agg(jsonb_build_array(cell.work_date, cell.shift, cell.hours, cell.open)
                     ORDER BY cell.work_date, cell.shift) AS cells
    FROM (
      SELECT d.detachment_id,
             d.work_date,
             CASE WHEN lower(d.shift) IN ('ds', 'day') THEN 'DS' ELSE 'NS' END AS shift,
             COALESCE(SUM(d.hours_rendered), 0) AS hours,
             COALESCE(bool_or(d.hours_rendered IS NULL AND d.status = 'present'
                              AND d.time_in IS NOT NULL AND d.time_out IS NULL), false) AS open
      FROM public.dtr_entries d
      WHERE d.detachment_id = ANY(p_detachment_ids)
        AND d.work_date >= p_period_start
        AND d.work_date <= p_period_end
        AND lower(d.shift) IN ('ds', 'day', 'ns', 'night')
      GROUP BY 1, 2, 3
    ) cell
    GROUP BY cell.detachment_id
  ) store
$$;

COMMENT ON FUNCTION public.manhour_shift_cells(uuid[], date, date) IS 'Manhour Deviation: duty hours and open end reports per store, date and shift (invoker, RLS applies).';

REVOKE EXECUTE ON FUNCTION public.manhour_shift_cells(uuid[], date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manhour_shift_cells(uuid[], date, date) TO authenticated, service_role;
