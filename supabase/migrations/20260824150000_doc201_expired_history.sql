-- 20260824150000_doc201_expired_history.sql
--
-- doc201_expired_history(p_start, p_today): running expired-document backlog
-- as of each month-end from p_start's month through p_today's month (the
-- current month reads "as of p_today"), per document type. Feeds the Overview
-- "Expired documents — monthly history" section.
--
-- Why not a naive `expiry_date < cutoff` per month: employee_document_records
-- is CURRENT-STATE only (UNIQUE employee_id+document_type_id; imports UPSERT),
-- so any doc that was expired at month M but renewed since has left the table
-- — naive counting undercounts past months by ~13% (~500 docs/month when
-- measured 2026-08-24). Reconstruction instead:
--
--   expired at cutoff C =
--       (current expiry < C)                                    -- still expired
--     + (inferred_issue >= C AND latest renewed old_expiry < C) -- proven
--       expired-then-renewed: the current doc didn't exist yet at C (its
--       inferred issue date is at/after C) and the renewal event proves the
--       PRIOR doc had already lapsed by C.
--
--   inferred_issue = expiry_date - document_types.default_validity_months
--   (issue_date is 0% populated — 201 imports carry expiry only; validity:
--   NBI/Neuro/APE 12mo, Police/Barangay/Drug/Chest-PA 6mo). The two arms are
--   mutually exclusive: expiry < C implies inferred_issue < C.
--
-- Accuracy: the renewal ledger (employee_document_events, kind='renewed')
-- only starts 2026-07-20, so renewals made before it are invisible — months
-- BEFORE Jul 2026 are floors/estimates. Jul 2026 onward is exact. The
-- employee-status filter necessarily uses TODAY's status (no status history).
--
-- Filters mirror the LIVE doc201_expired_by_detachment (authored from
-- pg_get_functiondef 2026-08-24, NOT a migration file): active statuses only,
-- pending_renewal_id IS NULL, and the security_license NOT EXISTS pending
-- guard on the LESC arm. LESC (employees.license_expiry_date) is a bare
-- column with no event history → naive arm by design.

CREATE OR REPLACE FUNCTION public.doc201_expired_history(p_start date, p_today date)
RETURNS TABLE(month text, doc_key text, expired_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH months AS (
    -- One row per calendar month; cutoff = first day of the NEXT month
    -- ("expired by month-end" == expiry strictly before it), capped at
    -- p_today so the current month reads "as of today".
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
  ),
  latest_renewed AS (
    -- Latest renewal per (guard, doc type): its old_expiry is the expiry the
    -- PRIOR doc lapsed at. created_at is the data-entry instant — fine as a
    -- recency tiebreak, never used as the renewal date itself.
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
       -- The reconstruction arm applies to PAST cutoffs only: at
       -- cutoff = p_today the records table IS ground truth (every row in
       -- recs exists now), so "expired today" is exactly expiry < today.
       -- Without this guard, renewals granted longer-than-default validity
       -- (inferred_issue lands in the future) overcount the current month
       -- and contradict doc201_expired_by_detachment on the same page
       -- (measured +125 on 2026-08-24).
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

GRANT EXECUTE ON FUNCTION public.doc201_expired_history(date, date) TO authenticated, service_role;
