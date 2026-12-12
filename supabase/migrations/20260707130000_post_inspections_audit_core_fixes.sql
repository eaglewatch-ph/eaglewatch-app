-- Post Inspections PR4 — review fixes to get_inspection_compliance.
--
-- 1) DAR attribution now requires a REAL filing: the dar_entries join filters
--    draft_or_submitted IN ('submitted','amended'). Template-apply, roster
--    prefill, and the carry-over cron all create rows with
--    draft_or_submitted='draft' — without this filter a never-confirmed draft
--    set dar_filed=true and blamed the drafted guard for the day's
--    (non-)compliance. Draft-only days now land in the "No DAR filed" /
--    Unattributed bucket, matching lib/dar's own deriveStatus semantics
--    (draft = not filed).
-- 2) The covered CTE no longer filters detachment_posts.is_active.
--    Deactivating a post must not retroactively remove its historical
--    submissions from closed-period filed counts ("history stays auditable").
--    inspection_assignments.is_active is KEPT deliberately: active
--    assignments define the matrix rows (current config), per the spec's
--    compute-on-read v1 — deactivating an assignment intentionally retires
--    its row.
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
  WITH covered AS (
    SELECT a.id AS assignment_id, p.id AS post_id
    FROM public.inspection_assignments a
    JOIN public.inspection_quadrant_posts qp
      ON (a.covers_all OR qp.quadrant_id = ANY (a.quadrant_ids))
    JOIN public.detachment_posts p
      ON p.id = qp.post_id AND p.detachment_id = a.detachment_id
    WHERE a.detachment_id = p_detachment_id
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
    WHERE s.detachment_id = p_detachment_id
      AND s.filed_at >= ((p_from::text || ' 00:00')::timestamp AT TIME ZONE 'Asia/Manila')
      AND s.filed_at <  (((p_to + 1)::text || ' 12:00')::timestamp AT TIME ZONE 'Asia/Manila')
  ),
  days AS (
    SELECT generate_series(p_from, p_to, interval '1 day')::date AS day
  )
  SELECT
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
  WHERE a.detachment_id = p_detachment_id
    AND a.is_active
  ORDER BY a.shift, sp.display_order, d.day;
$$;
