-- 201 history: a hand edit that renews an EXPIRED document counts as a renewal in the expired-history reconstruction.
--
-- WHY. employee_document_records is current-state only, so a document that was expired at a past cutoff C and has been
-- renewed since is recognised from a renewal event. Two live functions accept only kind = 'renewed':
--   1. doc201_expired_counts_asof(p_cutoff, p_detachment_id) (20261015120000): the closed-but-unfrozen months of the
--      Expiring Files "Expired documents - monthly history" (doc201_expired_history and ..._by_detachment both call it)
--      AND the nightly doc201_freeze_expired_history, which writes the permanent snapshot.
--   2. doc201_expired_backlog_by_detachment(p_prev, p_today) (20260825090000, CTE latest_renewed): the weekly supervisor
--      backlog digest's "last week" count. It uses the same reconstruction on purpose (both cutoffs are measured the same
--      way), so it follows the same rule or the digest and the history disagree. It looked only at the LATEST renewal event
--      per document, so a later renewal of any kind displaced an earlier qualifying one (Codex review R1-B1, PR #1639).
-- Since #1611 a hand edit on the HR Documents tab writes kind = 'manual_edit' with old_expiry / new_expiry
-- (doc201_manual_record_write, 20261103120000). Such a row is ignored, so a document expired at C and fixed by hand
-- before the reconstruction runs is undercounted. Owner decision 2026-11-04 (#1622): a hand edit that moves an expired
-- document's expiry into the future counts as a renewal, same as an imported renewal.
--
-- DEFINITION. A "hand renewal" is an event row with
--   kind = 'manual_edit' AND old_expiry < D AND new_expiry >= D, where D = (created_at AT TIME ZONE 'Asia/Manila')::date
-- (the edit's Manila calendar day). old_expiry < D = the document was expired when edited (the live rule is
-- expiry_date < today); new_expiry >= D = after the edit it is no longer expired. NULL old / new (Added / Cleared by hand)
-- fail the comparisons and are excluded. Everything else a hand edit can be (typo fix on a still-valid document,
-- shortening, past -> past) is NOT a renewal, which also keeps a later correction from masking an earlier real renewal in
-- the backlog's former latest-event logic. Delete + re-add never qualifies: the writer emits (old, NULL) and (NULL, new).
-- The inferred issue date and every other condition stay exactly as for 'renewed'.
--
-- DELIBERATE ASYMMETRY. 'renewed' has no "expired when recorded" condition, so an import renewal recorded BEFORE the lapse
-- can still count at a later C (expires 11-20, renewed 11-15 to 2027-12-15, validity 12 -> inferred issue 2026-12-15,
-- C = 12-01: counted). The identical manual_edit row does NOT count (owner: an EXPIRED document's expiry). Parity of the
-- two kinds holds for post-lapse rows only.
--
-- THE CHANGE. CREATE OR REPLACE of both functions, each body copied from its current definition (a test pins the exact
-- differences: lib/doc201/__tests__/manual-edit-renewals-body-parity.test.ts).
--   asof     AND ev.kind = 'renewed'  ->  AND (ev.kind = 'renewed' OR <hand-renewal arm>)   (one predicate)
--   backlog  the latest_renewed DISTINCT ON CTE + LEFT JOIN are replaced by the SAME per-event EXISTS asof uses:
--            a record counts at p_prev when expiry_date < p_prev OR (p_prev < p_today AND some event with
--            old_expiry < p_prev, kind renewed OR hand renewal, new_expiry NOT NULL, and the EVENT's inferred issue
--            (new_expiry - validity) >= p_prev). The record's own inferred issue is NOT used: with 6-month validity,
--            cutoff 11-08, E1 renewed 01-01 -> 11-30 then E2 renewed 11-30 -> 2027-05-20, the record's issue (11-20) would
--            wrongly count a document that was valid on 11-08; E1's issue (05-30) correctly excludes it.
--            recs carries default_validity_months for this; the record-based inferred_issue column is gone.
--            Because DISTINCT ON is gone, the old_expiry IS NOT NULL ordering concern (a newer NULL-old row winning) is gone too.
-- BEHAVIOUR CHANGE (owner accepted R1-B1 in this PR, 2026-11-04): even for renewed-only history, a document renewed twice
-- now counts for the EARLIER lapse in the digest (as the history already did), where the latest-only body dropped it. The
-- digest's "last week" figure can therefore rise slightly. Delta is only for p_prev < p_today; today stays ground truth.
-- Same signatures, LANGUAGE sql STABLE, SECURITY INVOKER (backlog: default), SET search_path = public. Grants are restated unchanged.
-- RLS: employee_document_events_read is USING (true) for authenticated, so manual_edit rows are visible to every invoker
-- that sees renewed rows. No new function, table, grant or policy. Callers and return shapes are unchanged.
--
-- PROD FACTS (read-only, 2026-11-04): both prod bodies match the repo (md5(prosrc) asof b5250868a9501d258a1024aae35be46f,
-- backlog 20f9e96f57b526d5125d51d03985e14b; both STABLE, INVOKER, search_path=public; EXECUTE = postgres, authenticated,
-- service_role). 0 manual_edit rows. Jan..Oct 2026 are frozen and frozen months are never recomputed, so no historical
-- number moves: only November onward and the weekly digest are affected.
--
-- RELEASE: owner's explicit go needed before this reaches prod. Dry run in begin/rollback, apply via apply_migration
-- (never db push), then verify the EFFECT: the new md5(prosrc) of both functions, proconfig, prosecdef, provolatile and
-- proacl. The change is read-only and backward compatible, so it may land before or after the code that mirrors it
-- (lib/doc201/measured-flow*.ts).
-- BACKOUT: re-run the previous bodies from 20261015120000 (asof) and 20260825090000 (backlog). The functions write
-- nothing themselves, BUT the nightly doc201_freeze_expired_history persists the asof result into snapshots and never
-- revisits a marked month: restoring the bodies does not undo a month frozen in between. Correcting such a snapshot is a
-- separate owner decision.

-- ---------------------------------------------------------------------------
-- (a) as-of reconstruction: hand renewals prove an expired-then-renewed document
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
            AND (ev.new_expiry - make_interval(months => dt.default_validity_months))::date >= p_cutoff
        )
      )
    GROUP BY s.detachment_id, dt.key
  ),
  lesc_counts AS (
    SELECT s.detachment_id AS det, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    WHERE s.license_expiry_date IS NOT NULL
      AND s.license_expiry_date < p_cutoff
    GROUP BY s.detachment_id
  )
  SELECT u.det AS det_id, u.doc_key, u.n AS expired_count
  FROM (SELECT * FROM doc_counts UNION ALL SELECT * FROM lesc_counts) u
