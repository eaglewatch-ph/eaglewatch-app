SET check_function_bodies = off;

-- Ranked expired-201-documents-by-detachment aggregate. Powers:
--   * the admin Expiring Files Overview league table,
--   * the doc201-expired-load dashboard anomaly rule,
--   * the per-detachment drill page counts header.
-- Unions the five imported 201-list document types with
-- employees.license_expiry_date (LESC) as a sixth pseudo-type key 'lesc'.
-- Terminal-status guards are excluded in SQL (read-time canonical filter).
CREATE OR REPLACE FUNCTION public.doc201_expired_by_detachment(p_today date)
RETURNS TABLE(
  detachment_id      uuid,
  detachment_name    text,
  expired_docs       bigint,
  guards_affected    bigint,
  worst_days_overdue int,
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
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
    UNION ALL
    SELECT e.detachment_id, e.id AS employee_id, 'lesc' AS doc_key,
           (p_today - e.license_expiry_date)::int AS days_overdue
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  totals AS (
    SELECT x.detachment_id,
           COUNT(*)::bigint            AS expired_docs,
           COUNT(DISTINCT x.employee_id)::bigint AS guards_affected,
           MAX(x.days_overdue)::int    AS worst_days_overdue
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
         COALESCE(pj.per_type, '{}'::jsonb) AS per_type
  FROM totals t
  LEFT JOIN public.detachments d ON d.id = t.detachment_id
  LEFT JOIN per_json pj ON pj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  ORDER BY t.expired_docs DESC, t.guards_affected DESC, detachment_name ASC
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;

-- Registry row for the daily import-staleness cron nudge (Task 13's kind).
-- notifyAdmins() no-ops unless this row exists and is enabled.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','doc201_import.stale','201 list import overdue',
   'Daily check: nudges when the newest committed 201-list import is older than 21 days, so document-expiry data does not silently go stale.',
   'Deployment','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-24')
on conflict (source, key) do nothing;

-- Cursor for the cron's re-nudge window (empty = never nudged).
insert into public.app_settings (key, value) values
  ('doc201.import_reminder.last_nudge_date','')
on conflict (key) do nothing;
