-- 20260728000200_clear_stale_exit_date_no_episodes.sql
--
-- Tail of 20260728000000. That migration scoped its repair to employees with an
-- OPEN episode, because an open episode is positive evidence the person is
-- currently employed, and it did not want to assume anything about the 189
-- supervisors / SAs who predate the episodes table — for them a set `end_date`
-- could in principle be a legitimately recorded contract end.
--
-- Inspecting the survivors settled it. Exactly two remained, both plainly stale:
--
--   [code removed]  [name removed],  on_duty  start 2018-01-27  end 2018-01-27
--   [code removed] [name removed],  Rosel O.    on_duty  start 2021-01-06  end 2026-04-05
--
-- One has end_date == start_date (an import artefact, not an employment), the
-- other is an on-duty supervisor carrying a 2026 exit date. Neither is a
-- contract end. Both still render an "End Date" against an active person in the
-- Employees masterlist.
--
-- Leaving them also puts the DB out of step with the reseed: a dry run of the
-- 2026-07-27 sheet against the patched `_reseed_employees_run` reports exactly
-- these two as end_date changes, so the next round would clear them anyway.
-- Better to converge now than to let the next reseed look like it did something
-- surprising.
--
-- `v_guard_experience_days` is unaffected: it filters to employee_type='guard',
-- and its no-episode fallback already ignores end_date for a non-terminal
-- status. This is display hygiene, not a service-length change.

INSERT INTO public._backup_stale_end_date_20260728
  (employee_id, guard_code, full_name, employee_type, status, start_date, end_date)
SELECT e.id, e.guard_code, e.full_name, e.employee_type, e.status, e.start_date, e.end_date
FROM public.employees e
WHERE e.end_date IS NOT NULL
  AND e.status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased'])
ON CONFLICT (employee_id) DO NOTHING;

UPDATE public.employees e
   SET end_date = NULL
 WHERE e.end_date IS NOT NULL
   AND e.status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased']);

-- The invariant is now unconditional: nobody mid-employment carries an exit date.
DO $$
DECLARE
  v_left int;
BEGIN
  SELECT count(*) INTO v_left
  FROM public.employees
  WHERE end_date IS NOT NULL
    AND status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased']);
  IF v_left <> 0 THEN
    RAISE EXCEPTION 'employees still carrying an exit date while mid-employment: %', v_left;
  END IF;
END $$;
