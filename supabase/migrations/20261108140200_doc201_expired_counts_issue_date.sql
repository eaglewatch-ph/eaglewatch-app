-- 201: expired-history counts read the real issue date for the seven record types (R2 of docs/superpowers/plans/2026-11-06-doc201-next-work.md).
--
-- WHY. Since 20261107140000 the LESC history arm of doc201_expired_counts_asof / doc201_expired_backlog_by_detachment decides whether a
-- renewed document was already in force at a cutoff with COALESCE(ev.new_issue_date, new_expiry - default_validity_months) >= cutoff: the
-- event's own issue date when the writer knew it, else the inferred one. The seven other record types (neuro_psych, drug_test,
-- nbi_clearance, barangay_clearance, police_clearance, medical_cert, chest_xray) still used ONLY the inferred date, although their events
-- now carry new_issue_date too (#1692): a clearance renewed with a printed issue date far from "expiry - default validity" was placed
-- on the wrong side of the cutoff.
--
-- THE CHANGE. CREATE OR REPLACE both functions from their CURRENT bodies (20261107140000), byte for byte except ONE predicate in each
-- doc_counts arm:
--     (ev.new_expiry - make_interval(months => <validity>))::date >= <cutoff>
--   becomes
--     COALESCE(ev.new_issue_date, (ev.new_expiry - make_interval(months => <validity>))::date) >= <cutoff>
-- (the shape the LESC arm already has). Signatures, LANGUAGE sql, STABLE, SECURITY INVOKER (counts: explicit; backlog: the default, as
-- before), SET search_path = public, the COMMENTs (reworded for the seven types) and the explicit grants (REVOKE PUBLIC, anon; EXECUTE for
-- authenticated + service_role) are carried. Pinned by lib/doc201/__tests__/issue-date-counts-body-parity.test.ts, proved by
-- supabase/tests/doc201_expired_counts_issue_date.test.sql.
--
-- WHAT MOVES. Only events that carry new_issue_date are affected: guard-submitted renewals that came with an issue date and hand edits
-- that typed or changed the issue date (20261107140000 / 20261108140100 record the provenance). Imports and every older event leave it
-- NULL and keep the inferred value, so for those the output is unchanged. The old claim "NULL validity => output identical to the previous
-- bodies" no longer holds for these seven types once an event has a real issue date: a NULL or zero validity now still counts such an
-- event (the real date needs no validity). A guard-typed wrong issue date can therefore move one record across a cutoff, which the
-- inferred rule could not do. An early renewal (new_issue_date < old_expiry) is "never lapsed": the event only qualifies when old_expiry < cutoff, and
-- an issue date before old_expiry is then before the cutoff too, so it does not count (same as the LESC arm).
--
-- FROZEN MONTHS NEVER MOVE. The nightly freeze (doc201_freeze_expired_history, 20261015120000) is NOT touched and skips marked months;
-- snapshot rows are not read or written here. Only closed months not yet frozen and the weekly backlog change. The November 2026
-- month freezes about 2026-12-01 00:20 PHT: if this migration is not on prod before that run, November stays on the old rule for good.
--
-- RELEASE: the owner's explicit go is needed before this reaches prod (it changes reported figures; owner approval of the figure change
-- is part of the go). Before applying, read prod's current md5(prosrc) / proconfig / ACL of both functions so the check compares against
-- facts, not the repo. Dry run in begin/rollback, apply via apply_migration (never db push), then verify the EFFECT: md5(prosrc) of both
-- functions equals this file's bodies; prosrc contains COALESCE(ev.new_issue_date, in each doc_counts arm; proconfig = {search_path=public};
-- provolatile 's'; EXECUTE via has_function_privilege for authenticated + service_role and not anon / PUBLIC.
-- BACKOUT: re-run the 20261107140000 bodies of both functions (with their comments and grants). That does NOT undo a month frozen in
-- between (the freeze skips marked months); correcting such a snapshot is a separate owner-approved repair.

-- ---------------------------------------------------------------------------
-- (a) doc201_expired_counts_asof
-- ---------------------------------------------------------------------------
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
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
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

-- ---------------------------------------------------------------------------
-- (b) doc201_expired_backlog_by_detachment
-- ---------------------------------------------------------------------------
-- Output columns are det_id / prev_count / current_count (see 20260825090000: an output parameter named detachment_id
-- would make every inner e.detachment_id ambiguous).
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
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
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
