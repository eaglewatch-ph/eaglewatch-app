-- 20260825090000_doc201_backlog_by_detachment.sql
--
-- Two changes, both serving "what is this SITE's backlog doing":
--
-- 1. doc201_expired_history gains an optional p_detachment_id. Same series,
--    optionally scoped to one detachment. Default NULL = company-wide, so the
--    existing Overview caller (which passes p_start/p_today by name) is
--    unaffected.
--
-- 2. NEW doc201_expired_backlog_by_detachment(p_prev, p_today) — the expired
--    backlog for EVERY detachment at two cutoffs in ONE call, which is what
--    the weekly supervisor backlog digest needs. The digest sends one message
--    per detachment (~242 of them); calling the per-detachment history
--    function in that loop would re-scan employee_document_records and
--    re-compute the latest_renewed DISTINCT ON 242 times a week. Grouping by
--    detachment inside the query costs one scan total.
--
--    Both cutoffs are measured by the SAME method, deliberately: mixing an
--    RPC-computed "then" with a separately-counted "now" would produce a
--    delta neither number actually supports.
--
-- ⚠️ Both function bodies below were authored against the LIVE
-- pg_get_functiondef output of doc201_expired_history (2026-08-25), NOT against
-- the original 20260824150000 file, because adding a parameter forces a
-- DROP/CREATE and a re-typed body silently drops whatever the live function had
-- accumulated. The three filters that MUST survive, and did:
--   • r.pending_renewal_id IS NULL          — a doc awaiting review is not backlog
--   • the security_license NOT EXISTS guard — same, for the synthetic LESC record
--   • m.cutoff < p_today on the reconstruction arm — at today the records table
--     IS ground truth; without this, renewals granted longer-than-default
--     validity overcount the current month (+125 when measured 2026-08-24) and
--     the figure contradicts Expired-by-detachment on the same page.

-- ── 1. history gains an optional detachment scope ────────────────────────────
-- CREATE OR REPLACE cannot change a function's argument list, so this is a
-- DROP + CREATE. Nothing else references the 2-arg form.
DROP FUNCTION IF EXISTS public.doc201_expired_history(date, date);

CREATE FUNCTION public.doc201_expired_history(
  p_start date,
  p_today date,
  p_detachment_id uuid DEFAULT NULL
)
RETURNS TABLE(month text, doc_key text, expired_count bigint)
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
    SELECT r.employee_id, r.document_type_id, dt.key AS doc_key, r.expiry_date,
           (r.expiry_date - make_interval(months => dt.default_validity_months))::date AS inferred_issue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
  ),
  latest_renewed AS (
    SELECT DISTINCT ON (ev.employee_id, ev.document_type_id)
           ev.employee_id, ev.document_type_id, ev.old_expiry
    FROM public.employee_document_events ev
    WHERE ev.kind = 'renewed' AND ev.old_expiry IS NOT NULL
    ORDER BY ev.employee_id, ev.document_type_id, ev.created_at DESC, ev.id DESC
  ),
  doc_counts AS (
    SELECT m.m_start, r.doc_key, COUNT(*)::bigint AS n
    FROM months m
    CROSS JOIN recs r
    LEFT JOIN latest_renewed lr
      ON lr.employee_id = r.employee_id AND lr.document_type_id = r.document_type_id
    WHERE r.expiry_date < m.cutoff
       OR (m.cutoff < p_today AND r.inferred_issue >= m.cutoff AND lr.old_expiry < m.cutoff)
    GROUP BY m.m_start, r.doc_key
  ),
  lesc_counts AS (
    SELECT m.m_start, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM months m
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < m.cutoff
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY m.m_start
  )
  SELECT to_char(u.m_start, 'YYYY-MM') AS month, u.doc_key, u.n AS expired_count
  FROM (SELECT * FROM doc_counts UNION ALL SELECT * FROM lesc_counts) u
  ORDER BY 1, 2
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_history(date, date, uuid) TO authenticated, service_role;

-- ── 2. per-detachment backlog at two cutoffs, one call ───────────────────────
-- Output columns are named det_id / prev_count / current_count: a RETURNS TABLE
-- output parameter named `detachment_id` would be in scope inside the body and
-- make every inner `e.detachment_id` reference ambiguous.
CREATE OR REPLACE FUNCTION public.doc201_expired_backlog_by_detachment(
  p_prev date,
  p_today date
)
RETURNS TABLE(det_id uuid, prev_count bigint, current_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH cutoffs AS (
    SELECT p_prev AS cutoff, 'prev'::text AS which
    UNION ALL
    SELECT p_today AS cutoff, 'current'::text AS which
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
  ),
  latest_renewed AS (
    SELECT DISTINCT ON (ev.employee_id, ev.document_type_id)
           ev.employee_id, ev.document_type_id, ev.old_expiry
    FROM public.employee_document_events ev
    WHERE ev.kind = 'renewed' AND ev.old_expiry IS NOT NULL
    ORDER BY ev.employee_id, ev.document_type_id, ev.created_at DESC, ev.id DESC
  ),
  doc_counts AS (
    SELECT c.which, r.det, COUNT(*)::bigint AS n
    FROM cutoffs c
    CROSS JOIN recs r
    LEFT JOIN latest_renewed lr
      ON lr.employee_id = r.employee_id AND lr.document_type_id = r.document_type_id
    WHERE r.expiry_date < c.cutoff
       OR (c.cutoff < p_today AND r.inferred_issue >= c.cutoff AND lr.old_expiry < c.cutoff)
    GROUP BY c.which, r.det
  ),
  lesc_counts AS (
    SELECT c.which, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM cutoffs c
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < c.cutoff
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY c.which, e.detachment_id
  ),
  all_counts AS (
    SELECT * FROM doc_counts
    UNION ALL
    SELECT * FROM lesc_counts
  )
  SELECT a.det AS det_id,
         COALESCE(SUM(a.n) FILTER (WHERE a.which = 'prev'), 0)::bigint    AS prev_count,
         COALESCE(SUM(a.n) FILTER (WHERE a.which = 'current'), 0)::bigint AS current_count
  FROM all_counts a
  WHERE a.det IS NOT NULL
  GROUP BY a.det
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) TO authenticated, service_role;
