-- 20260825140000_doc201_expired_history_by_detachment.sql
--
-- Monthly expired-backlog series for EVERY detachment in one call — the input
-- the `doc201-backlog-rising` anomaly rule folds over.
--
-- Why a new function rather than looping the existing one:
--   • doc201_expired_history(p_start, p_today, p_detachment_id) scopes to ONE
--     detachment. Calling it per detachment would re-scan
--     employee_document_records and re-compute the latest_renewed DISTINCT ON
--     ~244 times per anomaly sweep (the sweep runs on every dashboard render).
--   • doc201_expired_backlog_by_detachment(p_prev, p_today) does group by
--     detachment, but only at TWO cutoffs. A rising-N-months rule needs N+1.
--
-- ⚠️ NEW function only — nothing is dropped or replaced here, so none of the
-- live behaviour of the two functions above is at risk. The body is a
-- deliberate copy of doc201_expired_history's arithmetic with the doc_key
-- grouping swapped for a detachment grouping, and it must keep the same three
-- load-bearing filters that migration 20260825090000 documents:
--   • r.pending_renewal_id IS NULL          — a doc awaiting review is not backlog
--   • the security_license NOT EXISTS guard — same, for the synthetic LESC record
--   • m.cutoff < p_today on the reconstruction arm — at today the records table
--     IS ground truth; without it, renewals granted longer-than-default validity
--     overcount the current month.
--
-- Returns TOTALS per (detachment, month) — no doc_key breakdown. The rule folds
-- a Total series; a per-type series would be ~244 x 8 x N rows for a number
-- nothing reads.
--
-- Output column is det_id, not detachment_id: a RETURNS TABLE output parameter
-- named `detachment_id` would be in scope inside the body and make every inner
-- `e.detachment_id` reference ambiguous (same reason as 20260825090000).
--
-- Detachment-less guards are dropped (`WHERE det IS NOT NULL`): the rule flags
-- a SITE whose backlog is climbing, and "Unassigned" is not a site anyone can
-- be asked to fix. They stay visible on the Missing tab and in the bulk pack's
-- trailing Unassigned group.

CREATE OR REPLACE FUNCTION public.doc201_expired_history_by_detachment(
  p_start date,
  p_today date
)
RETURNS TABLE(det_id uuid, month text, expired_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH months AS (
    SELECT gs::date AS m_start,
           LEAST((gs + interval '1 month')::date, p_today) AS cutoff
    FROM generate_series(
           date_trunc('month', p_start),
           date_trunc('month', p_today),
           interval '1 month') gs
  ),
  recs AS (
    SELECT r.employee_id, r.document_type_id, e.detachment_id AS det, r.expiry_date,
           (r.expiry_date - make_interval(months => dt.default_validity_months))::date AS inferred_issue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND e.detachment_id IS NOT NULL
  ),
  latest_renewed AS (
    SELECT DISTINCT ON (ev.employee_id, ev.document_type_id)
           ev.employee_id, ev.document_type_id, ev.old_expiry
    FROM public.employee_document_events ev
    WHERE ev.kind = 'renewed' AND ev.old_expiry IS NOT NULL
    ORDER BY ev.employee_id, ev.document_type_id, ev.created_at DESC, ev.id DESC
  ),
  doc_counts AS (
    SELECT m.m_start, r.det, COUNT(*)::bigint AS n
    FROM months m
    CROSS JOIN recs r
    LEFT JOIN latest_renewed lr
      ON lr.employee_id = r.employee_id AND lr.document_type_id = r.document_type_id
    WHERE r.expiry_date < m.cutoff
       OR (m.cutoff < p_today AND r.inferred_issue >= m.cutoff AND lr.old_expiry < m.cutoff)
    GROUP BY m.m_start, r.det
  ),
  lesc_counts AS (
    SELECT m.m_start, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM months m
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < m.cutoff
      AND e.detachment_id IS NOT NULL
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY m.m_start, e.detachment_id
  )
  SELECT u.det AS det_id,
         to_char(u.m_start, 'YYYY-MM') AS month,
         SUM(u.n)::bigint AS expired_count
  FROM (SELECT * FROM doc_counts UNION ALL SELECT * FROM lesc_counts) u
  GROUP BY u.det, u.m_start
  ORDER BY 1, 2
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_history_by_detachment(date, date) TO authenticated, service_role;
