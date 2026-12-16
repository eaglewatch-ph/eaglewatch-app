-- 201 Expiring Files: ONE SQL list of the tracked document keys (PR 1 of 2 for the training-certificate record type).
--
-- WHY. Eight database functions spelled the tracked keys by hand as dt.key IN ('neuro_psych', ..., 'chest_xray'), a copy of DOC201_DOC_KEYS
-- (lib/doc201/expiry.ts) that nothing kept in step. Adding a record type meant editing every body again, and a missed one silently dropped the new
-- type from that report. public.doc201_doc_keys() is now the one SQL copy; each function reads dt.key = ANY (public.doc201_doc_keys()), so a new
-- key is a one-line change to the helper (made together with DOC201_DOC_KEYS).
--
-- OUTPUT IS IDENTICAL BY CONSTRUCTION. The helper returns exactly the seven keys the hand-spelled lists held, so every function returns what it
-- returned before (section 8 of doc201_expired_by_detachment_selection.test.sql pins the helper's seven keys and that other keys stay uncounted).
--
-- WHAT. (1) public.doc201_doc_keys(): IMMUTABLE, SET search_path = '' (the body touches no object, like the other pure helpers), EXECUTE for
-- authenticated + service_role only (every caller below is SECURITY INVOKER or service-role; the freeze definer runs as the owner). IMMUTABLE with a
-- constant call makes the planner fold the call to a constant array once per statement, so the filter costs what the literal list cost.
-- (2) The eight functions below re-created from their CURRENT bodies (the latest CREATE of each, checked against every later migration) with the
-- ONLY change dt.key IN (<seven keys>) -> dt.key = ANY (public.doc201_doc_keys()) (doc201_expired_by_detachment has two such lists). Signatures,
-- RETURNS, LANGUAGE, volatility, SECURITY, every SET clause, bodies, COMMENTs and the explicit REVOKE / GRANT lines are carried unchanged.
-- doc201_expired_by_detachment is carried from 20270226090000 (the expiring-only rows, PR #242), the newest body; CREATE OR REPLACE (same
-- signature and columns) keeps its ACL. doc201_clinic_episodes / doc201_clinic_flow do not hold this list (they read medical_cert and chest_xray only) and are untouched.
-- Proof: lib/doc201/__tests__/doc-keys-helper-body-parity.test.ts (each body = its previous one with exactly the enumerated replacements; no later
-- migration may re-spell the list) and section 8 of supabase/tests/doc201_expired_by_detachment_selection.test.sql.
--
-- REPLAY-SAFE. No RAISE, no prod-keyed assertion, no data change, no table / policy / document_types change.
-- BACKOUT. Re-run each function's previous CREATE OR REPLACE from the migration named in the comment above its statement below (the old IN list
-- bodies), then DROP FUNCTION public.doc201_doc_keys() (nothing else references it).

CREATE OR REPLACE FUNCTION public.doc201_doc_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT ARRAY['neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray']::text[]
$$;

COMMENT ON FUNCTION public.doc201_doc_keys() IS
  'The 201 Expiring Files document keys (document_types.key), in DOC201_DOC_KEYS order: the one SQL copy of lib/doc201/expiry.ts DOC201_DOC_KEYS. The doc201 expiry RPCs filter on dt.key = ANY (public.doc201_doc_keys()). A new tracked key is added here and in DOC201_DOC_KEYS together.';

REVOKE ALL ON FUNCTION public.doc201_doc_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_doc_keys() TO authenticated, service_role;

-- doc201_due_by_month: 1 key list (from 20260805150500_medical_department_due_by_month.sql)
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
      AND dt.key = ANY (public.doc201_doc_keys())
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

