-- 20260826120000_experience_facts_scoped.sql
--
-- get_guard_experience_facts() returns one jsonb blob holding a fact row for
-- EVERY guard in the company — currently ~2.7 MB on the wire. That is the right
-- shape for the Experience page and the ops-map lens, which genuinely need the
-- whole workforce. It is badly wrong for the detachment-profile panels, which
-- read facts for exactly the guards that appear in the episodes they already
-- loaded (≈1,200 in a trailing-12-month window, and far fewer per site) and
-- throw the other ~10,000 away.
--
-- Add an id-scoped variant and make the existing zero-arg function delegate to
-- it, so there is ONE body and no chance of the two drifting:
--
--   get_guard_experience_facts_for(p_employee_ids uuid[])  -- the real body
--   get_guard_experience_facts()                           -- => _for(NULL)
--
-- Deliberately NOT done as `get_guard_experience_facts(uuid[] DEFAULT NULL)`:
-- that signature coexisting with the existing zero-arg one makes a no-arg call
-- ambiguous, and dropping the zero-arg one to avoid that would break the four
-- callers that still want the whole company. A separate name is the boring,
-- safe shape.
--
-- The body below is a verbatim copy of the LIVE definition
-- (pg_get_functiondef, 2026-08-26 — i.e. post-20260813150000_backout_zero_experience)
-- plus a single `p_employee_ids` predicate. NULL = every guard, so the
-- delegating zero-arg call is byte-for-byte the same result as before.

CREATE OR REPLACE FUNCTION public.get_guard_experience_facts_for(p_employee_ids uuid[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(jsonb_agg(fact), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',  emp.id,
      'det', emp.detachment_id,
      'st',  emp.status,
      'ew',  v.ew_days,
      'out', v.outside_days,
      'hs',  COALESCE(hs.earliest, emp.start_date),
      'os',  op.open_start,
      'lx',  lx.last_exit
    ) AS fact
    FROM public.employees emp
    JOIN public.v_guard_experience_days v ON v.employee_id = emp.id
    LEFT JOIN LATERAL (
      SELECT MIN(e.start_date) AS earliest
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id AND e.start_date IS NOT NULL
        -- backout = never started; its start is not a service start
        AND e.exit_reason IS DISTINCT FROM 'backout'
    ) hs ON true
    LEFT JOIN LATERAL (
      SELECT e.start_date AS open_start
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id AND e.exit_reason IS NULL
      ORDER BY e.start_date DESC NULLS LAST
      LIMIT 1
    ) op ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object('d', e.end_date, 'r', e.exit_reason, 'det', e.detachment_id) AS last_exit
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id
        AND e.exit_reason IN ('resigned','dismissed','backout','awol_permanent','deceased')
      ORDER BY e.end_date DESC NULLS LAST
      LIMIT 1
    ) lx ON true
    WHERE emp.employee_type = 'guard'
      -- NULL => every guard (the historical behaviour). An EMPTY array
      -- correctly returns '[]' — a caller that loaded no episodes has no
      -- facts to look up.
      AND (p_employee_ids IS NULL OR emp.id = ANY(p_employee_ids))
  ) s;
$function$;

-- The whole-company entry point is now a one-line delegate. Same name, same
-- signature, same result — every existing caller is untouched.
CREATE OR REPLACE FUNCTION public.get_guard_experience_facts()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT public.get_guard_experience_facts_for(NULL::uuid[]);
$function$;

REVOKE EXECUTE ON FUNCTION public.get_guard_experience_facts_for(uuid[]) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.get_guard_experience_facts_for(uuid[]) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
