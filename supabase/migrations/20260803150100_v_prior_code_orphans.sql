-- 20260803150100_v_prior_code_orphans.sql
--
-- Detection half of the prior-guard-code integrity fix (the prevention half is
-- 20260803150000, which teaches the roster-reseed RPC to mint marker episodes).
--
-- `employees.previous_guard_codes` is DERIVED from `employee_employment_episodes`
-- by `_sync_previous_guard_codes_from_episodes()`. Stored and derived are supposed
-- to be the same set. This view is every place they are NOT, in both directions:
--
--   • direction = 'unbacked'  — the code sits in the ARRAY with no backing closed
--     episode. This is ARMED DATA LOSS: the next episode write for that employee
--     (a movement, a status change, the biweekly reseed) recomputes the array and
--     the code is gone, with no error and no log. This is the direction that cost
--     us 141 codes before 20260728010600 materialised them.
--
--   • direction = 'underived' — a closed EPISODE carries a code the array does
--     not. Nothing is lost, but the code is invisible to guard-code search and to
--     external-sheet / vendor-CSV matching (invariant #16) until something happens
--     to touch that employee's episodes and the trigger self-heals it.
--
-- Both read 0 on prod today, which is the point: this is a tripwire, not a
-- worklist. Surfaced by the `unbacked-prior-codes` anomaly. Cheap for the same
-- reason — only ~910 employees carry any prior codes at all, and the 'underived'
-- half scans only closed coded episodes.

CREATE OR REPLACE VIEW public.v_prior_code_orphans
WITH (security_invoker = true) AS
  -- In the array, no backing episode.
  SELECT
    e.id            AS employee_id,
    e.full_name     AS full_name,
    e.guard_code    AS guard_code,
    e.status        AS status,
    e.employee_type AS employee_type,
    c.code          AS code,
    'unbacked'::text AS direction
  FROM public.employees e
  CROSS JOIN LATERAL unnest(COALESCE(e.previous_guard_codes, '{}')) AS c(code)
  WHERE c.code IS NOT NULL
    AND c.code <> ''
    AND c.code <> COALESCE(e.guard_code, '')
    AND NOT EXISTS (
      SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = e.id
        AND ep.guard_code = c.code
        AND ep.exit_reason IS NOT NULL)

  UNION ALL

  -- Backed by an episode, missing from the array.
  SELECT DISTINCT
    e.id,
    e.full_name,
    e.guard_code,
    e.status,
    e.employee_type,
    ep.guard_code,
    'underived'::text
  FROM public.employee_employment_episodes ep
  JOIN public.employees e ON e.id = ep.employee_id
  WHERE ep.guard_code IS NOT NULL
    AND ep.guard_code <> ''
    AND ep.exit_reason IS NOT NULL
    AND ep.guard_code <> COALESCE(e.guard_code, '')
    AND NOT (ep.guard_code = ANY(COALESCE(e.previous_guard_codes, '{}')));

COMMENT ON VIEW public.v_prior_code_orphans IS
  'Prior-guard-code drift, both directions: previous_guard_codes vs the episodes '
  'it is derived from. direction=unbacked is armed data loss (array code with no '
  'marker episode); direction=underived is a code hidden from search until the '
  'next episode write. Expected to be empty — read by the unbacked-prior-codes anomaly.';

-- security_invoker view: RLS of the caller applies, and it must not be readable
-- anonymously (Supabase lint 0010 — see reference_security_definer_view_advisor_fix).
REVOKE ALL ON public.v_prior_code_orphans FROM anon;
GRANT SELECT ON public.v_prior_code_orphans TO authenticated;
GRANT SELECT ON public.v_prior_code_orphans TO service_role;
