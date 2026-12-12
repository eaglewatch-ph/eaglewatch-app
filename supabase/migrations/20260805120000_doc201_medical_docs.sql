-- 201 Expiring Files: APE + Chest PA as first-class record-based doc types.
--
-- Owner decision 2026-08-05 (option A, full parity): both types is_required,
-- counted on every chase surface AND included in the reminder-email sweep like
-- the other six. The already-expired records this unlocks import email-silent
-- because diffDoc201 pre-stamps reminded_thresholds (#672).
--
-- Idempotent and replay-safe: no RAISE, no prod-keyed assertions, so a
-- from-zero `supabase db reset` in migration-replay.yml runs it clean.

-- 1. Chest X-Ray (PA) — new type. 6-month validity (owner decision 2026-08-05;
--    this corrects an earlier "6 years" note — Chest PA is the same churn class
--    as Police / Barangay / Drug Test). sort_order 65 slots it between APE (60)
--    and Firearms (70).
INSERT INTO public.document_types
  (key, label, default_validity_months, requires_expiry, is_required, applies_to, reminder_days, sort_order, is_active)
VALUES
  ('chest_xray', 'Chest X-Ray (PA)', 6, true, true, 'all', '{60,30,7}', 65, true)
ON CONFLICT (key) DO UPDATE SET
  label                   = EXCLUDED.label,
  default_validity_months = EXCLUDED.default_validity_months,
  requires_expiry         = EXCLUDED.requires_expiry,
  is_required             = EXCLUDED.is_required,
  applies_to              = EXCLUDED.applies_to,
  reminder_days           = EXCLUDED.reminder_days,
  sort_order              = EXCLUDED.sort_order,
  is_active               = EXCLUDED.is_active,
  updated_at              = now();

-- 2. Medical Certificate IS the APE. Renamed to the source system's / medical
--    officer's terminology, and re-required.
--
--    State is set EXPLICITLY, never assumed: prod has is_required=false (the
--    2026-08-03 gate-off was applied through the Document Types UI and was
--    never written to a migration), while a replay from zero reconstructs it as
--    true from the seed. The two environments genuinely diverge here, so this
--    UPDATE names every column it cares about rather than toggling.
UPDATE public.document_types
SET label       = 'Annual Physical Exam (APE)',
    is_required = true,
    is_active   = true,
    updated_at  = now()
WHERE key = 'medical_cert';

-- 3. Both doc201 RPCs widened to seven record-backed types.
--
--    These two IN (…) lists are the ONLY hardcoded doc-key enumerations in the
--    entire database — everything else is generic over document_type_id.
--
--    CREATE OR REPLACE (never DROP): the signatures are unchanged, and a
--    DROP/CREATE rebuild from an older migration file would silently revert the
--    renewal-aware filters these bodies carry (`pending_renewal_id IS NULL` and
--    the security_license NOT EXISTS guard). Bodies below are the live
--    pg_get_functiondef text with only the key lists changed. (#741 lesson.)

CREATE OR REPLACE FUNCTION public.doc201_severe_by_guard(p_today date, p_min_severe integer)
 RETURNS TABLE(employee_id uuid, full_name text, guard_code text, detachment_id uuid, detachment_name text, employee_status text, severe_docs bigint, worst_days_overdue integer)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH severe AS (
    SELECT r.employee_id, (p_today - r.expiry_date)::int AS days_overdue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND (p_today - r.expiry_date)::int >= 365
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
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
$function$;

CREATE OR REPLACE FUNCTION public.doc201_expired_by_detachment(p_today date)
 RETURNS TABLE(detachment_id uuid, detachment_name text, expired_docs bigint, guards_affected bigint, worst_days_overdue integer, severe_docs bigint, per_type jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH expired AS (
    SELECT e.detachment_id, r.employee_id, dt.key AS doc_key,
           (p_today - r.expiry_date)::int AS days_overdue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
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
$function$;

-- Re-grant exactly as live (CREATE OR REPLACE preserves grants; restated so a
-- from-zero replay ends in the same state).
GRANT EXECUTE ON FUNCTION public.doc201_severe_by_guard(date, int) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;
