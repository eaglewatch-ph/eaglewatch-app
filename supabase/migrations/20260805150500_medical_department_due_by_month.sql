-- 20260805150000_medical_department_due_by_month.sql
--
-- PR2 of the doc201 medical-docs program (spec:
-- docs/superpowers/specs/2026-08-05-doc201-medical-tools-design.md).
--
-- 1) New `medical` admin department: widen the three CHECK constraints that
--    enumerate the classification set (verified live 2026-08-05 as the ONLY
--    DB-side enumerations). TS side: lib/admin-rbac/sections.ts.
-- 2) doc201_due_by_month(p_from, p_months): per-month × per-doc-type due
--    counts for the Overview "Renewals due by month" panel. Mirrors the LIVE
--    doc201_expired_by_detachment (authored from pg_get_functiondef, NOT the
--    stale 20260724120000 file): renewal-aware on both arms —
--    pending_renewal_id IS NULL on records, and the security_license
--    NOT EXISTS guard on the LESC arm (a licence with a pending renewal
--    submission is already being handled; don't count it as due).

ALTER TABLE public.admin_section_restrictions
  DROP CONSTRAINT admin_section_restrictions_classification_check;
ALTER TABLE public.admin_section_restrictions
  ADD CONSTRAINT admin_section_restrictions_classification_check
  CHECK (classification = ANY (ARRAY[
    'deployment'::text, 'discipline'::text, 'manhour'::text, 'accounting'::text,
    'materials'::text, 'operations'::text, 'hr'::text, 'medical'::text
  ]));

ALTER TABLE public.profiles
  DROP CONSTRAINT profiles_admin_classifications_valid;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_admin_classifications_valid
  CHECK (admin_classifications <@ ARRAY[
    'deployment'::text, 'discipline'::text, 'manhour'::text, 'accounting'::text,
    'materials'::text, 'operations'::text, 'hr'::text, 'medical'::text
  ]);

ALTER TABLE public.profiles
  DROP CONSTRAINT profiles_manager_classifications_valid;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_manager_classifications_valid
  CHECK (manager_classifications <@ ARRAY[
    'deployment'::text, 'discipline'::text, 'manhour'::text, 'accounting'::text,
    'materials'::text, 'operations'::text, 'hr'::text, 'medical'::text
  ]);

-- Per-month due counts. month = 'overdue' for the whole backlog
-- (expiry < p_from, unbounded below), else 'YYYY-MM' for expiries in
-- [p_from, month_start(p_from) + p_months months). The already-lapsed part
-- of the current month belongs to 'overdue', not the current month bucket.
CREATE OR REPLACE FUNCTION public.doc201_due_by_month(p_from date, p_months int)
RETURNS TABLE(month text, doc_key text, due_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH bounds AS (
    SELECT (date_trunc('month', p_from) + make_interval(months => p_months))::date AS horizon
  ),
  due AS (
    SELECT r.expiry_date, dt.key AS doc_key
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND r.expiry_date < (SELECT horizon FROM bounds)
    UNION ALL
    SELECT e.license_expiry_date AS expiry_date, 'lesc' AS doc_key
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND e.license_expiry_date < (SELECT horizon FROM bounds)
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
  )
  SELECT CASE WHEN d.expiry_date < p_from THEN 'overdue'
              ELSE to_char(d.expiry_date, 'YYYY-MM') END AS month,
         d.doc_key,
         COUNT(*)::bigint AS due_count
  FROM due d
  GROUP BY 1, 2
  ORDER BY 1, 2
$$;

GRANT EXECUTE ON FUNCTION public.doc201_due_by_month(date, int) TO authenticated, service_role;