REVOKE ALL ON FUNCTION public.doc201_due_by_month(date, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_due_by_month(date, int) TO authenticated, service_role;

-- doc201_expired_backlog_by_detachment: 1 key list (from 20261108140200_doc201_expired_counts_issue_date.sql)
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
           dt.default_validity_months
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.pending_renewal_id IS NULL
      AND dt.key = ANY (public.doc201_doc_keys())
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  doc_counts AS (
    SELECT c.which, r.det, COUNT(*)::bigint AS n
    FROM cutoffs c
    CROSS JOIN recs r
    WHERE r.expiry_date < c.cutoff
       OR (c.cutoff < p_today AND EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = r.employee_id
           AND ev.document_type_id = r.document_type_id
           AND ev.old_expiry IS NOT NULL
           AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
           AND ev.old_expiry < c.cutoff
           AND ev.new_expiry IS NOT NULL
           AND COALESCE(ev.new_issue_date,
                        (ev.new_expiry - make_interval(months => r.default_validity_months))::date) >= c.cutoff
       ))
    GROUP BY c.which, r.det
  ),
  lesc_counts AS (
    SELECT c.which, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM cutoffs c
    CROSS JOIN public.employees e
    WHERE (
        (e.license_expiry_date IS NOT NULL AND e.license_expiry_date < c.cutoff)
        OR (c.cutoff < p_today AND EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = e.id
            AND ev.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')
            AND ev.old_expiry IS NOT NULL
            AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                 AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                 AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
            AND ev.old_expiry < c.cutoff
            AND ev.new_expiry IS NOT NULL
            AND COALESCE(ev.new_issue_date,
                         (ev.new_expiry - make_interval(months => (SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')))::date) >= c.cutoff
        ))
      )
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

COMMENT ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) IS
  'Expired 201 backlog for every detachment at two cutoffs (p_prev, p_today) in one call, both measured by the same method as doc201_expired_counts_asof. A record also counts as expired at p_prev when ANY renewal event (kind=renewed, or a hand edit kind=manual_edit that moved an expired expiry into the future) proves the prior document had lapsed by then and the renewed one did not yet exist (the same per-event test as doc201_expired_counts_asof; a later renewal no longer displaces an earlier one). For the seven record types and the LESC licence alike (Security License type, keeping the status filter and the pending-stub exclusion) the renewed document''s issue date = the event''s own new_issue_date when the writer recorded one, else the inferred new_expiry - the type''s default_validity_months (NULL validity and no event issue date: the current expiry only). Used by the weekly supervisor backlog digest.';

REVOKE ALL ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) TO authenticated, service_role;

-- doc201_expired_by_detachment: 2 key lists (from 20270226090000_doc201_expired_by_detachment_expiring_only_rows.sql)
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
      AND dt.key = ANY (public.doc201_doc_keys())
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
      AND dt.key = ANY (public.doc201_doc_keys())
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

-- doc201_expired_counts_asof: 1 key list (from 20261108140200_doc201_expired_counts_issue_date.sql)
CREATE OR REPLACE FUNCTION public.doc201_expired_counts_asof(
  p_cutoff date,
  p_detachment_id uuid DEFAULT NULL
)
RETURNS TABLE(det_id uuid, doc_key text, expired_count bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH c AS (
    SELECT (p_cutoff::timestamp AT TIME ZONE 'Asia/Manila') AS ts,
           (p_cutoff - 1) AS last_day
  ),
  episode_members AS (
    SELECT ep.employee_id AS id
    FROM public.employee_employment_episodes ep
    CROSS JOIN c
    WHERE ep.exit_reason IS DISTINCT FROM 'backout'
      AND (
        (ep.exit_reason IS NULL
           AND (ep.start_date IS NULL OR ep.start_date <= c.last_day))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NOT NULL AND ep.start_date <= c.last_day
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NULL
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
      )
  ),
  fallback_candidates AS (
    SELECT e.id
    FROM public.employees e
    CROSS JOIN c
    WHERE (NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes x WHERE x.employee_id = e.id)
           AND (e.start_date IS NULL OR e.start_date < p_cutoff))
       OR EXISTS (SELECT 1 FROM public.employee_employment_episodes u
                   WHERE u.employee_id = e.id
                     AND u.exit_reason IS DISTINCT FROM 'backout'
                     AND u.exit_reason IS NOT NULL
                     AND (u.end_date IS NULL OR public.is_undated_exit(u.end_date, u.source))
                     AND (u.start_date IS NULL OR u.start_date <= c.last_day))
  ),
  fallback_members AS (
    SELECT e.id
    FROM public.employees e
    JOIN fallback_candidates fc ON fc.id = e.id
    CROSS JOIN c
    WHERE COALESCE(
            (SELECT a.new_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at < c.ts
              ORDER BY a.changed_at DESC, a.id DESC
              LIMIT 1),
            (SELECT a.old_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at >= c.ts
              ORDER BY a.changed_at ASC, a.id ASC
              LIMIT 1),
            e.status
          ) NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  scope AS (
    SELECT e.id, e.detachment_id, e.license_expiry_date
    FROM public.employees e
    WHERE (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND e.id IN (SELECT id FROM episode_members UNION SELECT id FROM fallback_members)
  ),
  doc_counts AS (
    SELECT s.detachment_id AS det, dt.key AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    JOIN public.employee_document_records r ON r.employee_id = s.id
    JOIN public.document_types dt ON dt.id = r.document_type_id
    WHERE r.expiry_date IS NOT NULL
      AND dt.key = ANY (public.doc201_doc_keys())
      AND (
        r.expiry_date < p_cutoff
        OR EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = r.employee_id
            AND ev.document_type_id = r.document_type_id
            AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                 AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                 AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
            AND ev.old_expiry < p_cutoff
            AND ev.new_expiry IS NOT NULL
            AND COALESCE(ev.new_issue_date,
                         (ev.new_expiry - make_interval(months => dt.default_validity_months))::date) >= p_cutoff
        )
      )
    GROUP BY s.detachment_id, dt.key
  ),
  lesc_counts AS (
    SELECT s.detachment_id AS det, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    WHERE (s.license_expiry_date IS NOT NULL
           AND s.license_expiry_date < p_cutoff)
       OR EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = s.id
           AND ev.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')
           AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
           AND ev.old_expiry < p_cutoff
           AND ev.new_expiry IS NOT NULL
           AND COALESCE(ev.new_issue_date,
                        (ev.new_expiry - make_interval(months => (SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')))::date) >= p_cutoff
       )
    GROUP BY s.detachment_id
  )
  SELECT u.det AS det_id, u.doc_key, u.n AS expired_count
  FROM (SELECT * FROM doc_counts UNION ALL SELECT * FROM lesc_counts) u
$$;

COMMENT ON FUNCTION public.doc201_expired_counts_asof(date, uuid) IS
  'Documents expired at the start of p_cutoff (Asia/Manila), per current detachment and doc key. Guards counted = employed on p_cutoff - 1 per employee_employment_episodes (rehires count in each stint; effective dates, not encode time); employees_status_audit only for guards with no episode or an undated exit (bulk-import placeholder or no end date). Pending-renewal docs counted, any renewal event proves an expired-then-renewed doc: a kind=renewed event, or a hand edit (kind=manual_edit) that moved an expired expiry into the future (old_expiry < the edit''s Manila day <= new_expiry). A renewed doc (the seven record types) and the LESC (Security License) figure count the current expiry < p_cutoff OR a renewal event of that kind with old_expiry < p_cutoff whose issue date >= p_cutoff: the event''s own issue date when the writer recorded one (new_issue_date), else the inferred new_expiry - the type''s default_validity_months (NULL validity and no event issue date: the current expiry only). Used for closed months not yet frozen and by the nightly freeze; frozen months never move.';

REVOKE ALL ON FUNCTION public.doc201_expired_counts_asof(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_counts_asof(date, uuid) TO authenticated, service_role;

-- doc201_expired_history: 1 key list (from 20261015120000_doc201_expired_history_snapshots.sql)
CREATE OR REPLACE FUNCTION public.doc201_expired_history(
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
           (gs + interval '1 month')::date AS next_start,
           (gs::date = date_trunc('month', p_today::timestamp)::date) AS is_current
    FROM generate_series(
           date_trunc('month', p_start::timestamp),
           date_trunc('month', p_today::timestamp),
           interval '1 month') gs
  ),
  kinds AS (
    SELECT m.*,
           (NOT m.is_current
            AND EXISTS (SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = m.m_start)) AS is_frozen
    FROM months m
  ),
  frozen_counts AS (
    SELECT k.m_start, s.doc_key, SUM(s.expired_count)::bigint AS n
    FROM kinds k
    JOIN public.doc201_expired_history_snapshots s ON s.month = k.m_start
    WHERE k.is_frozen
      AND (p_detachment_id IS NULL OR s.detachment_id = p_detachment_id)
    GROUP BY k.m_start, s.doc_key
  ),
  open_months AS (
    SELECT k.m_start, k.next_start FROM kinds k WHERE NOT k.is_current AND NOT k.is_frozen
  ),
  asof_counts AS (
    SELECT om.m_start, a.doc_key, SUM(a.expired_count)::bigint AS n
    FROM open_months om
    CROSS JOIN LATERAL public.doc201_expired_counts_asof(om.next_start, p_detachment_id) a
    GROUP BY om.m_start, a.doc_key
  ),
  current_month AS (
    SELECT k.m_start FROM kinds k WHERE k.is_current
  ),
  current_docs AS (
    SELECT cm.m_start, dt.key AS doc_key, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key = ANY (public.doc201_doc_keys())
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
    GROUP BY cm.m_start, dt.key
  ),
  current_lesc AS (
    SELECT cm.m_start, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY cm.m_start
  )
  SELECT to_char(u.m_start, 'YYYY-MM') AS month, u.doc_key, u.n AS expired_count
  FROM (
    SELECT * FROM frozen_counts
    UNION ALL SELECT * FROM asof_counts
    UNION ALL SELECT * FROM current_docs
    UNION ALL SELECT * FROM current_lesc
  ) u
  ORDER BY 1, 2
$$;

REVOKE ALL ON FUNCTION public.doc201_expired_history(date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_history(date, date, uuid) TO authenticated, service_role;

-- doc201_expired_history_by_detachment: 1 key list (from 20261015120000_doc201_expired_history_snapshots.sql)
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
           (gs + interval '1 month')::date AS next_start,
           (gs::date = date_trunc('month', p_today::timestamp)::date) AS is_current
    FROM generate_series(
           date_trunc('month', p_start::timestamp),
           date_trunc('month', p_today::timestamp),
           interval '1 month') gs
  ),
  kinds AS (
    SELECT m.*,
           (NOT m.is_current
            AND EXISTS (SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = m.m_start)) AS is_frozen
    FROM months m
  ),
  frozen_counts AS (
    SELECT k.m_start, s.detachment_id AS det, SUM(s.expired_count)::bigint AS n
    FROM kinds k
    JOIN public.doc201_expired_history_snapshots s ON s.month = k.m_start
    WHERE k.is_frozen
      AND s.detachment_id IS NOT NULL
    GROUP BY k.m_start, s.detachment_id
  ),
  open_months AS (
    SELECT k.m_start, k.next_start FROM kinds k WHERE NOT k.is_current AND NOT k.is_frozen
  ),
  asof_counts AS (
    SELECT om.m_start, a.det_id AS det, SUM(a.expired_count)::bigint AS n
    FROM open_months om
    CROSS JOIN LATERAL public.doc201_expired_counts_asof(om.next_start, NULL) a
    WHERE a.det_id IS NOT NULL
    GROUP BY om.m_start, a.det_id
  ),
  current_month AS (
    SELECT k.m_start FROM kinds k WHERE k.is_current
  ),
  current_docs AS (
    SELECT cm.m_start, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key = ANY (public.doc201_doc_keys())
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND e.detachment_id IS NOT NULL
    GROUP BY cm.m_start, e.detachment_id
  ),
  current_lesc AS (
    SELECT cm.m_start, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.detachment_id IS NOT NULL
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY cm.m_start, e.detachment_id
  )
  SELECT u.det AS det_id,
         to_char(u.m_start, 'YYYY-MM') AS month,
         SUM(u.n)::bigint AS expired_count
  FROM (
    SELECT * FROM frozen_counts
    UNION ALL SELECT * FROM asof_counts
    UNION ALL SELECT * FROM current_docs
    UNION ALL SELECT * FROM current_lesc
  ) u
  GROUP BY u.det, u.m_start
  ORDER BY 1, 2
$$;

REVOKE ALL ON FUNCTION public.doc201_expired_history_by_detachment(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_history_by_detachment(date, date) TO authenticated, service_role;

-- doc201_expired_items_asof: 1 key list (from 20261220100000_doc201_month_end_list.sql)
CREATE OR REPLACE FUNCTION public.doc201_expired_items_asof(
  p_cutoff date,
  p_detachment_id uuid DEFAULT NULL
)
RETURNS TABLE(
  employee_id uuid, guard_name text, employee_no text, det_id uuid, detachment_name text, doc_key text,
  record_id uuid, outstanding_expiry date, proof text, event_id uuid, pending_renewal boolean
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH c AS (
    SELECT (p_cutoff::timestamp AT TIME ZONE 'Asia/Manila') AS ts,
           (p_cutoff - 1) AS last_day
  ),
  episode_members AS (
    SELECT ep.employee_id AS id
    FROM public.employee_employment_episodes ep
    CROSS JOIN c
    WHERE ep.exit_reason IS DISTINCT FROM 'backout'
      AND (
        (ep.exit_reason IS NULL
           AND (ep.start_date IS NULL OR ep.start_date <= c.last_day))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NOT NULL AND ep.start_date <= c.last_day
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NULL
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
      )
  ),
  fallback_candidates AS (
    SELECT e.id
    FROM public.employees e
    CROSS JOIN c
    WHERE (NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes x WHERE x.employee_id = e.id)
           AND (e.start_date IS NULL OR e.start_date < p_cutoff))
       OR EXISTS (SELECT 1 FROM public.employee_employment_episodes u
                   WHERE u.employee_id = e.id
                     AND u.exit_reason IS DISTINCT FROM 'backout'
                     AND u.exit_reason IS NOT NULL
                     AND (u.end_date IS NULL OR public.is_undated_exit(u.end_date, u.source))
                     AND (u.start_date IS NULL OR u.start_date <= c.last_day))
  ),
  fallback_members AS (
    SELECT e.id
    FROM public.employees e
    JOIN fallback_candidates fc ON fc.id = e.id
    CROSS JOIN c
    WHERE COALESCE(
            (SELECT a.new_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at < c.ts
              ORDER BY a.changed_at DESC, a.id DESC
              LIMIT 1),
            (SELECT a.old_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at >= c.ts
              ORDER BY a.changed_at ASC, a.id ASC
              LIMIT 1),
            e.status
          ) NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  scope AS (
    SELECT e.id, e.detachment_id, e.license_expiry_date
    FROM public.employees e
    WHERE (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND e.id IN (SELECT id FROM episode_members UNION SELECT id FROM fallback_members)
  ),
  doc_rows AS (
    SELECT s.id AS emp_id, s.detachment_id AS det, dt.key AS dkey, r.id AS rec_id, r.expiry_date AS rec_expiry,
           (r.pending_renewal_id IS NOT NULL) AS pending, qe.id AS qe_id, qe.old_expiry AS qe_old
    FROM scope s
    JOIN public.employee_document_records r ON r.employee_id = s.id
    JOIN public.document_types dt ON dt.id = r.document_type_id
    LEFT JOIN LATERAL (
      SELECT ev.id, ev.old_expiry
      FROM public.employee_document_events ev
      WHERE ev.employee_id = r.employee_id
        AND ev.document_type_id = r.document_type_id
        AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
             AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
             AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
        AND ev.old_expiry < p_cutoff
        AND ev.new_expiry IS NOT NULL
        AND COALESCE(ev.new_issue_date,
                     (ev.new_expiry - make_interval(months => dt.default_validity_months))::date) >= p_cutoff
      ORDER BY ev.created_at DESC, ev.id DESC
      LIMIT 1
    ) qe ON true
    WHERE r.expiry_date IS NOT NULL
      AND dt.key = ANY (public.doc201_doc_keys())
      AND (
        r.expiry_date < p_cutoff
        OR EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = r.employee_id
            AND ev.document_type_id = r.document_type_id
            AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                 AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                 AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
            AND ev.old_expiry < p_cutoff
            AND ev.new_expiry IS NOT NULL
            AND COALESCE(ev.new_issue_date,
                         (ev.new_expiry - make_interval(months => dt.default_validity_months))::date) >= p_cutoff
        )
      )
  ),
  lesc_rows AS (
    SELECT s.id AS emp_id, s.detachment_id AS det, 'lesc'::text AS dkey, NULL::uuid AS rec_id, s.license_expiry_date AS rec_expiry,
           EXISTS (SELECT 1
                     FROM public.employee_document_records pr
                     JOIN public.document_types pdt ON pdt.id = pr.document_type_id
                    WHERE pr.employee_id = s.id AND pdt.key = 'security_license' AND pr.pending_renewal_id IS NOT NULL) AS pending,
           qe.id AS qe_id, qe.old_expiry AS qe_old
    FROM scope s
    LEFT JOIN LATERAL (
      SELECT ev.id, ev.old_expiry
      FROM public.employee_document_events ev
      WHERE ev.employee_id = s.id
        AND ev.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')
        AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
             AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
             AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
        AND ev.old_expiry < p_cutoff
        AND ev.new_expiry IS NOT NULL
        AND COALESCE(ev.new_issue_date,
                     (ev.new_expiry - make_interval(months => (SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')))::date) >= p_cutoff
      ORDER BY ev.created_at DESC, ev.id DESC
      LIMIT 1
    ) qe ON true
    WHERE (s.license_expiry_date IS NOT NULL
           AND s.license_expiry_date < p_cutoff)
       OR EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = s.id
           AND ev.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')
           AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
           AND ev.old_expiry < p_cutoff
           AND ev.new_expiry IS NOT NULL
           AND COALESCE(ev.new_issue_date,
                        (ev.new_expiry - make_interval(months => (SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')))::date) >= p_cutoff
       )
  )
  SELECT u.emp_id AS employee_id,
         coalesce(emp.full_name, '') AS guard_name,
         emp.guard_code AS employee_no,
         u.det AS det_id,
         d.name AS detachment_name,
         u.dkey AS doc_key,
         u.rec_id AS record_id,
         CASE WHEN u.rec_expiry < p_cutoff THEN u.rec_expiry ELSE u.qe_old END AS outstanding_expiry,
         CASE WHEN u.rec_expiry < p_cutoff THEN 'expired_record' ELSE 'renewal_event' END AS proof,
         CASE WHEN u.rec_expiry < p_cutoff THEN NULL::uuid ELSE u.qe_id END AS event_id,
         u.pending AS pending_renewal
  FROM (SELECT * FROM doc_rows UNION ALL SELECT * FROM lesc_rows) u
  JOIN public.employees emp ON emp.id = u.emp_id
  LEFT JOIN public.detachments d ON d.id = u.det
$$;

COMMENT ON FUNCTION public.doc201_expired_items_asof(date, uuid) IS
  'The row-level twin of doc201_expired_counts_asof: one row per outstanding document (guard x doc key) at p_cutoff, grouped by (det_id, doc_key) it equals the counts function exactly. proof expired_record = the current expiry is before p_cutoff (outstanding_expiry = it, event_id NULL); renewal_event = a renewal or manual-edit event proves the lapse (outstanding_expiry = the newest qualifying event''s old_expiry, event_id = that event; newest by created_at, id). pending_renewal = the record (LESC: the security_license record) had a renewal awaiting verification. guard_name is coalesce(full_name, ''''). Called by the freeze and the repair through doc201_month_items_write; service_role only.';

REVOKE ALL ON FUNCTION public.doc201_expired_items_asof(date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_expired_items_asof(date, uuid) TO service_role;

-- doc201_severe_by_guard: 1 key list (from 20260805120000_doc201_medical_docs.sql)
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
      AND dt.key = ANY (public.doc201_doc_keys())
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

REVOKE ALL ON FUNCTION public.doc201_severe_by_guard(date, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_severe_by_guard(date, int) TO authenticated, service_role;
