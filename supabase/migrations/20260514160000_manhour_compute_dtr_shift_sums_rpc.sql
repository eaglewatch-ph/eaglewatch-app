-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- ================================================================
-- compute_dtr_shift_sums — server-side DTR aggregation for the Manhour
-- Totals view. Without this, the loader pulls every DTR row in the
-- period (60k+ rows for 30 days × 500 detachments) and sums in JS.
-- This RPC returns one row per detachment with pre-summed DS/NS hours.
--
-- Returns rows only for detachments that have any DTR activity in the
-- period — the caller fills in zeros for missing detachments.
-- ================================================================

CREATE OR REPLACE FUNCTION public.compute_dtr_shift_sums(
  p_detachment_ids uuid[],
  p_period_start date,
  p_period_end date
)
RETURNS TABLE(
  detachment_id   uuid,
  ds_actual_hrs   numeric,
  ns_actual_hrs   numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT
    d.detachment_id,
    COALESCE(SUM(d.hours_rendered) FILTER (WHERE LOWER(d.shift) IN ('day', 'ds')),   0)::numeric AS ds_actual_hrs,
    COALESCE(SUM(d.hours_rendered) FILTER (WHERE LOWER(d.shift) IN ('night', 'ns')), 0)::numeric AS ns_actual_hrs
  FROM public.dtr_entries d
  WHERE d.detachment_id = ANY(p_detachment_ids)
    AND d.work_date >= p_period_start
    AND d.work_date <= p_period_end
    AND d.hours_rendered IS NOT NULL
  GROUP BY d.detachment_id
$$;

GRANT EXECUTE ON FUNCTION public.compute_dtr_shift_sums(uuid[], date, date) TO authenticated, service_role;
