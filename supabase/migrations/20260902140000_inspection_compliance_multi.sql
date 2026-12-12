-- 20260902140000_inspection_compliance_multi.sql
-- PR10 Scale-out. The compliance join now serves N detachments in one call, so
-- the client rollup and the below-target anomaly do not have to fan out one RPC
-- per site.
--
-- get_inspection_compliance (single) becomes a THIN WRAPPER over the multi form.
-- There is exactly one copy of the join logic on purpose: this repo has lost
-- behaviour before to a shared function rewritten in one place while a second
-- copy kept the old rules, with no merge conflict to warn anyone.
--
-- SECURITY INVOKER on both is load-bearing: the rollup must not become a way to
-- read sites the caller's RLS would otherwise deny.
--
-- Body below is a verbatim copy of 20260707140000's, with four changes:
--   1. the three `= p_detachment_id` predicates widened to `= ANY(...)`
--   2. `a.detachment_id` added to the RETURNS TABLE
--   3. `a.detachment_id` added to the SELECT list
--   4. `a.detachment_id` leading the ORDER BY
-- Cross-detachment isolation does NOT rest on those predicates alone: the
-- `covered` CTE self-joins posts on `p.detachment_id = a.detachment_id`, and
-- post_id is a globally unique FK, so an assignment can only ever match its own
-- detachment's posts. See the migration's verification queries in the PR.

CREATE OR REPLACE FUNCTION public.get_inspection_compliance_multi(
  p_detachment_ids uuid[],
  p_from date,
  p_to   date
)
RETURNS TABLE (
  detachment_id uuid,
  assignment_id uuid,
  supervisory_post_id uuid,
  area_code text,
  area_name text,
  shift text,
  day date,
  filed integer,
  required integer,
  supervisor_employee_id uuid,
  supervisor_name text,
  dar_filed boolean
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  WITH covered AS (
    SELECT a.id AS assignment_id, p.id AS post_id
    FROM public.inspection_assignments a
    JOIN public.inspection_quadrant_posts qp
      ON (a.covers_all OR qp.quadrant_id = ANY (a.quadrant_ids))
    JOIN public.detachment_posts p
      ON p.id = qp.post_id AND p.detachment_id = a.detachment_id
    WHERE a.detachment_id = ANY (p_detachment_ids)
      AND a.is_active
      AND (p.shift_filter IS NULL OR p.shift_filter = 'BOTH' OR p.shift_filter = a.shift)
      AND p.id <> a.supervisory_post_id
  ),
  subs AS (
    SELECT s.post_id, s.shift,
      CASE
        WHEN s.shift = 'NS'
         AND (s.filed_at AT TIME ZONE 'Asia/Manila')::time < TIME '12:00'
        THEN ((s.filed_at AT TIME ZONE 'Asia/Manila')::date - 1)
        ELSE (s.filed_at AT TIME ZONE 'Asia/Manila')::date
      END AS eff_date
    FROM public.inspection_submissions s
    WHERE s.detachment_id = ANY (p_detachment_ids)
      AND s.voided_at IS NULL
      AND s.filed_at >= ((p_from::text || ' 00:00')::timestamp AT TIME ZONE 'Asia/Manila')
      AND s.filed_at <  (((p_to + 1)::text || ' 12:00')::timestamp AT TIME ZONE 'Asia/Manila')
  ),
  days AS (
    SELECT generate_series(p_from, p_to, interval '1 day')::date AS day
  )
  SELECT
    a.detachment_id,
    a.id                        AS assignment_id,
    a.supervisory_post_id,
    sp.post_code                AS area_code,
    sp.post_name                AS area_name,
    a.shift,
    d.day,
    COALESCE(f.filed, 0)::integer AS filed,
    a.required_checks_per_shift   AS required,
    de.guard_id                 AS supervisor_employee_id,
    emp.full_name               AS supervisor_name,
    (de.id IS NOT NULL)         AS dar_filed
  FROM public.inspection_assignments a
  JOIN public.detachment_posts sp ON sp.id = a.supervisory_post_id
  CROSS JOIN days d
  LEFT JOIN LATERAL (
    SELECT count(*) AS filed
    FROM subs s
    JOIN covered c ON c.assignment_id = a.id AND c.post_id = s.post_id
    WHERE s.shift = a.shift AND s.eff_date = d.day
  ) f ON true
  LEFT JOIN public.dar_entries de
    ON de.post_id = a.supervisory_post_id
   AND de.work_date = d.day
   AND de.shift = a.shift
   AND de.draft_or_submitted IN ('submitted', 'amended')
  LEFT JOIN public.employees emp ON emp.id = de.guard_id
  WHERE a.detachment_id = ANY (p_detachment_ids)
    AND a.is_active
  ORDER BY a.detachment_id, a.shift, sp.display_order, d.day;
$$;

REVOKE ALL ON FUNCTION public.get_inspection_compliance_multi(uuid[], date, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_inspection_compliance_multi(uuid[], date, date) TO authenticated, service_role;

-- The single-detachment entry point keeps its exact signature, return shape and
-- grants, and now delegates. Four call sites depend on it:
--   lib/post-inspections/load-compliance.ts  (loadComplianceDashboard)
--   lib/post-inspections/load-compliance.ts  (loadDetachmentCardSummaries)
--   lib/dashboard/anomalies/rules/inspection-zero-checks.ts
--   lib/post-inspections/automation.ts:150   (runShiftDigestForDetachment)
CREATE OR REPLACE FUNCTION public.get_inspection_compliance(
  p_detachment_id uuid,
  p_from date,
  p_to   date
)
RETURNS TABLE (
  assignment_id uuid,
  supervisory_post_id uuid,
  area_code text,
  area_name text,
  shift text,
  day date,
  filed integer,
  required integer,
  supervisor_employee_id uuid,
  supervisor_name text,
  dar_filed boolean
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT assignment_id, supervisory_post_id, area_code, area_name, shift, day,
         filed, required, supervisor_employee_id, supervisor_name, dar_filed
  FROM public.get_inspection_compliance_multi(ARRAY[p_detachment_id], p_from, p_to);
$$;

REVOKE ALL ON FUNCTION public.get_inspection_compliance(uuid, date, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_inspection_compliance(uuid, date, date) TO authenticated, service_role;
