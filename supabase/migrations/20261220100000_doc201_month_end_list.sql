-- 201: the month-end freeze also saves the exact list of outstanding documents (#2048; spec docs/superpowers/specs/2026-11-17-doc201-month-end-list-design.md,
-- plan docs/superpowers/plans/2026-11-17-doc201-month-end-list.md rev 4).
--
-- WHY. The Monthly history table (Overview) shows how many documents were expired at each past month-end, but only as totals. Nobody can open a month and see WHICH
-- guards and documents made up a number, and once guards renew or leave it cannot be rebuilt. From November 2026 the nightly freeze keeps the list, in the same
-- transaction as the totals, and proves it adds up to them. November freezes on 2026-12-01 00:20 PHT (2026-11-30 16:20Z): this file must be live on prod before then.
--
-- WHAT.
--   (a) doc201_expired_history_items: one row per outstanding document per frozen month (no FK to employees / detachments: history survives a delete).
--   (b) doc201_expired_history_months + detail_status / detail_count / detail_rebuilt_at / detail_rebuilt_by (NULL = frozen before this feature, Jan-Oct 2026; a month from
--       2026-11 left NULL, by a late apply or a freeze while rolled back, shows as 'list not saved' with a Rebuild button that fails while rolled back and works again once rolled forward).
--   (c) RLS (admin tier, or a supervisor of the row's detachment through user_id OR linked_user_ids; NULL detachment = admin tier only) and grants (SELECT only).
--   (d) doc201_expired_items_asof(cutoff, detachment): the row-level twin of doc201_expired_counts_asof. Its five shared CTEs are the counts function's, byte for byte
--       (pinned by lib/doc201/__tests__/month-end-list-body-parity.test.ts); the two row arms keep the counts arms' WHERE predicates. doc201_month_end_list(...): the
--       page's one read (saved columns + today's live status, filters, paging), SECURITY INVOKER so the RLS above applies.
--   (e) doc201_freeze_expired_history: CREATE OR REPLACE, same signature, SECURITY DEFINER, search_path, advisory lock, grants; the marker and counts inserts are
--       byte for byte the 20261015120000 ones. New: for a month from 2026-11 on, a SHARE lock on the seven tables the counts read (+ detachments) so the counts insert
--       and the items insert see ONE committed state (taken only on a night with such a month to freeze, writer order, yield-and-retry so a user's write is never killed
--       by a deadlock), the items insert + check against the month's snapshot rows (retried once), the detail status, and the run result (cron_run_results, as
--       cron_return_due_borrowed does). doc201_expired_counts_asof is NOT redefined.
--   (f) doc201_rebuild_expired_items(month, actor): the guarded repair of an 'unavailable' month (no table locks; busy when the freeze holds the advisory lock).
--   (g) postconditions.
-- Months before 2026-11 freeze counts exactly as before: no items, detail_status NULL, no lock.
--
-- FAILURE RULES. A mismatch (after one retry), a raise in the items step (OTHERS or query_canceled) or a lock never obtained (10 attempts of 500 ms) keeps the counts
-- and the marker, leaves the month 'unavailable' with no items, and writes the run result with errors > 0 and first_sqlstate DL001 (items) / DL002 (lock). Cron Health
-- alerts the same night; the Overview offers the repair.
--
-- RELEASE: the owner's explicit go is needed before this reaches prod (it replaces the live nightly job's body). Before applying, read prod's md5(prosrc) / proconfig /
-- ACL / proowner of doc201_expired_counts_asof and doc201_freeze_expired_history (the counts md5 must be f3bc62d9e13ee9e6fc8cf3828bb17a26; the freeze must be the
-- 20261015120000 body), and the pg_cron role's statement_timeout. Dry run in begin/rollback, apply via apply_migration (never db push), then verify the EFFECT in a
-- rolled-back probe (items grouped = counts for 2026-11-01 on prod data; EXPLAIN ANALYZE of both; grants; RLS). Dress rehearsal at a quiet hour with the owner's go:
-- begin; select doc201_freeze_expired_history(DATE '2026-12-01'); select detail_status, detail_count from doc201_expired_history_months where month = '2026-11-01'; rollback;
-- (must be 'complete'; total hold <= 5 s).
-- BACKOUT: docs/runbooks/2026-11-27-doc201-month-end-list-rollback.sql (hand-run: the 20261015120000 freeze body and comment back, repair and helper dropped; the table
-- and the columns stay, a month already frozen keeps its list).
--
-- replay-ok: the closing postconditions read pg_catalog entries of objects this same file creates, plus the md5 of doc201_expired_counts_asof, which an earlier migration
-- (20261108140200) creates; a from-zero replay therefore passes.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- (a) the saved list
-- ---------------------------------------------------------------------------
CREATE TABLE public.doc201_expired_history_items (
  month              date    NOT NULL REFERENCES public.doc201_expired_history_months(month) ON DELETE CASCADE,
  employee_id        uuid    NOT NULL,
  guard_name         text    NOT NULL,
  employee_no        text,
  detachment_id      uuid,
  detachment_name    text,
  doc_key            text    NOT NULL,
  record_id          uuid,
  outstanding_expiry date,
  proof              text    NOT NULL CHECK (proof IN ('expired_record', 'renewal_event')),
  event_id           uuid,
  pending_renewal    boolean NOT NULL DEFAULT false,
  CONSTRAINT doc201_expired_history_items_uq UNIQUE (month, employee_id, doc_key)
);

