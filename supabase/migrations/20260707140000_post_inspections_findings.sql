-- Post Inspections PR5: findings engine + submission void.
-- 1) inspection_findings — a worklist (open/reviewed/resolved) of derived
--    findings. Rows are SYSTEM-generated (service-role writes bypass RLS);
--    a dedupe_key UNIQUE makes creation idempotent (created once, status
--    admin-managed thereafter). Retro-processable over existing submissions.
-- 2) inspection_submissions void columns — a submission filed in error is
--    voided (excluded from compliance, findings auto-resolved), reversibly.
-- 3) get_inspection_compliance: exclude voided submissions from filed counts.

-- ── 1) inspection_findings ──────────────────────────────────────────
CREATE TABLE public.inspection_findings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id   uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  -- Nullable per spec; PR5 always populates it (backfill anchors to the
  -- burst's last submission) so every finding has an effective-day anchor.
  submission_id   uuid REFERENCES public.inspection_submissions(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('equipment','visitation','turnover','pattern','distance','custom')),
  severity        text NOT NULL CHECK (severity IN ('warning','serious')),
  title           text NOT NULL,
  details         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewed','resolved')),
  -- Idempotency: one finding per logical event. See plan for key shapes.
  dedupe_key      text NOT NULL,
  reviewed_by     uuid REFERENCES auth.users(id),
  reviewed_at     timestamptz,
  resolved_by     uuid REFERENCES auth.users(id),
  resolved_at     timestamptz,
  resolution_note text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX inspection_findings_dedupe_idx ON public.inspection_findings (dedupe_key);
CREATE INDEX inspection_findings_det_status_idx ON public.inspection_findings (detachment_id, status);
CREATE INDEX inspection_findings_submission_idx ON public.inspection_findings (submission_id);

ALTER TABLE public.inspection_findings ENABLE ROW LEVEL SECURITY;

-- SELECT: admins, or a supervisor of the detachment (shared PR4 predicate).
CREATE POLICY inspection_findings_select ON public.inspection_findings
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR public.is_inspection_supervisor(inspection_findings.detachment_id)
    )
  );

-- UPDATE: admin-only (status transitions from the worklist). INSERT/DELETE
-- have no authenticated policy on purpose — findings are written by the
-- service-role client (RLS bypass), never by a portal user.
CREATE POLICY inspection_findings_admin_update ON public.inspection_findings
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- ── Grants (hard rule: every new-table migration ships GRANTs) ──────
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_findings TO authenticated;
GRANT ALL ON public.inspection_findings TO service_role;

-- updated_at touch trigger (one-function-per-table convention, PR3 precedent).
CREATE OR REPLACE FUNCTION public.inspection_findings_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_findings_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_findings_touch_trg BEFORE UPDATE ON public.inspection_findings
  FOR EACH ROW EXECUTE FUNCTION public.inspection_findings_touch_updated_at();

-- ── 2) submission void columns ──────────────────────────────────────
ALTER TABLE public.inspection_submissions
  ADD COLUMN voided_at   timestamptz,
  ADD COLUMN voided_by   uuid REFERENCES auth.users(id),
  ADD COLUMN void_reason text;

CREATE INDEX inspection_submissions_voided_idx
  ON public.inspection_submissions (detachment_id) WHERE voided_at IS NOT NULL;

-- ── 3) get_inspection_compliance: exclude voided submissions ────────
-- Body is a verbatim copy of 20260707130000 (the current live version) with
-- one added predicate in the subs CTE: AND s.voided_at IS NULL.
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
      AND s.voided_at IS NULL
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

REVOKE ALL ON FUNCTION public.get_inspection_compliance(uuid, date, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_inspection_compliance(uuid, date, date) TO authenticated, service_role;
