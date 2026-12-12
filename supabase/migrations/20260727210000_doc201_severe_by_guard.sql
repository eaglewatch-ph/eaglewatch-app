SET check_function_bodies = off;

-- Per-guard aggregate of YEAR-PLUS-lapsed 201 documents.
--
-- Sibling of doc201_expired_by_detachment, at the guard grain. Rationale: the
-- year-plus cohort spans 1,093 guards and 200+ detachments — the majority
-- state, not an escalation — so the anomaly this powers thresholds on the
-- COUNT of year-plus docs per guard. At >= 5 the cohort is 73 guards, and the
-- signal is sharp: every document on that guard's 201 file has been dead for
-- over a year.
--
-- Renewal-aware, exactly like the detachment-grain RPC:
--   * records leg  — `pending_renewal_id IS NULL` skips docs already covered
--     by a live renewal submission.
--   * LESC leg     — employees.license_expiry_date has no pending_renewal_id
--     of its own, so the pending check goes through the security_license
--     record that doc201_apply_renewal upserts alongside the dual-write.
-- Both are no-ops today (doc201_renewal_submissions is empty) but stop this
-- RPC from silently double-counting docs a supervisor has already filed for
-- the moment renewals start flowing.
--
-- NOTE: the 365-day cutoff mirrors DOC201_SEVERE_OVERDUE_DAYS in
-- lib/doc201/expiry.ts. SQL cannot import it — keep the two in step.
CREATE OR REPLACE FUNCTION public.doc201_severe_by_guard(
  p_today      date,
  p_min_severe int
)
RETURNS TABLE(
  employee_id        uuid,
  full_name          text,
  guard_code         text,
  detachment_id      uuid,
  detachment_name    text,
  employee_status    text,
  severe_docs        bigint,
  worst_days_overdue int
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH severe AS (
    SELECT r.employee_id, (p_today - r.expiry_date)::int AS days_overdue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND (p_today - r.expiry_date)::int >= 365
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
    UNION ALL
    SELECT e.id, (p_today - e.license_expiry_date)::int
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND (p_today - e.license_expiry_date)::int >= 365
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
  ),
  totals AS (
    SELECT s.employee_id,
           COUNT(*)::bigint         AS severe_docs,
           MAX(s.days_overdue)::int AS worst_days_overdue
    FROM severe s
    GROUP BY s.employee_id
    HAVING COUNT(*) >= p_min_severe
  )
  SELECT t.employee_id,
         e.full_name,
         e.guard_code,
         e.detachment_id,
         COALESCE(d.name, 'Unassigned') AS detachment_name,
         e.status AS employee_status,
         t.severe_docs,
         t.worst_days_overdue
  FROM totals t
  JOIN public.employees e ON e.id = t.employee_id
  LEFT JOIN public.detachments d ON d.id = e.detachment_id
  ORDER BY t.severe_docs DESC, t.worst_days_overdue DESC, e.full_name ASC
$$;

GRANT EXECUTE ON FUNCTION public.doc201_severe_by_guard(date, int) TO authenticated, service_role;

-- Widen the detachment-grain RPC with a year-plus count so the existing
-- doc201-expired-load rule can escalate severity instead of only ever emitting
-- 'warn'. RETURNS TABLE changes, so CREATE OR REPLACE cannot do it.
--
-- Everything else is carried over VERBATIM from the live definition — in
-- particular BOTH renewal-aware filters (`pending_renewal_id IS NULL` on the
-- records leg and the security_license NOT EXISTS guard on the LESC leg).
-- They are load-bearing: dropping them on the way past would silently undo
-- the renewal awareness shipped with the renewal workflow.
DROP FUNCTION IF EXISTS public.doc201_expired_by_detachment(date);

CREATE FUNCTION public.doc201_expired_by_detachment(p_today date)
RETURNS TABLE(
  detachment_id      uuid,
  detachment_name    text,
  expired_docs       bigint,
  guards_affected    bigint,
  worst_days_overdue int,
  severe_docs        bigint,
  per_type           jsonb
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH expired AS (
    SELECT e.detachment_id, r.employee_id, dt.key AS doc_key,
           (p_today - r.expiry_date)::int AS days_overdue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
    UNION ALL
    SELECT e.detachment_id, e.id AS employee_id, 'lesc' AS doc_key,
           (p_today - e.license_expiry_date)::int AS days_overdue
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
  ),
  totals AS (
    SELECT x.detachment_id,
           COUNT(*)::bigint                                      AS expired_docs,
           COUNT(DISTINCT x.employee_id)::bigint                 AS guards_affected,
           MAX(x.days_overdue)::int                              AS worst_days_overdue,
           COUNT(*) FILTER (WHERE x.days_overdue >= 365)::bigint AS severe_docs
    FROM expired x
    GROUP BY x.detachment_id
  ),
  per AS (
    SELECT x.detachment_id, x.doc_key, COUNT(*)::int AS n
    FROM expired x
    GROUP BY x.detachment_id, x.doc_key
  ),
  per_json AS (
    SELECT p.detachment_id, jsonb_object_agg(p.doc_key, p.n) AS per_type
    FROM per p
    GROUP BY p.detachment_id
  )
  SELECT t.detachment_id,
         COALESCE(d.name, 'Unassigned') AS detachment_name,
         t.expired_docs,
         t.guards_affected,
         t.worst_days_overdue,
         t.severe_docs,
         COALESCE(pj.per_type, '{}'::jsonb) AS per_type
  FROM totals t
  LEFT JOIN public.detachments d ON d.id = t.detachment_id
  LEFT JOIN per_json pj ON pj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  ORDER BY t.expired_docs DESC, t.guards_affected DESC, detachment_name ASC
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;
