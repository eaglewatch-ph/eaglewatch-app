-- doc201_expired_by_detachment: also return the detachments that have documents due within 30 days but NOTHING expired.
--
-- Why (owner decision 2026-12-15 on issue #221, "Also list expiring-only sites"): the Overview "Expired - by detachment" table gets its rows
-- from this function, which until now returned a row only for a detachment with at least one expired document. A site whose guards have
-- documents due within the next 30 days but nothing expired was in no row and in no "Gds Expiring <=30d" total, while the table's footer
-- said "Totals - all N detachments". Those sites are listed now, so the expiring column is company-wide.
--
-- What changes: ONLY the row driver. Rows are now every detachment_id present in `expired` UNION `expiring` (UNION, so the NULL
-- "Unassigned" detachment is one row), then LEFT JOINed to `totals`, per_json, sets_json and exp_sets_json with IS NOT DISTINCT FROM. For
-- an expiring-only row expired_docs, guards_affected, severe_docs and worst_days_overdue are 0 (COALESCE: every column stays non-null,
-- callers read them as numbers) and per_type, per_type_worst and guard_sets are '{}'. Rows that have expired documents carry exactly the
-- values they had. ORDER BY is unchanged (expired_docs DESC, guards_affected DESC, detachment_name ASC), so expiring-only rows sink to the
-- bottom. The row type is unchanged, so this is a CREATE OR REPLACE (no drop; the ACL survives; it is restated below anyway). The CTE legs
-- (both LESC read-scope clauses included) are copied verbatim from 20270223090000_doc201_expiring_guard_sets.sql, whose body is
-- byte-identical to the live function (md5 e09454571a6a14c539f26fb4f213fe61, checked against production on 2026-12-15).
--
-- Caller audit (every caller stays correct with zero-expired rows):
--   * overview/queries.ts loadRankedByDetachment maps every column with Number()/?? defaults: zero and '{}' are valid inputs.
--   * RankedSection (the by-detachment table, phone cards, CSV): under a document selection a row stays when the selected expired count > 0
--     OR the selected expiring guards > 0 (it used to need expired > 0 only); "Worst overdue" shows a dash and the CSV a blank for a row with
--     nothing expired, never "0d"; unfiltered, every row shows.
--   * headline-tiles.ts (expired tile sums guardsAffected: 0 adds nothing; detachments tile already filters expiredDocs > 0).
--   * targets/page.tsx skips a row with no expired documents (the backlog-targets list is "sites that carry a backlog"); targets/actions.ts
--     seeding already skips backlog <= 0 (seedTargetsFromBacklog).
--   * lib/dashboard/doc201-expired-load.ts and the doc201-expired-load anomaly rule keep only expired_docs >= 75, so a 0 row never passes.
--   * pgTAP: doc201_expired_history_snapshots sums per_type / expired_docs (zero rows add 0); doc_register_read_scope counts one detachment's
--     row for a caller outside its scope (the read-scope clauses hide the other detachment's documents, so still 0).
-- Settings carried over: LANGUAGE sql, STABLE, SECURITY INVOKER, SET search_path = public. Privileges restated (REVOKE ALL FROM PUBLIC, anon;
-- GRANT EXECUTE TO authenticated, service_role).
-- BACKOUT: re-run the CREATE OR REPLACE body of 20270223090000_doc201_expiring_guard_sets.sql (rows then follow expired documents only again).
-- Proof: supabase/tests/doc201_expired_by_detachment_selection.test.sql (sections 6c, 6f, 6g).

CREATE OR REPLACE FUNCTION public.doc201_expired_by_detachment(p_today date)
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
  ),
  -- Every detachment with an expired OR a due-soon document (UNION: the NULL "Unassigned" detachment is one row).
  row_keys AS (
    SELECT x.detachment_id FROM expired x
    UNION
    SELECT x.detachment_id FROM expiring x
  )
  SELECT k.detachment_id,
         COALESCE(d.name, 'Unassigned') AS detachment_name,
         COALESCE(t.expired_docs, 0)::bigint            AS expired_docs,
         COALESCE(t.guards_affected, 0)::bigint         AS guards_affected,
         COALESCE(t.worst_days_overdue, 0)::int         AS worst_days_overdue,
         COALESCE(t.severe_docs, 0)::bigint             AS severe_docs,
         COALESCE(pj.per_type, '{}'::jsonb)             AS per_type,
         COALESCE(pj.per_type_worst, '{}'::jsonb)       AS per_type_worst,
         COALESCE(sj.guard_sets, '{}'::jsonb)           AS guard_sets,
         COALESCE(ej.expiring_guard_sets, '{}'::jsonb)  AS expiring_guard_sets
  FROM row_keys k
  LEFT JOIN public.detachments d ON d.id = k.detachment_id
  LEFT JOIN totals t ON t.detachment_id IS NOT DISTINCT FROM k.detachment_id
  LEFT JOIN per_json pj ON pj.detachment_id IS NOT DISTINCT FROM k.detachment_id
  LEFT JOIN sets_json sj ON sj.detachment_id IS NOT DISTINCT FROM k.detachment_id
  LEFT JOIN exp_sets_json ej ON ej.detachment_id IS NOT DISTINCT FROM k.detachment_id
  ORDER BY expired_docs DESC, guards_affected DESC, detachment_name ASC
$$;

REVOKE ALL ON FUNCTION public.doc201_expired_by_detachment(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;

-- Postconditions: the read-scope rule survived (both LESC legs), the new row driver is in, the column order, ACL and settings are as before.
-- Every problem is collected and raised once.
DO $post$
DECLARE
  v_src      text;
  v_problems text[] := ARRAY[]::text[];
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.doc201_expired_by_detachment(date)'::regprocedure;
  IF (length(v_src) - length(replace(v_src, 'row_security_active(''public.employee_document_records''::regclass)', ''))) /
     length('row_security_active(''public.employee_document_records''::regclass)') <> 2 THEN
    v_problems := v_problems || 'the read-scope clause must be on both LESC legs'::text;
  END IF;
  IF v_src !~ 'doc201_caller_employee_id' THEN
    v_problems := v_problems || 'lost the per-guard read scope'::text;
  END IF;
  IF v_src !~ 'row_keys' THEN
    v_problems := v_problems || 'rows are not driven by the expired + expiring detachments'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proargnames) WITH ORDINALITY a(n, i)
                  WHERE p.oid = 'public.doc201_expired_by_detachment(date)'::regprocedure AND a.n = 'expiring_guard_sets' AND a.i = 11) THEN
    v_problems := v_problems || 'expiring_guard_sets is not the appended last column'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_expired_by_detachment(date)', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.doc201_expired_by_detachment(date)', 'execute')
     OR NOT has_function_privilege('service_role', 'public.doc201_expired_by_detachment(date)', 'execute') THEN
    v_problems := v_problems || 'grants are not authenticated + service_role only'::text;
  END IF;
  IF array_length(v_problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'doc201_expired_by_detachment: % check(s) did not hold: %', array_length(v_problems, 1), array_to_string(v_problems, '; ');
  END IF;
END
$post$;