CREATE INDEX doc201_expired_history_items_month_det_idx
  ON public.doc201_expired_history_items (month, detachment_id);

COMMENT ON TABLE public.doc201_expired_history_items IS
  'The saved month-end list: one row per outstanding document (guard x doc type) of a frozen month, in the same transaction as the month''s counts and proven to add up to them per (detachment, doc key). employee_id and detachment_id have no FK on purpose: history survives a delete, guard_name / employee_no / detachment_name are as of the freeze (guard_name is coalesce(full_name, '''')). proof: expired_record = the current record or licence column was already past its expiry; renewal_event = a renewal or manual-edit event proves it had lapsed at the cutoff (outstanding_expiry = that event''s old_expiry, event_id = the newest qualifying event). pending_renewal = a renewal awaited verification at freeze time. Written only by doc201_freeze_expired_history() / doc201_rebuild_expired_items().';

-- ---------------------------------------------------------------------------
-- (b) the month marker's list status
-- ---------------------------------------------------------------------------
ALTER TABLE public.doc201_expired_history_months
  ADD COLUMN detail_status      text        CHECK (detail_status IN ('complete', 'unavailable')),
  ADD COLUMN detail_count       integer,
  ADD COLUMN detail_rebuilt_at  timestamptz,
  ADD COLUMN detail_rebuilt_by  uuid;

COMMENT ON COLUMN public.doc201_expired_history_months.detail_status IS
  'NULL = frozen before the month-end list existed (Jan-Oct 2026). A month from 2026-11 left NULL (applied late, or frozen while the feature was rolled back) shows as list not saved with a Rebuild button; the button fails while rolled back (the repair function is dropped) and works again once rolled forward. complete = doc201_expired_history_items holds the month''s list and it adds up to the snapshots. unavailable = the list could not be saved (the counts are safe); doc201_rebuild_expired_items() can repair it.';
COMMENT ON COLUMN public.doc201_expired_history_months.detail_count IS
  'The sum of the month''s snapshot counts when detail_status = complete (the number of list rows).';
COMMENT ON COLUMN public.doc201_expired_history_months.detail_rebuilt_at IS
  'Set only by doc201_rebuild_expired_items(): when an unavailable month''s list was rebuilt.';
COMMENT ON COLUMN public.doc201_expired_history_months.detail_rebuilt_by IS
  'Set only by doc201_rebuild_expired_items(): the admin who ran the rebuild (profiles.id, no FK).';

-- ---------------------------------------------------------------------------
-- (c) RLS + grants: read-only; admin tier, or a supervisor of the row's detachment
-- ---------------------------------------------------------------------------
ALTER TABLE public.doc201_expired_history_items ENABLE ROW LEVEL SECURITY;

-- The supervisor arm is the shape of "gmv: read scoped" (20261214100000): the supervisor role AND a detachment_supervisors row of this detachment held by an employee
-- whose user_id OR linked_user_ids is the caller. A NULL detachment matches no supervisor row: admin tier only.
CREATE POLICY doc201_expired_history_items_read ON public.doc201_expired_history_items
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      (SELECT public.is_admin_tier())
      OR (
        (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['supervisor'::text])
        AND EXISTS (
          SELECT 1
          FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id)))
          WHERE ds.detachment_id = doc201_expired_history_items.detachment_id
            AND (e.user_id = ( SELECT auth.uid() AS uid) OR ( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))
        )
      )
    )
  );

REVOKE ALL ON public.doc201_expired_history_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.doc201_expired_history_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_expired_history_items TO service_role;

-- ---------------------------------------------------------------------------
-- (d) the row-level as-of function
-- ---------------------------------------------------------------------------
-- The WITH ... scope CTEs are doc201_expired_counts_asof's (20261108140200 (a)) byte for byte. doc_rows / lesc_rows keep the WHERE predicates of doc_counts / lesc_counts
-- and drop the GROUP BY; the LEFT JOIN LATERAL picks the newest qualifying renewal event (created_at, id). Output columns det_id / detachment_name (not detachment_id):
-- an output parameter named detachment_id would make an inner e.detachment_id ambiguous (20260825090000).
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

-- The page's read: the saved columns of one month plus today's live status per row, in ONE call (filters, paging and the Today filter happen here, before limit/offset).
-- SECURITY INVOKER: the items RLS above decides which rows the caller sees; today's employees / records are read as the caller too (active users read employees,
-- active supervisors read document records), so a supervisor sees 'deleted' only for a guard whose employees row is really gone.
-- today_kind (same order as lib/doc201/month-end-list.ts todayStatus): deleted (no employees row) > left (terminal status) > pending (a renewal awaits verification now)
-- > renewed (the current expiry is after the saved outstanding_expiry AND not before p_today) > outstanding. LESC reads employees.license_expiry_date and the
-- security_license record's pending renewal. today_valid_to is set only for renewed. today_det_id / today_det_name = where the guard is now (NULL when deleted).
CREATE OR REPLACE FUNCTION public.doc201_month_end_list(
  p_month date,
  p_today date,
  p_docs text[] DEFAULT NULL,
  p_detachment_id uuid DEFAULT NULL,
  p_q text DEFAULT NULL,
  p_today_filter text DEFAULT 'all',
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0
)
RETURNS TABLE(
  employee_id uuid, guard_name text, employee_no text, detachment_id uuid, detachment_name text, doc_key text,
  record_id uuid, outstanding_expiry date, proof text, event_id uuid, pending_renewal boolean,
  today_kind text, today_valid_to date, today_det_id uuid, today_det_name text, total_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'doc201_month_end_list: p_today is required' USING ERRCODE = '22023';
  END IF;
  IF p_today_filter IS NULL OR p_today_filter NOT IN ('all', 'outstanding') THEN
    RAISE EXCEPTION 'doc201_month_end_list: p_today_filter must be all or outstanding' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH base AS (
    SELECT i.employee_id, i.guard_name, i.employee_no, i.detachment_id, i.detachment_name, i.doc_key, i.record_id,
           i.outstanding_expiry, i.proof, i.event_id, i.pending_renewal,
           CASE
             WHEN e.id IS NULL THEN 'deleted'
             WHEN e.status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') THEN 'left'
             WHEN cur.pending IS TRUE THEN 'pending'
             WHEN (CASE WHEN i.doc_key = 'lesc' THEN e.license_expiry_date ELSE cur.rec_expiry END) >= p_today
              AND (i.outstanding_expiry IS NULL
                   OR (CASE WHEN i.doc_key = 'lesc' THEN e.license_expiry_date ELSE cur.rec_expiry END) > i.outstanding_expiry) THEN 'renewed'
             ELSE 'outstanding'
           END AS today_kind,
           e.license_expiry_date AS lesc_expiry,
           cur.rec_expiry AS rec_expiry,
           e.detachment_id AS now_det_id,
           td.name AS now_det_name
    FROM public.doc201_expired_history_items i
    LEFT JOIN public.employees e ON e.id = i.employee_id
    LEFT JOIN public.detachments td ON td.id = e.detachment_id
    LEFT JOIN LATERAL (
      SELECT r.expiry_date AS rec_expiry, (r.pending_renewal_id IS NOT NULL) AS pending
      FROM public.employee_document_records r
      JOIN public.document_types dt ON dt.id = r.document_type_id
      WHERE r.employee_id = i.employee_id
        AND dt.key = CASE WHEN i.doc_key = 'lesc' THEN 'security_license' ELSE i.doc_key END
      LIMIT 1
    ) cur ON true
    WHERE i.month = p_month
      AND (p_docs IS NULL OR i.doc_key = ANY (p_docs))
      AND (p_detachment_id IS NULL OR i.detachment_id = p_detachment_id)
      AND (nullif(btrim(p_q), '') IS NULL
           OR strpos(lower(i.guard_name), lower(btrim(p_q))) > 0
           OR strpos(lower(coalesce(i.employee_no, '')), lower(btrim(p_q))) > 0)
  )
  SELECT b.employee_id, b.guard_name, b.employee_no, b.detachment_id, b.detachment_name, b.doc_key, b.record_id,
         b.outstanding_expiry, b.proof, b.event_id, b.pending_renewal,
         b.today_kind,
         CASE WHEN b.today_kind = 'renewed' THEN (CASE WHEN b.doc_key = 'lesc' THEN b.lesc_expiry ELSE b.rec_expiry END) END,
         b.now_det_id, b.now_det_name,
         count(*) OVER ()
  FROM base b
  WHERE p_today_filter = 'all' OR b.today_kind = 'outstanding'
  ORDER BY b.detachment_name NULLS LAST, b.guard_name, b.employee_id, b.doc_key
  LIMIT least(greatest(coalesce(p_limit, 10), 1), 1000)
  OFFSET greatest(coalesce(p_offset, 0), 0);
END
$$;

COMMENT ON FUNCTION public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer) IS
  'The month-end list page read: the saved rows of p_month (RLS of doc201_expired_history_items applies) filtered by doc keys / detachment / guard-name-or-number search, each with today''s live status (today_kind deleted | left | pending | renewed | outstanding, as of p_today), ordered detachment_name NULLS LAST, guard_name, employee_id, doc_key. p_today_filter = outstanding keeps only today_kind outstanding BEFORE limit / offset; total_count = count(*) OVER () of the filtered set (it is absent on an empty page); p_limit is clamped to 1..1000.';

REVOKE ALL ON FUNCTION public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- (e) the freeze
-- ---------------------------------------------------------------------------
-- The helper both the freeze and the repair call: (re)writes the month's items from the as-of function at p_cutoff and returns true iff their (coalesce(detachment, zero
-- uuid), doc_key) grouping equals the month's snapshot rows in BOTH directions (same key set, same numbers); otherwise it deletes the items again and returns false.
-- SECURITY INVOKER and closed to every role but the owner: it runs inside the two DEFINER callers.
CREATE OR REPLACE FUNCTION public.doc201_month_items_write(p_month date, p_cutoff date)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_match boolean;
BEGIN
  DELETE FROM public.doc201_expired_history_items WHERE month = p_month;

  INSERT INTO public.doc201_expired_history_items
    (month, employee_id, guard_name, employee_no, detachment_id, detachment_name, doc_key, record_id, outstanding_expiry, proof, event_id, pending_renewal)
  SELECT p_month, i.employee_id, i.guard_name, i.employee_no, i.det_id, i.detachment_name, i.doc_key, i.record_id, i.outstanding_expiry, i.proof, i.event_id, i.pending_renewal
  FROM public.doc201_expired_items_asof(p_cutoff) i;

  SELECT NOT EXISTS (
    SELECT 1
    FROM (SELECT coalesce(x.detachment_id, '00000000-0000-0000-0000-000000000000'::uuid) AS det, x.doc_key AS k, count(*) AS n
            FROM public.doc201_expired_history_items x WHERE x.month = p_month GROUP BY 1, 2) it
    FULL JOIN (SELECT coalesce(s.detachment_id, '00000000-0000-0000-0000-000000000000'::uuid) AS det, s.doc_key AS k, s.expired_count::bigint AS n
                 FROM public.doc201_expired_history_snapshots s WHERE s.month = p_month) sn
      ON sn.det = it.det AND sn.k = it.k
    WHERE it.n IS DISTINCT FROM sn.n
  ) INTO v_match;

  IF NOT v_match THEN
    DELETE FROM public.doc201_expired_history_items WHERE month = p_month;
    RETURN false;
  END IF;
  RETURN true;
END
$$;

COMMENT ON FUNCTION public.doc201_month_items_write(date, date) IS
  'Private helper of doc201_freeze_expired_history / doc201_rebuild_expired_items: writes the month''s items from doc201_expired_items_asof(p_cutoff) and returns true iff they group to exactly the month''s snapshot rows (both directions); otherwise deletes them and returns false. Executable by its owner only.';

REVOKE ALL ON FUNCTION public.doc201_month_items_write(date, date) FROM PUBLIC, anon, authenticated, service_role;

-- Idempotent and append-only: a month that has a marker is never touched again.
-- The advisory lock stops two runs interleaving (the nightly job vs a manual run).
-- #2048: from 2026-11 on, a month also gets its list. When such a month is to be frozen, the seven tables the counts read (+ detachments) are locked IN SHARE MODE
-- (writer order, yield-and-retry) so the counts insert and the items insert read one committed state; a lock never obtained leaves the month's list unavailable (DL002).
CREATE OR REPLACE FUNCTION public.doc201_freeze_expired_history(
  p_today date DEFAULT ((now() AT TIME ZONE 'Asia/Manila')::date)
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month   date;
  v_next    date;
  v_method  text;
  v_added   integer;
  v_frozen  integer := 0;
  v_errors      integer := 0;
  v_first_state text;
  v_need_detail boolean;
  v_locked      boolean := false;
  v_attempt     integer;
  v_lt          text := current_setting('lock_timeout');
  v_ok          boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));

  -- One source snapshot for the counts AND the items (only when a month from 2026-11 is still to be frozen: other nights take no table lock). SHARE blocks every
  -- concurrent write, so each READ COMMITTED statement below sees the same committed data. Writer order (employees -> episodes via tr_employees_episode_lifecycle;
  -- records / licence column -> events). Ordering alone cannot rule out every cycle (tr_episodes_sync_array writes employees from episodes), so the freeze always
  -- yields: each attempt is its own sub-block with a 500 ms lock_timeout (below the 1 s deadlock_timeout, so the freeze, never the user's write, gives way); an
  -- aborted sub-block releases its partial locks. Up to 10 attempts, 1 s apart; the locks of the successful attempt are held to commit.
  SELECT EXISTS (
    SELECT 1
    FROM generate_series(
           '2026-11-01'::timestamp,
           date_trunc('month', p_today::timestamp) - interval '1 month',
           interval '1 month') gs
    WHERE NOT EXISTS (
      SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = gs::date
    )
  ) INTO v_need_detail;

  IF v_need_detail THEN
    FOR v_attempt IN 1..10 LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '500ms', true);
        LOCK TABLE public.employees, public.employee_document_records, public.detachments, public.employee_employment_episodes,
                   public.employees_status_audit, public.employee_document_events, public.document_types IN SHARE MODE;
        v_locked := true;
      EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
        v_locked := false;
      END;
      EXIT WHEN v_locked;
      IF v_attempt < 10 THEN
        PERFORM pg_sleep(1);
      END IF;
    END LOOP;
    -- a successful sub-block does NOT undo a transaction-local set_config (an aborted one does): put the caller's value back
    PERFORM set_config('lock_timeout', v_lt, true);
  END IF;

  FOR v_month IN
    SELECT gs::date
    FROM generate_series(
           '2026-01-01'::timestamp,
           date_trunc('month', p_today::timestamp) - interval '1 month',
           interval '1 month') gs
    WHERE NOT EXISTS (
      SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = gs::date
    )
    ORDER BY 1
  LOOP
    v_next := (v_month + interval '1 month')::date;
    v_method := CASE WHEN p_today < v_next + 3 THEN 'month-end' ELSE 'catch-up' END;

    INSERT INTO public.doc201_expired_history_months (month, method)
    VALUES (v_month, v_method)
    ON CONFLICT (month) DO NOTHING;
    GET DIAGNOSTICS v_added = ROW_COUNT;
    CONTINUE WHEN v_added = 0;

    INSERT INTO public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count)
    SELECT v_month, a.det_id, a.doc_key, a.expired_count::integer
    FROM public.doc201_expired_counts_asof(v_next) a
    WHERE a.expired_count > 0;

    v_frozen := v_frozen + 1;

    -- The month list (#2048): only from 2026-11 on (earlier catch-up months freeze counts exactly as before: no items, detail_status NULL). It never rolls back the
    -- counts or the marker: a failure leaves the month 'unavailable' (repairable) and is counted for the run result.
    IF v_month >= DATE '2026-11-01' THEN
      IF NOT v_locked THEN
        UPDATE public.doc201_expired_history_months SET detail_status = 'unavailable', detail_count = NULL WHERE month = v_month;
        IF v_errors = 0 THEN v_first_state := 'DL002'; END IF;
        v_errors := v_errors + 1;
        RAISE WARNING 'doc201_freeze_expired_history: a month list was not saved (the source tables stayed locked)';
      ELSE
        BEGIN
          v_ok := public.doc201_month_items_write(v_month, v_next);
          IF NOT v_ok THEN
            v_ok := public.doc201_month_items_write(v_month, v_next);   -- retried once before the month is declared unavailable
          END IF;
          IF v_ok THEN
            UPDATE public.doc201_expired_history_months
               SET detail_status = 'complete',
                   detail_count = (SELECT coalesce(sum(s.expired_count), 0)::integer FROM public.doc201_expired_history_snapshots s WHERE s.month = v_month)
             WHERE month = v_month;
          ELSE
            UPDATE public.doc201_expired_history_months SET detail_status = 'unavailable', detail_count = NULL WHERE month = v_month;
            IF v_errors = 0 THEN v_first_state := 'DL001'; END IF;
            v_errors := v_errors + 1;
            RAISE WARNING 'doc201_freeze_expired_history: a month list did not match the saved counts and was not kept';
          END IF;
        EXCEPTION WHEN OTHERS OR query_canceled THEN
          -- the items subtransaction has rolled back: the counts and the marker are untouched; write the state here (constant text only, h14)
          DELETE FROM public.doc201_expired_history_items WHERE month = v_month;
          UPDATE public.doc201_expired_history_months SET detail_status = 'unavailable', detail_count = NULL WHERE month = v_month;
          IF v_errors = 0 THEN v_first_state := 'DL001'; END IF;
          v_errors := v_errors + 1;
          RAISE WARNING 'doc201_freeze_expired_history: a month list could not be saved (SQLSTATE %)', SQLSTATE;
        END;
      END IF;
    END IF;
  END LOOP;

  -- The run's result, copied from cron_return_due_borrowed (20261201120000): three sub-blocks that never raise, so a run-result failure cannot roll back the counts.
  -- The seven SHARE locks are still held, so the cron_run_results LOCK below waits at most 5 s (restored after).
  PERFORM set_config('lock_timeout', '5s', true);

  -- BEFORE the upsert below overwrites it, keep the CURRENT cron_run_results row of this job in cron_run_result_history (ON CONFLICT DO NOTHING). LOCK TABLE first, as
  -- in cron_return_due_borrowed: a plain read cannot see the row of a call that has upserted but not committed.
  BEGIN
    LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;
    INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    SELECT r.job_name, r.run_started_at, r.run_finished_at, r.returned, r.skipped, r.errors, r.first_sqlstate, r.updated_at
      FROM public.cron_run_results r WHERE r.job_name = 'doc201-freeze-expired-history'
    ON CONFLICT (job_name, run_started_at) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'doc201_freeze_expired_history: the previous run result could not be kept in the history';
  END;

  -- The run's own result, written ALWAYS (errors or not) where Cron Health reads it, in its own sub-block that never raises.
  BEGIN
    INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('doc201-freeze-expired-history', now(), clock_timestamp(), v_frozen, 0, v_errors, v_first_state, now())
    ON CONFLICT (job_name) DO UPDATE
      SET run_started_at = EXCLUDED.run_started_at, run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'doc201_freeze_expired_history: the run result could not be written';
  END;

  -- The same run, kept PER RUN in cron_run_result_history; its own sub-block (a failure here never loses the row above, and the other way round).
  BEGIN
    INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('doc201-freeze-expired-history', now(), clock_timestamp(), v_frozen, 0, v_errors, v_first_state, now())
    ON CONFLICT (job_name, run_started_at) DO UPDATE
      SET run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
    -- retention: this job's rows older than 35 days, in a nested sub-block so a failed trim never loses the row just written
    BEGIN
      DELETE FROM public.cron_run_result_history WHERE job_name = 'doc201-freeze-expired-history' AND run_started_at < now() - interval '35 days';
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'doc201_freeze_expired_history: old run history could not be trimmed';
    END;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'doc201_freeze_expired_history: the run history could not be written';
  END;

  PERFORM set_config('lock_timeout', v_lt, true);

  RETURN v_frozen;
END
$$;

COMMENT ON FUNCTION public.doc201_freeze_expired_history(date) IS
  'Freezes every closed month from 2026-01 up to the month before p_today that has no marker row: writes the marker and the non-zero as-of counts. Idempotent, never rewrites a frozen month, returns the number of months frozen. Scheduled nightly as doc201-freeze-expired-history. #2048: a month from 2026-11 on also gets its list (doc201_expired_history_items) in the same transaction, under a SHARE lock on the tables the counts read (yield-and-retry), checked against the saved counts (retried once); a month whose list cannot be saved keeps its counts and is marked detail_status unavailable (DL001 mismatch or error, DL002 lock never obtained). Every run writes its result to cron_run_results / cron_run_result_history (job doc201-freeze-expired-history).';

REVOKE ALL ON FUNCTION public.doc201_freeze_expired_history(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_freeze_expired_history(date) TO service_role;

-- ---------------------------------------------------------------------------
-- (f) the repair
-- ---------------------------------------------------------------------------
-- Takes NO table lock: it is one INSERT ... SELECT (one statement = one snapshot) checked against the FROZEN snapshot rows, which only advisory-lock holders write. It
-- takes the freeze's advisory lock without waiting: 'busy' (nothing changed) while the freeze runs. Returns 'rebuilt', 'not_unavailable', 'still_mismatch' or 'busy'.
-- A raise in the rebuild leaves the month unavailable and answers 'still_mismatch'.
CREATE OR REPLACE FUNCTION public.doc201_rebuild_expired_items(p_month date, p_actor uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
  v_ok     boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('doc201_freeze_expired_history')) THEN
    RETURN 'busy';
  END IF;

  SELECT m.detail_status INTO v_status FROM public.doc201_expired_history_months m WHERE m.month = p_month;
  -- A marker from 2026-11 on with no list status was frozen by the previous freeze body (this migration reached prod after the 2026-11-30 run, or the
  -- rollback runbook ran and a later month was frozen): it has no list either, so it is repairable like an unavailable one. Earlier months stay refused.
  IF NOT FOUND OR (v_status IS DISTINCT FROM 'unavailable' AND NOT (v_status IS NULL AND p_month >= DATE '2026-11-01')) THEN
    RETURN 'not_unavailable';
  END IF;

  BEGIN
    v_ok := public.doc201_month_items_write(p_month, (p_month + interval '1 month')::date);
  EXCEPTION WHEN OTHERS OR query_canceled THEN
    RAISE WARNING 'doc201_rebuild_expired_items: the rebuild raised (SQLSTATE %)', SQLSTATE;
    RETURN 'still_mismatch';
  END;
  IF NOT v_ok THEN
    RETURN 'still_mismatch';
  END IF;

  UPDATE public.doc201_expired_history_months
     SET detail_status = 'complete',
         detail_count = (SELECT coalesce(sum(s.expired_count), 0)::integer FROM public.doc201_expired_history_snapshots s WHERE s.month = p_month),
         detail_rebuilt_at = now(),
         detail_rebuilt_by = p_actor
   WHERE month = p_month;
  RETURN 'rebuilt';
END
$$;

COMMENT ON FUNCTION public.doc201_rebuild_expired_items(date, uuid) IS
  'Repair of an unavailable month list (#2048; also a month from 2026-11 on whose marker has no list status, frozen by the previous freeze body): rebuilds the items at the month''s original cutoff and keeps them ONLY if they group to exactly the frozen counts; then detail_status = complete, detail_count, detail_rebuilt_at / detail_rebuilt_by = p_actor. Never touches the counts, the marker or a complete month. Takes no table lock, only the freeze''s advisory lock without waiting. Returns rebuilt | not_unavailable | still_mismatch | busy. service_role only (the server action checks the admin section edit right).';

REVOKE ALL ON FUNCTION public.doc201_rebuild_expired_items(date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_rebuild_expired_items(date, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- (g) postconditions: the effect, not the ledger
-- ---------------------------------------------------------------------------
DO $verify_month_end_list$
DECLARE
  problems text[] := ARRAY[]::text[];
  f record;
BEGIN
  -- the counts function is the 20261108140200 body, untouched
  IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure) <> 'f3bc62d9e13ee9e6fc8cf3828bb17a26' THEN
    problems := problems || 'doc201_expired_counts_asof is not the 20261108140200 body'::text;
  END IF;

  -- the freeze: the new body, same attributes
  IF (SELECT position('doc201_month_items_write' IN p.prosrc) FROM pg_proc p WHERE p.oid = 'public.doc201_freeze_expired_history(date)'::regprocedure) = 0 THEN
    problems := problems || 'the freeze does not call doc201_month_items_write'::text;
  END IF;
  FOR f IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig, p.prorettype::regtype AS rt
             FROM pg_proc p WHERE p.oid IN ('public.doc201_freeze_expired_history(date)'::regprocedure, 'public.doc201_rebuild_expired_items(date, uuid)'::regprocedure)
  LOOP
    IF f.prosecdef IS NOT TRUE THEN problems := problems || format('%s is not SECURITY DEFINER', f.sig); END IF;
    IF f.proconfig IS DISTINCT FROM ARRAY['search_path=public'] THEN problems := problems || format('%s search_path is not pinned to public', f.sig); END IF;
  END LOOP;
  IF (SELECT p.prorettype::regtype FROM pg_proc p WHERE p.oid = 'public.doc201_freeze_expired_history(date)'::regprocedure) <> 'integer'::regtype THEN
    problems := problems || 'the freeze does not return integer'::text;
  END IF;

  -- function ACLs: service_role only (the helper: nobody but the owner); the list read: signed-in callers, never anon
  IF has_function_privilege('anon', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_freeze_expired_history(date)', 'EXECUTE') THEN
    problems := problems || 'the freeze ACL is not service_role only'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_rebuild_expired_items(date, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_rebuild_expired_items(date, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_rebuild_expired_items(date, uuid)', 'EXECUTE') THEN
    problems := problems || 'the repair ACL is not service_role only'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_expired_items_asof(date, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_expired_items_asof(date, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_expired_items_asof(date, uuid)', 'EXECUTE') THEN
    problems := problems || 'the items function ACL is not service_role only'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_month_items_write(date, date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_month_items_write(date, date)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.doc201_month_items_write(date, date)', 'EXECUTE') THEN
    problems := problems || 'the helper is executable by a role other than its owner'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer)', 'EXECUTE') THEN
    problems := problems || 'the list read ACL is not authenticated + service_role'::text;
  END IF;

  -- the table: RLS on, the one read policy, SELECT-only for signed-in sessions, nothing for anon
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.doc201_expired_history_items'::regclass) THEN
    problems := problems || 'RLS is not enabled on doc201_expired_history_items'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p
                  WHERE p.schemaname = 'public' AND p.tablename = 'doc201_expired_history_items' AND p.policyname = 'doc201_expired_history_items_read'
                    AND p.cmd = 'SELECT' AND p.roles = '{authenticated}' AND p.qual LIKE '%is_admin_tier%' AND p.qual LIKE '%linked_user_ids%') THEN
    problems := problems || 'the read policy is missing or not the expected one'::text;
  END IF;
  IF (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'doc201_expired_history_items') <> 1 THEN
    problems := problems || 'doc201_expired_history_items has a policy besides the read policy'::text;
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.doc201_expired_history_items', 'SELECT')
     OR has_table_privilege('authenticated', 'public.doc201_expired_history_items', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_table_privilege('anon', 'public.doc201_expired_history_items', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     OR NOT has_table_privilege('service_role', 'public.doc201_expired_history_items', 'SELECT, INSERT, UPDATE, DELETE') THEN
    problems := problems || 'the table grants are not authenticated SELECT / service_role read-write / nothing for anon'::text;
  END IF;

  -- the marker columns
  IF (SELECT count(*) FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.table_name = 'doc201_expired_history_months'
         AND c.column_name IN ('detail_status', 'detail_count', 'detail_rebuilt_at', 'detail_rebuilt_by')) <> 4 THEN
    problems := problems || 'doc201_expired_history_months is missing a detail column'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'doc201_month_end_list postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_month_end_list$;