$$;

COMMENT ON FUNCTION public.doc201_expired_counts_asof(date, uuid) IS
  'Documents expired at the start of p_cutoff (Asia/Manila), per current detachment and doc key. Guards counted = employed on p_cutoff - 1 per employee_employment_episodes (rehires count in each stint; effective dates, not encode time); employees_status_audit only for guards with no episode or an undated exit (bulk-import placeholder or no end date). Pending-renewal docs counted, any renewal event proves an expired-then-renewed doc: a kind=renewed event, or a hand edit (kind=manual_edit) that moved an expired expiry into the future (old_expiry < the edit''s Manila day <= new_expiry). Used for closed months not yet frozen and by the nightly freeze.';

REVOKE ALL ON FUNCTION public.doc201_expired_counts_asof(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_counts_asof(date, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- (b) weekly backlog digest: same rule for the "last week" cutoff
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
           AND (ev.new_expiry - make_interval(months => r.default_validity_months))::date >= c.cutoff
       ))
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

COMMENT ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) IS
  'Expired 201 backlog for every detachment at two cutoffs (p_prev, p_today) in one call, both measured by the same method as doc201_expired_counts_asof. A record also counts as expired at p_prev when ANY renewal event (kind=renewed, or a hand edit kind=manual_edit that moved an expired expiry into the future) proves the prior document had lapsed by then and the renewed one did not yet exist (the same per-event test as doc201_expired_counts_asof; a later renewal no longer displaces an earlier one). Used by the weekly supervisor backlog digest.';

REVOKE ALL ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) TO authenticated, service_role;
