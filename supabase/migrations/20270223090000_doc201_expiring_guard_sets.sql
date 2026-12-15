-- doc201_expired_by_detachment: one more column, `expiring_guard_sets`, so the Overview "Expired - by detachment" table can show
-- "Gds Expiring <=30d" as a GUARD count (the table used to show document counts where readers expect guards).
--
-- New OUT column (appended; every existing column keeps its name, type, position and value, and the set of returned rows is still
-- driven by the EXPIRED documents only):
--   expiring_guard_sets  jsonb  { <set key>: number of guards whose DUE-WITHIN-30-DAYS documents are EXACTLY that set }
--                               <set key> has the same vocabulary and format as `guard_sets` (distinct doc keys - the seven
--                               document_types keys + 'lesc' - sorted ascending COLLATE "C", comma-joined, no spaces). A guard with
--                               nothing due in the window is in no set, so the counts sum to "guards with something expiring".
--   For a selection S of doc keys the app derives, exactly: expiring guards = sum of expiring_guard_sets[set] over the sets
--   sharing at least one key with S (the same rule as `guards` over guard_sets).
--
-- "Due within 30 days" is exactly the chase list's `expiring` state (lib/doc201/expiry.ts classifyExpiry, window
-- DOC201_EXPIRING_WINDOW_DAYS = 30 - keep the literal below in step): p_today <= expiry_date <= p_today + 30 (due today counts), a
-- document under a pending renewal is excluded (records leg `pending_renewal_id IS NULL`; LESC leg NOT EXISTS the pending
-- security_license marker), the same active-guard status filter (plus the compliance scope above), the same seven record types + the LESC licence date on employees.
--
-- POPULATION SCOPE (changes the EXPIRED figures too): all four legs (expired + expiring, records + LESC) now exclude the employees the
-- compliance PDFs / chase sheets leave out (lib/employees/document-compliance-scope.ts partitionComplianceScope, used by both chase
-- loaders in overview/queries.ts): status 'office_staff' (EMPLOYEE_TRAINING_ONLY_STATUSES) and a guard_code starting with TEST
-- (case-insensitive; isFixtureGuardCode). Without it the table and the PDF count different people (a TEST fixture or office employee
-- with a due document showed in the table's expiring column but on no sheet). Every column of a row narrows with it: expired_docs,
-- guards_affected, per_type, per_type_worst, guard_sets, severe_docs and worst_days_overdue lose those employees too, and a detachment
-- whose only expired documents belong to them no longer returns a row. Callers (the by-detachment table, the doc201-expired-load anomaly
-- rule, the targets action) read the RPC and simply see the smaller figures. The expired-history chart is NOT driven by this function
-- (doc201_expired_history_snapshots / the history functions of 20261015120000 carry their own copy of the status filter and are not
-- changed here): frozen months keep their stored counts, and the current month's history figure can differ from the table by those
-- employees until the history functions take the same exclusion.
--
-- Adding an OUT column needs DROP + CREATE (CREATE OR REPLACE cannot change the row type). Checked on the replayed local stack before
-- dropping: nothing depends on the function (pg_depend: no view, function, trigger or policy; no other public function's source names
-- it), and every caller names its columns (app: overview/queries.ts, targets/actions.ts, lib/dashboard/doc201-expired-load.ts; SQL:
-- pgTAP doc201_expired_history_snapshots and doc_register_read_scope read per_type / expired_docs / detachment_id only), so an
-- appended column breaks none.
--
-- The body is the LIVE definition (pg_get_functiondef of the replayed stack), i.e. 20261109150200 as patched in place by
-- 20270117120500_doc_register_audit_and_scans_read_scope.sql: the per-guard read-scope clause on the LESC leg (the caller sees a
-- pending-renewal marker only for guards in their scope, so a guard outside it is not dropped from the count on a marker the caller
-- cannot see) is carried into the expired leg verbatim AND into the new expiring LESC leg. The postcondition block below keeps
-- 20270117120500's own assertion true (prosrc ~ 'doc201_caller_employee_id'). Settings carried over: LANGUAGE sql, STABLE, SECURITY
-- INVOKER, SET search_path = public (no other function SET). Privileges: the live ACL is postgres + authenticated + service_role; a
-- dropped function loses its ACL, so it is restated (REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated, service_role).
-- BACKOUT: re-run 20261109150200's body plus the read-scope replace of 20270117120500 (or drop the column by DROP + CREATE without it).
-- Proof: supabase/tests/doc201_expired_by_detachment_selection.test.sql (section 6).

DO $drop$
BEGIN
  DROP FUNCTION IF EXISTS public.doc201_expired_by_detachment(date);
END
$drop$;

CREATE FUNCTION public.doc201_expired_by_detachment(p_today date)
RETURNS TABLE(
  detachment_id       uuid,
  detachment_name     text,
  expired_docs        bigint,
  guards_affected     bigint,
  worst_days_overdue  int,
  severe_docs         bigint,
  per_type            jsonb,
  per_type_worst      jsonb,
  guard_sets          jsonb,
  expiring_guard_sets jsonb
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
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased','office_staff')
      AND coalesce(upper(e.guard_code), '') NOT LIKE 'TEST%'
    UNION ALL
    SELECT e.detachment_id, e.id AS employee_id, 'lesc' AS doc_key,
           (p_today - e.license_expiry_date)::int AS days_overdue
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased','office_staff')
      AND coalesce(upper(e.guard_code), '') NOT LIKE 'TEST%'
      AND (NOT (SELECT row_security_active('public.employee_document_records'::regclass)) OR (((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR ((SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor', 'sa']::text[])) AND (SELECT EXISTS (SELECT 1 FROM public.employees me WHERE me.id = (SELECT public.doc201_caller_employee_id())
                          AND (me.status IS NULL OR me.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')))) AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = e.id AND tg.detachment_id IN (SELECT ds.detachment_id FROM public.detachment_supervisors ds WHERE ds.employee_id = (SELECT public.doc201_caller_employee_id())
                  UNION SELECT cov.detachment_id FROM public.dar_supervisor_coverage cov
                         WHERE cov.covering_employee_id = (SELECT public.doc201_caller_employee_id()) AND cov.revoked_at IS NULL
                           AND (now() AT TIME ZONE 'Asia/Manila')::date BETWEEN cov.covering_from AND cov.covering_until))) OR ((SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor', 'sa']::text[])) AND (SELECT EXISTS (SELECT 1 FROM public.employees me WHERE me.id = (SELECT public.doc201_caller_employee_id())
                          AND (me.status IS NULL OR me.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')))) AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = e.id AND tg.detachment_id IN (SELECT d.id FROM public.detachments d WHERE d.client_id IN (SELECT d0.client_id FROM public.detachment_supervisors ds0 JOIN public.detachments d0 ON d0.id = ds0.detachment_id
                          WHERE ds0.employee_id = (SELECT public.doc201_caller_employee_id()) AND ds0.position = 'Security Assistant' AND d0.client_id IS NOT NULL
                  UNION SELECT h.client_id FROM public.sa_client_heads h
                         WHERE h.employee_id = (SELECT public.doc201_caller_employee_id()) AND h.client_id IN (SELECT public.sa_head_client_ids()))))))) OR e.id = (SELECT public.doc201_caller_employee_id())))
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
  ),
  -- Documents due inside the chase list's 30-day window (today included), same filters as `expired` otherwise.
  expiring AS (
    SELECT e.detachment_id, r.employee_id, dt.key AS doc_key
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date >= p_today
      AND r.expiry_date <= p_today + 30
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased','office_staff')
      AND coalesce(upper(e.guard_code), '') NOT LIKE 'TEST%'
    UNION ALL
    SELECT e.detachment_id, e.id AS employee_id, 'lesc' AS doc_key
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date >= p_today
      AND e.license_expiry_date <= p_today + 30
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased','office_staff')
      AND coalesce(upper(e.guard_code), '') NOT LIKE 'TEST%'
      AND (NOT (SELECT row_security_active('public.employee_document_records'::regclass)) OR (((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR ((SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor', 'sa']::text[])) AND (SELECT EXISTS (SELECT 1 FROM public.employees me WHERE me.id = (SELECT public.doc201_caller_employee_id())
                          AND (me.status IS NULL OR me.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')))) AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = e.id AND tg.detachment_id IN (SELECT ds.detachment_id FROM public.detachment_supervisors ds WHERE ds.employee_id = (SELECT public.doc201_caller_employee_id())
                  UNION SELECT cov.detachment_id FROM public.dar_supervisor_coverage cov
                         WHERE cov.covering_employee_id = (SELECT public.doc201_caller_employee_id()) AND cov.revoked_at IS NULL
                           AND (now() AT TIME ZONE 'Asia/Manila')::date BETWEEN cov.covering_from AND cov.covering_until))) OR ((SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor', 'sa']::text[])) AND (SELECT EXISTS (SELECT 1 FROM public.employees me WHERE me.id = (SELECT public.doc201_caller_employee_id())
                          AND (me.status IS NULL OR me.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')))) AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = e.id AND tg.detachment_id IN (SELECT d.id FROM public.detachments d WHERE d.client_id IN (SELECT d0.client_id FROM public.detachment_supervisors ds0 JOIN public.detachments d0 ON d0.id = ds0.detachment_id
                          WHERE ds0.employee_id = (SELECT public.doc201_caller_employee_id()) AND ds0.position = 'Security Assistant' AND d0.client_id IS NOT NULL
                  UNION SELECT h.client_id FROM public.sa_client_heads h
                         WHERE h.employee_id = (SELECT public.doc201_caller_employee_id()) AND h.client_id IN (SELECT public.sa_head_client_ids()))))))) OR e.id = (SELECT public.doc201_caller_employee_id())))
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
  ),
  -- The same per-guard exact set, over the documents that are due soon instead of expired.
  exp_guard_set AS (
    SELECT g.detachment_id, g.employee_id,
           string_agg(g.doc_key, ',' ORDER BY g.doc_key COLLATE "C") AS set_key
    FROM (SELECT DISTINCT x.detachment_id, x.employee_id, x.doc_key FROM expiring x) g
    GROUP BY g.detachment_id, g.employee_id
  ),
  exp_sets AS (
    SELECT s.detachment_id, s.set_key, COUNT(*)::int AS n
    FROM exp_guard_set s
    GROUP BY s.detachment_id, s.set_key
  ),
  exp_sets_json AS (
    SELECT s.detachment_id, jsonb_object_agg(s.set_key, s.n) AS expiring_guard_sets
    FROM exp_sets s
    GROUP BY s.detachment_id
  )
  SELECT t.detachment_id,
         COALESCE(d.name, 'Unassigned') AS detachment_name,
         t.expired_docs,
         t.guards_affected,
         t.worst_days_overdue,
         t.severe_docs,
         COALESCE(pj.per_type, '{}'::jsonb)             AS per_type,
         COALESCE(pj.per_type_worst, '{}'::jsonb)       AS per_type_worst,
         COALESCE(sj.guard_sets, '{}'::jsonb)           AS guard_sets,
         COALESCE(ej.expiring_guard_sets, '{}'::jsonb)  AS expiring_guard_sets
  FROM totals t
  LEFT JOIN public.detachments d ON d.id = t.detachment_id
  LEFT JOIN per_json pj ON pj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  LEFT JOIN sets_json sj ON sj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  LEFT JOIN exp_sets_json ej ON ej.detachment_id IS NOT DISTINCT FROM t.detachment_id
  ORDER BY t.expired_docs DESC, t.guards_affected DESC, detachment_name ASC
