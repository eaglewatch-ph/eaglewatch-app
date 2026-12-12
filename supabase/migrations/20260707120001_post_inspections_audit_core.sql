-- Post Inspections PR4: audit core.
-- 1) is_inspection_supervisor(det): shared RLS predicate — direct
--    detachment_supervisors membership OR an active dar_supervisor_coverage
--    window (covering-supervisor decision, DAR precedent). SECURITY DEFINER
--    so policies don't depend on the caller's read access to the membership
--    tables (streak-definer-RPC precedent).
-- 2) Swap the predicate into all post-inspections read policies + the
--    submissions INSERT policy (PR1/PR2/PR3 inline EXISTS → one function).
--    inspection_answers SELECT needs no change: it scopes through the
--    RLS-filtered parent submission.
-- 3) get_inspection_compliance(det, from, to): the PR4 matrix RPC.
--    SECURITY INVOKER (dar_dashboard_metrics precedent) — callers see only
--    what their own RLS allows.

-- ── 1) Shared supervisor-or-covering predicate ─────────────────────
CREATE OR REPLACE FUNCTION public.is_inspection_supervisor(p_detachment_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.detachment_supervisors ds
    JOIN public.employees e ON ds.employee_id = e.id
    WHERE ds.detachment_id = p_detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
  )
  OR EXISTS (
    -- Active coverage window. The second date check keeps the morning tail
    -- of an NS shift working: at 02:00 PHT the operational day is yesterday,
    -- so a window that ended yesterday must still pass until noon.
    SELECT 1
    FROM public.dar_supervisor_coverage c
    JOIN public.employees e ON c.covering_employee_id = e.id
    WHERE c.detachment_id = p_detachment_id
      AND c.revoked_at IS NULL
      AND (
        (now() AT TIME ZONE 'Asia/Manila')::date
          BETWEEN c.covering_from AND c.covering_until
        OR ((now() - interval '12 hours') AT TIME ZONE 'Asia/Manila')::date
          BETWEEN c.covering_from AND c.covering_until
      )
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
  );
$$;

REVOKE ALL ON FUNCTION public.is_inspection_supervisor(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_inspection_supervisor(uuid) TO authenticated, service_role;

-- ── 2) Swap the predicate into the existing policies ────────────────
-- PR1 tables (foundations): detachment_id directly on the row.
DROP POLICY inspection_configs_select ON public.inspection_configs;
CREATE POLICY inspection_configs_select ON public.inspection_configs
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_configs.detachment_id)
    )
  );

DROP POLICY inspection_quadrants_select ON public.inspection_quadrants;
CREATE POLICY inspection_quadrants_select ON public.inspection_quadrants
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_quadrants.detachment_id)
    )
  );

DROP POLICY inspection_quadrant_posts_select ON public.inspection_quadrant_posts;
CREATE POLICY inspection_quadrant_posts_select ON public.inspection_quadrant_posts
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.inspection_quadrants q
        WHERE q.id = inspection_quadrant_posts.quadrant_id
          AND public.is_inspection_supervisor(q.detachment_id)
      )
    )
  );

DROP POLICY inspection_assignments_select ON public.inspection_assignments;
CREATE POLICY inspection_assignments_select ON public.inspection_assignments
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_assignments.detachment_id)
    )
  );

DROP POLICY inspection_round_windows_select ON public.inspection_round_windows;
CREATE POLICY inspection_round_windows_select ON public.inspection_round_windows
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_round_windows.detachment_id)
    )
  );

-- PR2 tables (form builder): templates carry detachment_id; versions and
-- questions scope through their parents.
DROP POLICY inspection_templates_select ON public.inspection_templates;
CREATE POLICY inspection_templates_select ON public.inspection_templates
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_templates.detachment_id)
    )
  );

DROP POLICY inspection_template_versions_select ON public.inspection_template_versions;
CREATE POLICY inspection_template_versions_select ON public.inspection_template_versions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.inspection_templates t
        WHERE t.id = inspection_template_versions.template_id
          AND public.is_inspection_supervisor(t.detachment_id)
      )
    )
  );

DROP POLICY inspection_questions_select ON public.inspection_questions;
CREATE POLICY inspection_questions_select ON public.inspection_questions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1
        FROM public.inspection_template_versions v
        JOIN public.inspection_templates t ON t.id = v.template_id
        WHERE v.id = inspection_questions.version_id
          AND public.is_inspection_supervisor(t.detachment_id)
      )
    )
  );

-- PR3 tables (filing): SELECT + INSERT on submissions. Answers SELECT
-- inherits via the parent; answers INSERT is own-submission and unchanged.
DROP POLICY inspection_submissions_select ON public.inspection_submissions;
CREATE POLICY inspection_submissions_select ON public.inspection_submissions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_submissions.detachment_id)
    )
  );

DROP POLICY inspection_submissions_insert ON public.inspection_submissions;
CREATE POLICY inspection_submissions_insert ON public.inspection_submissions
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_submissions.detachment_id)
    )
  );

-- ── 3) Compliance matrix RPC ────────────────────────────────────────
-- One row per (active assignment × day in range). `filed` counts
-- submissions on the assignment's covered posts (same semantics as
-- lib/post-inspections/settings.ts:coveredPostIds — quadrant members only,
-- shift-filter matched, supervisory post excluded), attributed to a day by
-- the EFFECTIVE date recomputed from the trigger-pinned filed_at (NS filings
-- before noon PHT belong to the previous day — mirrors
-- lib/post-inspections/rounds.ts:inspectionDateForShift). Stored
-- round_no/inspection_date are deliberately not trusted here: a direct
-- PostgREST insert could forge them, but filed_at cannot be forged (BEFORE
-- INSERT trigger pins it to now()).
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
      AND p.is_active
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
      -- filed_at bounds that can contain any eff_date in [p_from, p_to]:
      -- DS files within its own PHT day; NS can file until noon the next day.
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
  LEFT JOIN public.employees emp ON emp.id = de.guard_id
  WHERE a.detachment_id = p_detachment_id
    AND a.is_active
  ORDER BY a.shift, sp.display_order, d.day;
$$;

REVOKE ALL ON FUNCTION public.get_inspection_compliance(uuid, date, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_inspection_compliance(uuid, date, date) TO authenticated, service_role;
