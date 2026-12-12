-- doc201_expired_by_detachment: two more columns so the Overview "Expired - by detachment" table can give EXACT Guards and
-- Worst-overdue figures for ANY Documents-filter selection (until now the page showed a dash for a mix the per-document counts
-- cannot combine, because a guard can have several documents expired and `per_type` counts documents, not guards).
--
-- New OUT columns (appended; every existing column keeps its name, type, position and value):
--   per_type_worst  jsonb  { <doc key>: the longest days overdue of that document in this detachment }   (int values)
--   guard_sets      jsonb  { <set key>: number of guards whose expired documents are EXACTLY that set }
--                          <set key> = the guard's expired doc keys, DISTINCT, sorted ascending (byte order, COLLATE "C"),
--                          joined with ',' and no spaces, e.g. 'drug_test,lesc' or 'nbi_clearance'. Keys are the same vocabulary
--                          `per_type` uses (the seven document_types keys + 'lesc'); none contains a comma, so the join is
--                          unambiguous. Every guard counted in `guards_affected` appears in exactly one set, so the set counts
--                          sum to `guards_affected`.
-- For a selection S of doc keys the app derives, exactly:
--   guards = sum of guard_sets[set] over the sets sharing at least one key with S
--   worst  = max of per_type_worst[k] over k in S
--
-- Adding OUT columns needs DROP + CREATE (CREATE OR REPLACE cannot change the row type). Checked before dropping: no view,
-- function, trigger or policy depends on it (pg_depend), and every caller names its columns (app: overview/queries.ts,
-- targets/actions.ts, lib/dashboard/doc201-expired-load.ts; SQL: pgTAP doc201_expired_history_snapshots only reads
-- per_type / expired_docs), so appended columns break none.
--
-- The body is the LIVE definition (20260805120000_doc201_medical_docs.sql) verbatim - BOTH renewal-aware filters
-- (`pending_renewal_id IS NULL` on the records leg, the security_license NOT EXISTS guard on the LESC leg), the seven record
-- types + LESC, and the active-guard status filter - plus the two new aggregates over the same `expired` rows. Settings carried
-- over: LANGUAGE sql, STABLE, SECURITY INVOKER, SET search_path = public (no other function SET / plan-cache pin on the live
-- function). Privileges: the live ACL is postgres + authenticated + service_role (anon and PUBLIC closed by
-- 20260916123000_revoke_application_anon_execute.sql); a dropped function loses its ACL, so it is restated here.

DROP FUNCTION IF EXISTS public.doc201_expired_by_detachment(date);

CREATE FUNCTION public.doc201_expired_by_detachment(p_today date)
RETURNS TABLE(
  detachment_id      uuid,
  detachment_name    text,
  expired_docs       bigint,
  guards_affected    bigint,
  worst_days_overdue int,
  severe_docs        bigint,
  per_type           jsonb,
  per_type_worst     jsonb,
  guard_sets         jsonb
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
    SELECT x.detachment_id, x.doc_key, COUNT(*)::int AS n, MAX(x.days_overdue)::int AS worst
    FROM expired x
    GROUP BY x.detachment_id, x.doc_key
  ),
  per_json AS (
    SELECT p.detachment_id,
           jsonb_object_agg(p.doc_key, p.n)     AS per_type,
           jsonb_object_agg(p.doc_key, p.worst) AS per_type_worst
    FROM per p
    GROUP BY p.detachment_id
  ),
  -- One row per guard: the exact set of documents they have expired (DISTINCT keys, sorted, comma-joined).
  guard_set AS (
    SELECT g.detachment_id, g.employee_id,
           string_agg(g.doc_key, ',' ORDER BY g.doc_key COLLATE "C") AS set_key
    FROM (SELECT DISTINCT x.detachment_id, x.employee_id, x.doc_key FROM expired x) g
    GROUP BY g.detachment_id, g.employee_id
  ),
  sets AS (
    SELECT s.detachment_id, s.set_key, COUNT(*)::int AS n
    FROM guard_set s
    GROUP BY s.detachment_id, s.set_key
  ),
  sets_json AS (
    SELECT s.detachment_id, jsonb_object_agg(s.set_key, s.n) AS guard_sets
    FROM sets s
    GROUP BY s.detachment_id
  )
  SELECT t.detachment_id,
         COALESCE(d.name, 'Unassigned') AS detachment_name,
         t.expired_docs,
         t.guards_affected,
         t.worst_days_overdue,
         t.severe_docs,
         COALESCE(pj.per_type, '{}'::jsonb)       AS per_type,
         COALESCE(pj.per_type_worst, '{}'::jsonb) AS per_type_worst,
         COALESCE(sj.guard_sets, '{}'::jsonb)     AS guard_sets
  FROM totals t
  LEFT JOIN public.detachments d ON d.id = t.detachment_id
  LEFT JOIN per_json pj ON pj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  LEFT JOIN sets_json sj ON sj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  ORDER BY t.expired_docs DESC, t.guards_affected DESC, detachment_name ASC
$$;

REVOKE ALL ON FUNCTION public.doc201_expired_by_detachment(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;