$$;

REVOKE ALL ON FUNCTION public.doc201_expired_by_detachment(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;

-- Postconditions: the read-scope rule survived the rewrite (both legs), the column is there, the ACL and settings are as before.
DO $post$
DECLARE
  v_src text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.doc201_expired_by_detachment(date)'::regprocedure;
  IF (length(v_src) - length(replace(v_src, 'row_security_active(''public.employee_document_records''::regclass)', ''))) /
     length('row_security_active(''public.employee_document_records''::regclass)') <> 2 THEN
    RAISE EXCEPTION 'doc201_expired_by_detachment: the read-scope clause must be on both LESC legs';
  END IF;
  IF v_src !~ 'doc201_caller_employee_id' THEN
    RAISE EXCEPTION 'doc201_expired_by_detachment: lost the per-guard read scope';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proargnames) WITH ORDINALITY a(n, i)
                  WHERE p.oid = 'public.doc201_expired_by_detachment(date)'::regprocedure AND a.n = 'expiring_guard_sets' AND a.i = 11) THEN
    RAISE EXCEPTION 'doc201_expired_by_detachment: expiring_guard_sets is not the appended last column';
  END IF;
  IF has_function_privilege('anon', 'public.doc201_expired_by_detachment(date)', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.doc201_expired_by_detachment(date)', 'execute')
     OR NOT has_function_privilege('service_role', 'public.doc201_expired_by_detachment(date)', 'execute') THEN
    RAISE EXCEPTION 'doc201_expired_by_detachment: grants are not authenticated + service_role only';
  END IF;
END
$post$;
