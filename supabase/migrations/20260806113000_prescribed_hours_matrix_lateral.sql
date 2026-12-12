-- Perf (Tier 1): evaluate prescribed_hours_for_shift ONCE per (detachment,
-- shift) cell instead of twice. The original body called the function in the
-- SELECT list and again in the WHERE clause, and Postgres does not dedupe the
-- two calls — every matrix evaluation ran ~1,200 idof_entries lookups twice.
-- Hoisting the call into a LATERAL subquery names the result once and lets
-- both the projection and the NULL filter read it.
--
-- Behavior-identical: same rows, same columns, same NULL-omission rule. The
-- function still deliberately contains NO rule of its own — the single copy of
-- the baseline rule stays in prescribed_hours_for_shift (see the 20260728090000
-- migration + docs/runbooks/extension-signals.md).

CREATE OR REPLACE FUNCTION public.prescribed_hours_matrix(p_work_date date)
RETURNS TABLE (detachment_id uuid, shift text, hours numeric)
LANGUAGE sql
STABLE
AS $$
  SELECT d.id, s.shift, h.hours
    FROM public.detachments d
   CROSS JOIN (VALUES ('DS'), ('NS')) AS s(shift)
   CROSS JOIN LATERAL (
     SELECT public.prescribed_hours_for_shift(d.id, p_work_date, s.shift) AS hours
   ) h
   WHERE d.status <> 'terminated'
     AND h.hours IS NOT NULL;
$$;

COMMENT ON FUNCTION public.prescribed_hours_matrix(date) IS
  'Per-(detachment, shift) prescribed hours for every non-terminated detachment on a date. Wraps prescribed_hours_for_shift; holds no rule of its own. See docs/runbooks/extension-signals.md.';
