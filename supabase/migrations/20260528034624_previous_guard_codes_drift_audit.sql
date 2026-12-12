-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Watchdog: surface drift between employees.previous_guard_codes (the
-- trigger-maintained denormalized cache) and what the episodes table
-- says the array should be. Drift would mean either:
--   - A direct UPDATE on employees.previous_guard_codes bypassed the
--     sync trigger (e.g., a future bulk admin script that doesn't fire
--     the right trigger path)
--   - The sync trigger has a logic bug
--   - A row was inserted/edited in a way the trigger didn't catch
--
-- Call this with:
--   SELECT * FROM public._audit_previous_guard_codes_drift();
--
-- Returns empty when in sync. Each row returned is one employee whose
-- cached array doesn't match the canonical value computed from
-- closed-episode codes (matches the body of the sync trigger).

CREATE OR REPLACE FUNCTION public._audit_previous_guard_codes_drift()
RETURNS TABLE (
  employee_id    uuid,
  full_name      text,
  current_code   text,
  actual_codes   text[],
  expected_codes text[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH expected AS (
    SELECT
      e.id AS employee_id,
      COALESCE(
        (SELECT array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC)
         FROM public.employee_employment_episodes ep
         WHERE ep.employee_id = e.id
           AND ep.guard_code IS NOT NULL
           AND ep.guard_code <> COALESCE(e.guard_code, '')
           AND ep.exit_reason IS NOT NULL),
        '{}'::text[]
      ) AS expected_codes
    FROM public.employees e
    WHERE e.employee_type = 'guard'
  )
  SELECT
    e.id,
    e.full_name,
    e.guard_code,
    COALESCE(e.previous_guard_codes, '{}'::text[]),
    expected.expected_codes
  FROM public.employees e
  JOIN expected ON expected.employee_id = e.id
  WHERE COALESCE(e.previous_guard_codes, '{}'::text[]) <> expected.expected_codes
  ORDER BY e.full_name;
$$;

REVOKE ALL ON FUNCTION public._audit_previous_guard_codes_drift() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._audit_previous_guard_codes_drift() TO service_role;
GRANT EXECUTE ON FUNCTION public._audit_previous_guard_codes_drift() TO authenticated;
