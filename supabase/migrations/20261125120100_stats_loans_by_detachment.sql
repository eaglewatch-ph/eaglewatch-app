-- Loans by borrowing detachment in the statistics (#1906) and the exact link in place of the same-person-same-instant guess (#1908), M2 of the loan
-- follow-ups. Plan: docs/brainstorms/2026-11-13-loan-followups-plan.md (Codex + Fable reviewed). MUST FOLLOW 20261125120000 (M1: the column
-- guard_movement_reports.return_status_audit_id and its writers); the first block below refuses to run without it.
-- Predecessor (the LIVE latest body of compute_deployment_stats): 20261118120300_stats_loan_return_filed.sql; no other migration redefines it.
-- lib/deployment-stats/stats-return-now-body-parity.test.ts pins the body below = that one + EXACTLY the two hunks C10 and C11.
--
-- WHAT THIS FILE DOES (one transaction):
--   1. _deployment_stat_loan_day_counts(date): DROP + CREATE (its OUT columns change). Rows: the two 'total' rows as before (zeros from the zero floor
--      on) PLUS, per borrowing detachment, dim 'det:<borrowed_to_detachment_id>' ('det:none' for a loan with no destination) for a non-zero count; the
--      totals are exactly the sum of the detachment rows. STABLE, pinned search_path, service_role only (ACL re-asserted).
--   2. compute_deployment_stats(date) REPLACED, body = 20261118120300's verbatim except
--        C10 (section 1e hunk (d)): a borrowed -> on_duty flip is filed when a loan NAMES it (return_status_audit_id = a.id), replacing the instant +
--            actor inference (#1908). A return before M1 that the history fill could not link stays unfiled (documented, as 4b did).
--        C11 (section 1f): insert f.dim instead of the literal 'total'.
--      Every header line and SET is carried (h28, h33): SECURITY DEFINER, search_path = public, lock_timeout = '5s'; the per-day advisory lock and
--      every other hunk stay; the comment is extended; the ACL is re-asserted (service_role only).
--   3. _backfill_loan_figures(date, date) REPLACED: writes the new rows (it deletes the two keys' source = 'app' rows of the day, all dims, and re-inserts).
--   4. _recompute_status_change_unfiled(date) NEW (SECURITY DEFINER, search_path = public, lock_timeout = '5s', service_role only): under compute's per-day
--      advisory lock, deletes the day's status_change_unfiled source = 'app' rows and re-inserts them from the section 1e query (its text is pinned equal to
--      compute's by the parity test). It exists for step 5(b) and the rollback runbook; compute is never called for days outside the nightly window,
--      which would refill every other figure with today's rules.
--   5. the history: (a) rerun the loan-figure fill (earliest loan day -> yesterday Manila) through the new _backfill_loan_figures; (b) the classification
--      difference set (Codex P2-5): every borrowed -> on_duty audit row the OLD inference (same guard, changed_at = returned_at, changed_by NULL or =
--      returned_by) and the NEW link predicate classify differently; its PHT dates are printed (count + dates) and status_change_unfiled is recomputed
--      for those dates ONLY, through the helper. Expected empty on production (the dry run shows it): the M1 fill links every unambiguous pair.
--      Out of scope by design (R3-F1, R4-F2): a loan whose return restored the guard (Return now, or the nightly job: changed_by NULL) and that
--      was cancelled BEFORE M1 ran is never linked (the M1 fill and its guard only link review_status 'borrowed'; one cancelled after M1 is linked
--      and keeps its link; from M1 on linking is write-once at return time). On such a database this set holds those loans' return flips and the
--      dry-run NOTICE count equals their number. Production had 1 loan and 0 such rows when checked on 2026-11-14, so its set was empty, as
--      observed at apply time on 2026-11-13.
--   6. catalog-only postconditions: the effect, not the ledger.
--
-- APPLY (owner go for THIS migration, in chat, after M1): dry run first inside begin; ... rollback; (execute_sql); expect the NOTICEs (days filled and the
-- elapsed time, the difference set) and NOTE THE ELAPSED TIME; then ONE apply_migration. Effect checks (never the ledger): md5(pg_get_functiondef) of compute,
-- the helper, _backfill_loan_figures and _recompute_status_change_unfiled; proconfig of compute = {search_path=public, lock_timeout=5s}; has_function_privilege:
-- service_role true, anon / authenticated false for the four, no PUBLIC entry in proacl; the loan keys have det:% rows whose sums equal the total rows:
--   select day, metric_key, sum(value) filter (where dim = 'total') t, sum(value) filter (where dim <> 'total') d
--     from deployment_stat_daily where metric_key in ('loans_started','loans_returned') and source = 'app' group by 1, 2 having ... t <> d;
-- ORDER: the det:% rows reach production BEFORE the new app code, so every live reader must already sum dim = 'total' only (audited in the PR).
--
-- ROLLBACK: docs/runbooks/2026-11-25-loan-followups-rollback.sql (hand-run; restores the 20261118120300 bodies, deletes the det:% rows, reconciles
-- status_change_unfiled under the restored inference).
--
-- replay-ok: the two history DO blocks write nothing when no loan / no difference exists (a from-zero replay: NOTICE and RETURN); the opening and the
-- closing DO blocks read only pg_catalog entries.

-- ============================================================================================================
-- 0. M1 first
-- ============================================================================================================
DO $require_m1$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.guard_movement_reports'::regclass AND a.attname = 'return_status_audit_id' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'stats_loans_by_detachment: guard_movement_reports.return_status_audit_id is missing; apply 20261125120000 first' USING ERRCODE = '55000';
  END IF;
END
$require_m1$;

-- ============================================================================================================
-- 1. _deployment_stat_loan_day_counts(date): the two figures of one day, in total and per borrowing detachment
-- ============================================================================================================
-- The OUT columns change (a dim column is added), which CREATE OR REPLACE refuses: DROP + CREATE. The only callers are compute_deployment_stats and
-- _backfill_loan_figures, both replaced below (plpgsql bodies bind late, so no dependent object blocks the DROP; never CASCADE).
DROP FUNCTION IF EXISTS public._deployment_stat_loan_day_counts(date);
CREATE FUNCTION public._deployment_stat_loan_day_counts(p_date date)
RETURNS TABLE (metric_key text, dim text, value numeric)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH b AS (
    -- one bucket per loan: its borrowing detachment, det:none when the loan has no destination on record
    SELECT CASE WHEN borrowed_to_detachment_id IS NULL THEN 'det:none' ELSE 'det:' || borrowed_to_detachment_id::text END AS dim,
           count(*) FILTER (WHERE effective_date = p_date)::numeric AS n_started,
           count(*) FILTER (WHERE (returned_at AT TIME ZONE 'Asia/Manila')::date = p_date)::numeric AS n_returned
      FROM guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
       AND (effective_date = p_date OR (returned_at AT TIME ZONE 'Asia/Manila')::date = p_date)
     GROUP BY 1
  ), s AS (
    SELECT coalesce(sum(n_started), 0)::numeric AS n_started, coalesce(sum(n_returned), 0)::numeric AS n_returned FROM b
  )
  -- the two total rows: the sum of the detachment rows (each loan sits in one bucket); zeros from the zero floor on
  SELECT v.k, 'total'::text, v.n
    FROM s
   CROSS JOIN LATERAL (VALUES ('loans_started', s.n_started), ('loans_returned', s.n_returned)) AS v(k, n)
   WHERE p_date >= public._deployment_stat_zero_floor() OR s.n_started + s.n_returned > 0
  UNION ALL
  -- one row per borrowing detachment and key, only for a non-zero count
  SELECT v.k, b.dim, v.n
    FROM b
   CROSS JOIN LATERAL (VALUES ('loans_started', b.n_started), ('loans_returned', b.n_returned)) AS v(k, n)
   WHERE v.n > 0;
$$;

COMMENT ON FUNCTION public._deployment_stat_loan_day_counts(date) IS
  'The two loan figures of one PHT day for compute_deployment_stats section 1f and _backfill_loan_figures, as (metric_key, dim, value): loans_started (effective_date = the day) and loans_returned (returned_at falls on the day in Asia/Manila), over on_duty_borrowed loans with review_status borrowed. dim ''total'' = every loan (two rows from the zero floor on, zeros on a quiet day; before it rows only for a day with a loan or a return); dim ''det:<borrowed_to_detachment_id>'' / ''det:none'' (no destination on record) = the same figures per borrowing detachment, only for a non-zero count; the detachment rows add up to the total (#1906).';

REVOKE ALL ON FUNCTION public._deployment_stat_loan_day_counts(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_loan_day_counts(date) TO service_role;

-- ============================================================================================================
-- 2. compute_deployment_stats(date)
-- ============================================================================================================
-- Body = 20261118120300 section 2 verbatim except the hunks C10 and C11 named in lib/deployment-stats/stats-return-now-body-parity.test.ts.
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '5s'
AS $$
DECLARE
  v_rows          integer;
  -- First statistics day from which a quiet day writes zeros (D1); single source: _deployment_stat_zero_floor().
  c_zero_floor    constant date := public._deployment_stat_zero_floor();
  v_run_day       date;
  v_window_start  date;
  v_window_end    date;
  v_first_run_day date;
  v_awaiting      boolean;
  v_batch_events  integer;
  v_batch_returns integer;
  v_span_start    timestamptz;
  v_span_end      timestamptz;
  -- The day's events (deployment_stat_events_for_day), expanded ONCE per call (T6 perf): sections 1-1d read them six times, and
  -- every read re-ran the whole expansion. Each section reads them back with jsonb_to_recordset, naming the columns it uses with
  -- the helper's own types (text, uuid, date, integer and boolean round-trip through jsonb unchanged).
  v_day_events    jsonb;
BEGIN
  -- One recompute of a day at a time (20261111100100): the runner's per-day calls after an import and the nightly cron both
  -- delete-then-insert this day, and two at once would insert the same rows twice (23505). The wait is bounded by this
  -- function's lock_timeout (5 s): a recompute that cannot start fails and is redone by the next call, never hangs.
  PERFORM pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || p_date, 0));

  -- Idempotent recompute: only this day's app rows are replaced. Sheet and
  -- manual rows for the same day survive (source is part of the PK).
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  v_day_events := (SELECT coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb) FROM deployment_stat_events_for_day(p_date) e);

  ---------------------------------------------------------------------------
  -- 1. Movement events — counted on the day they HAPPENED (stat_day of
  --    deployment_stat_events_for_day, the day helper over the same expansion
  --    as v_deployment_stat_events: effective_date for applied movements,
  --    expected_return + 1 for awol_unverified, the roster sheet's exit date
  --    for sheet-only exits), and, for what the weekly roster import only
  --    reports as "this changed since last time", SPREAD over the days since
  --    the previous import (estimated; units / 10000 per event, a window sums
  --    to exactly 1). Until 2026-09-04 this block read employees_status_audit
  --    by changed_at — the day the status was TYPED — see the header of
  --    20260904110000_deployment_stats_event_day_key.sql.
  --    From the zero floor (2026-08-13) on a day with no events writes real
  --    zeros: the filing gap before it (27 Jul – 12 Aug 2026) stays "no data",
  --    so before the floor the block is still emitted only when the day has at
  --    least one event. EVERY aggregate is COALESCEd: `value` is NOT NULL, and
  --    an empty (or other-types-only) day must never produce a NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor
     OR jsonb_array_length(v_day_events) > 0 THEN
    -- 1a. Fixed scalar metrics — one count per event of the type, all event
    --     sources. The backout sub-dims need the status left behind, which
    --     only a filed movement carries: a sheet-only backout counts in
    --     'total' and in none of interview/ojt/other (the split can undercount
    --     the total, exactly like the suspension buckets). `estimated` is the
    --     part of each value that is spread from a weekly import (units / 10000).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    WITH ev AS (
      SELECT movement_type, prior_status, event_source, units, estimated
      FROM jsonb_to_recordset(v_day_events)
             AS e(movement_type text, prior_status text, event_source text, units integer, estimated boolean)
    ), c AS (
      SELECT
        COALESCE(sum(units) FILTER (WHERE movement_type = 'resigned'), 0)                       AS resigned,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'resigned' AND estimated), 0)         AS resigned_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'dismissed'), 0)                      AS dismissed,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'dismissed' AND estimated), 0)        AS dismissed_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_notice_sent'), 0)               AS awol_1st,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_notice_sent' AND estimated), 0) AS awol_1st_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_permanent'), 0)                 AS awol_4th,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_permanent' AND estimated), 0)   AS awol_4th_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'suspended'), 0)                      AS suspension,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'suspended' AND estimated), 0)        AS suspension_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'under_investigation'), 0)            AS under_inv,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'under_investigation' AND estimated), 0) AS under_inv_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'deceased'), 0)                       AS deceased,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'deceased' AND estimated), 0)         AS deceased_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_interview'), 0)                   AS bo_interview,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_interview' AND estimated), 0)     AS bo_interview_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_ojt'), 0)                         AS bo_ojt,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_ojt' AND estimated), 0)           AS bo_ojt_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND event_source = 'movement'
                                      AND prior_status IS DISTINCT FROM 'for_interview'
                                      AND prior_status IS DISTINCT FROM 'for_ojt'), 0)          AS bo_other,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND event_source = 'movement'
                                      AND prior_status IS DISTINCT FROM 'for_interview'
                                      AND prior_status IS DISTINCT FROM 'for_ojt' AND estimated), 0) AS bo_other_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'), 0)                        AS bo_total,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout' AND estimated), 0)          AS bo_total_e
      FROM ev
    )
    SELECT p_date, v.metric_key, v.dim, round(v.units / 10000.0, 4), round(v.units_e / 10000.0, 4), 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('resigned',            'total',     c.resigned,     c.resigned_e),
      ('dismissed',           'total',     c.dismissed,    c.dismissed_e),
      ('awol_notice',         '1st',       c.awol_1st,     c.awol_1st_e),
      ('awol_notice',         '4th',       c.awol_4th,     c.awol_4th_e),
      ('suspension',          'total',     c.suspension,   c.suspension_e),
      ('under_investigation', 'total',     c.under_inv,    c.under_inv_e),
      ('deceased',            'total',     c.deceased,     c.deceased_e),
      ('backout',             'interview', c.bo_interview, c.bo_interview_e),
      ('backout',             'ojt',       c.bo_ojt,       c.bo_ojt_e),
      ('backout',             'other',     c.bo_other,     c.bo_other_e),
      ('backout',             'total',     c.bo_total,     c.bo_total_e)
    ) AS v(metric_key, dim, units, units_e);

    -- 1b. movement_in — one dim per status left behind by a movement INTO
    --     duty (an assignment order or borrowing from a status that was not
    --     on duty; an AO for a guard already on duty is a transfer, not a
    --     movement in), plus the weekly import's returns to duty (estimated,
    --     event_source 'import': the guard's status went from an out-status
    --     back to on duty with no movement behind it). A sheet-only exit has
    --     no prior status. 'on duty' = ('on_duty','borrowed'), mirroring
    --     EMPLOYEE_ON_DUTY_COUNTED_STATUSES in lib/employee-statuses.ts.
    --     The ()-grouping set is a total row even on an empty day (= 0).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT p_date, 'movement_in',
           CASE WHEN GROUPING(prior_status) = 1 THEN 'total' ELSE prior_status END,
           round(COALESCE(sum(units), 0) / 10000.0, 4),
           round(COALESCE(sum(units) FILTER (WHERE estimated), 0) / 10000.0, 4),
           'app'
    FROM jsonb_to_recordset(v_day_events)
           AS e(stat_day date, event_source text, prior_status text, target_status text, units integer, estimated boolean)
    WHERE stat_day = p_date
      AND event_source IN ('movement', 'import')
      AND target_status IN ('on_duty', 'borrowed')
      AND prior_status NOT IN ('on_duty', 'borrowed')
      AND prior_status IS NOT NULL
    GROUP BY GROUPING SETS ((prior_status), ());

    -- 1c. movement_out — one dim per status a movement OUT of duty moved the
    --     guard to (the movement type itself); the weekly import's own
    --     movements count here as estimates (event_source 'import').
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT p_date, 'movement_out',
           CASE WHEN GROUPING(target_status) = 1 THEN 'total' ELSE target_status END,
           round(COALESCE(sum(units), 0) / 10000.0, 4),
           round(COALESCE(sum(units) FILTER (WHERE estimated), 0) / 10000.0, 4),
           'app'
    FROM jsonb_to_recordset(v_day_events)
           AS e(stat_day date, event_source text, prior_status text, target_status text, units integer, estimated boolean)
    WHERE stat_day = p_date
      AND event_source IN ('movement', 'import')
      AND prior_status IN ('on_duty', 'borrowed')
      AND target_status NOT IN ('on_duty', 'borrowed')
      AND target_status IS NOT NULL
    GROUP BY GROUPING SETS ((target_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1d. Movement-derived dims (PR3) — the desirable/undesirable, may_reapply/
  --     blacklisted and suspension-duration splits, from the movement's own
  --     checkbox / dates, now on the same stat_day as the totals above. Only
  --     answered checkboxes count (NULL = filed before the checkbox existed;
  --     never retro-labelled). Deliberately OUTSIDE the section-1 guard so the
  --     dims never depend on it. They count EXACT rows only (event_source =
  --     'movement'): the weekly import's spread never feeds a split. Each split is emitted (zeros included)
  --     whenever the day has >= 1 answered row; a day with none emits nothing
  --     (absent = no data, not zero).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH r AS (
    SELECT
      count(*) FILTER (WHERE desirable)     AS des,
      count(*) FILTER (WHERE NOT desirable) AS undes
    FROM jsonb_to_recordset(v_day_events)
           AS e(movement_type text, event_source text, stat_day date, desirable boolean)
    WHERE movement_type = 'resigned'
      AND event_source = 'movement'
      AND desirable IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'resigned', v.dim, v.value, 'app'
  FROM r
  CROSS JOIN LATERAL (VALUES
    ('desirable',   r.des::numeric),
    ('undesirable', r.undes::numeric)
  ) AS v(dim, value)
  WHERE r.des + r.undes > 0;

  -- dismissed may_reapply/blacklisted (unticked = blacklisted).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH d AS (
    SELECT
      count(*) FILTER (WHERE may_reapply)     AS reap,
      count(*) FILTER (WHERE NOT may_reapply) AS blk
    FROM jsonb_to_recordset(v_day_events)
           AS e(movement_type text, event_source text, stat_day date, may_reapply boolean)
    WHERE movement_type = 'dismissed'
      AND event_source = 'movement'
      AND may_reapply IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'dismissed', v.dim, v.value, 'app'
  FROM d
  CROSS JOIN LATERAL (VALUES
    ('may_reapply', d.reap::numeric),
    ('blacklisted', d.blk::numeric)
  ) AS v(dim, value)
  WHERE d.reap + d.blk > 0;

  -- suspension duration buckets (inclusive day count).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH s AS (
    SELECT
      count(*) FILTER (WHERE expected_return - effective_date + 1 <= 5)  AS d5,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 6 AND 10)  AS d10,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 11 AND 15) AS d15,
      count(*) FILTER (WHERE expected_return - effective_date + 1 > 15)  AS d_over
    FROM jsonb_to_recordset(v_day_events)
           AS e(movement_type text, event_source text, stat_day date, effective_date date, expected_return date)
    WHERE movement_type = 'suspended'
      AND event_source = 'movement'
      AND expected_return IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'suspension', v.dim, v.value, 'app'
  FROM s
  CROSS JOIN LATERAL (VALUES
    ('5d',       s.d5::numeric),
    ('10d',      s.d10::numeric),
    ('15d',      s.d15::numeric),
    ('over_15d', s.d_over::numeric)
  ) AS v(dim, value)
  WHERE s.d5 + s.d10 + s.d15 + s.d_over > 0;

  ---------------------------------------------------------------------------
  -- 1e. status_change_unfiled — employees.status changes with NO movement
  --     behind them: the weekly roster reseed's flips nobody filed and manual
  --     profile edits. They carry no movement date, so they count on the day
  --     they were RECORDED, as their own metric — never as movement_in/out.
  --     A flip has a movement behind it ("filed") when ANY of ([R4]):
  --       (a) an import-filed return is LINKED to it
  --           (roster_import_movements.status_audit_id: an exact identity, no
  --           time rule — the import files its returns since 20261105120000);
  --       (b) a movement that is NOT an import-filed return was APPLIED
  --           (moved_at = public._movement_moved_at(): the guard_movement_audit
  --           entry that applied it, immutable under a later re-flag, never the
  --           reviewed_at the app re-stamps on every acknowledged <-> flagged
  --           move) within two minutes of the flip;
  --       (c) a movement that is CURRENTLY APPLIED (acknowledged / deployed /
  --           borrowed / flagged) and that no guard_movement_audit entry ever
  --           moved INTO an applied state (older than the audit trigger,
  --           2026-05-13; a later notes-only edit gives it audit entries but
  --           still no applying one) was reviewed (reviewed_at) within two
  --           minutes. No immutable apply moment exists for it, so a pre-trigger
  --           movement whose reviewed_at is re-stamped can still toggle the flip
  --           (documented limitation). A movement that never applied
  --           (needs_review...) accounts for nothing.
  --     An import-filed return takes no part in the time rule (b)/(c): it can
  --     never hide an unrelated manual flip a minute later.
  --     Exits among them ARE dated by the sheet and are counted above (source
  --     (B) of v_deployment_stat_events); returns to duty, suspensions and
  --     notices among them appear nowhere else (the returns nobody filed are
  --     ALSO counted, as estimates, in movement_in: the two overlap, they do
  --     not add up; a return the import filed is not unfiled).
  --     From the zero floor on emitted every day (a quiet day writes
  --     total = 0); before it only when the day has >= 1 audit row.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor OR EXISTS (
    SELECT 1 FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'status_change_unfiled',
           CASE WHEN GROUPING(a.new_status) = 1 THEN 'total' ELSE a.new_status END,
           count(*), 'app'
    FROM employees_status_audit a
    WHERE (a.changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND a.new_status IS NOT NULL
      -- (a) the flip an import-filed return records (exact identity)
      AND NOT EXISTS (
        SELECT 1 FROM roster_import_movements ri
        WHERE ri.status_audit_id = a.id
      )
      -- (b) / (c) a movement that is not itself an import-filed return (its provenance row, if any, has no status_audit_id).
      -- _movement_moved_at() is not inlinable (one indexed probe of guard_movement_audit per movement), so it runs only for the
      -- movements of the flip's own guard, once each: its NULL (no entry ever applied the movement) is exactly tier (c)'s "no applying
      -- entry", and reviewed_at stands in for it only while the movement is currently applied.
      AND NOT EXISTS (
        SELECT 1
        FROM guard_movement_reports m
        LEFT JOIN roster_import_movements pi ON pi.movement_id = m.id
        WHERE m.guard_id = a.employee_id
          AND pi.status_audit_id IS NULL
          AND coalesce(
                public._movement_moved_at(m.id, m.created_at, pi.movement_id IS NOT NULL),
                CASE WHEN m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged') THEN m.reviewed_at END)
              BETWEEN a.changed_at - interval '2 minutes' AND a.changed_at + interval '2 minutes'
      )
      -- (d) the borrowed -> on_duty flip of a loan return: the loan NAMES it (guard_movement_reports.return_status_audit_id, written by
      -- gm_return_borrowed and by cron_return_due_borrowed in the transaction that flipped the guard, 20261125120000). An exact identity, no
      -- time or actor inference: an unrelated flip by the same actor at the same instant is no longer hidden (#1908).
      AND NOT EXISTS (SELECT 1 FROM guard_movement_reports l WHERE l.return_status_audit_id = a.id)
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1f. loans_started / loans_returned (20261118120300, by borrowing detachment since 20261125120100): the loans (on_duty_borrowed,
  --     review_status borrowed) that started on the day (effective_date) and that were returned on it (the PHT day of returned_at, whichever
  --     path stamped it: the nightly job or gm_return_borrowed). One 'total' row each plus one row per borrowing detachment (dim det:<uuid>,
  --     det:none for a loan with no destination), app-computed from dates already stored (so past days can be refilled by
  --     _backfill_loan_figures), exact (estimated 0), not import-fed. A loan started and returned on one day counts once in each.
  --     Zero total rows from the zero floor on; before it only a day with at least one loan or return; detachment rows only when non-zero.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
  SELECT p_date, f.metric_key, f.dim, f.value, 0, 'app'
  FROM public._deployment_stat_loan_day_counts(p_date) f;

  ---------------------------------------------------------------------------
  -- 2. demand_snapshots — temporary-out mix and lacking relievers.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM demand_snapshots WHERE snapshot_date = p_date) THEN
    -- 2a. temporary_out by status bucket + total.
    --     status_sus_rtb is LEGACY and excluded from every dim incl. total.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH s AS (
      SELECT
        COALESCE(sum(status_trg), 0)        AS trg,
        COALESCE(sum(status_201), 0)        AS s201,
        COALESCE(sum(status_susp), 0)       AS susp,
        COALESCE(sum(status_int), 0)        AS int_,
        COALESCE(sum(status_ojt), 0)        AS ojt,
        COALESCE(sum(status_sl), 0)         AS sl,
        COALESCE(sum(status_el), 0)         AS el,
        COALESCE(sum(status_vl), 0)         AS vl,
        COALESCE(sum(status_rtb), 0)        AS ui,
        COALESCE(sum(status_ptry_mtry), 0)  AS ptry_mtry,
        COALESCE(sum(status_awol), 0)       AS awol,
        COALESCE(sum(status_other), 0)      AS other
      FROM demand_snapshots
      WHERE snapshot_date = p_date
    )
    SELECT p_date, 'temporary_out', v.dim, v.value, 'app'
    FROM s
    CROSS JOIN LATERAL (VALUES
      ('trg',       s.trg::numeric),
      ('201',       s.s201::numeric),
      ('susp',      s.susp::numeric),
      ('int',       s.int_::numeric),
      ('ojt',       s.ojt::numeric),
      ('sl',        s.sl::numeric),
      ('el',        s.el::numeric),
      ('vl',        s.vl::numeric),
      ('ui',        s.ui::numeric),
      ('ptry_mtry', s.ptry_mtry::numeric),
      ('awol',      s.awol::numeric),
      ('other',     s.other::numeric),
      ('total',     (s.trg + s.s201 + s.susp + s.int_ + s.ojt + s.sl + s.el
                     + s.vl + s.ui + s.ptry_mtry + s.awol + s.other)::numeric)
    ) AS v(dim, value);

    -- 2b. lacking_relievers_4_1 / _6_1 per client group + total (fixed 4:1 / 6:1, fractional, 2 dp — sheet
    --     continuity). Sub-detachments spec §5.5: a STAMPED pool counts once, at its main's row and the main's
    --     reporting dimension, on the D5 weekly basis with today's pooled cushion; stamped sub rows are skipped.
    --     LEGACY rows (pool_detachment_id NULL, i.e. every day before 2026-10-12) keep the old numerator EXACTLY —
    --     the nightly rollup rebuilds 120 trailing days (lib/deployment-stats/rollup.ts:47,206) and must not move
    --     pre-launch history. Clamped per pool, then summed.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH g AS (
      SELECT
        client_group_for_detachment(c.name, d.area, d.city, d.name) AS grp,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_4_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 4
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_4_1,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_6_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 6
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_6_1
      FROM demand_snapshots ds
      JOIN detachments d ON d.id = ds.detachment_id
      LEFT JOIN clients c ON c.id = d.client_id
      WHERE ds.snapshot_date = p_date
        AND (ds.pool_detachment_id IS NULL OR ds.pool_detachment_id = ds.detachment_id)
    ), rolled AS (
      SELECT
        CASE WHEN GROUPING(grp) = 1 THEN 'total' ELSE grp END AS dim,
        sum(short_4_1) AS v41,
        sum(short_6_1) AS v61
      FROM g
      GROUP BY GROUPING SETS ((grp), ())
    )
    -- req_reliever_6_1 is a repeating decimal (headcount / 6), so the sums come
    -- back with a 20-digit tail. Round to the sheet's 2dp so the stored value
    -- and every chart tooltip agree.
    SELECT p_date, m.metric_key, rolled.dim, round(m.value, 2), 'app'
    FROM rolled
    CROSS JOIN LATERAL (VALUES
      ('lacking_relievers_4_1', rolled.v41),
      ('lacking_relievers_6_1', rolled.v61)
    ) AS m(metric_key, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 3. awol_cases — daily STOCK of open cases by notice sequence.
  --    ⚠️ current_notice_sequence is the case's CURRENT sequence, not its
  --    sequence as of p_date (awol_notices, which would carry date_sent, is
  --    empty). Historical days therefore show today's sequence mix; the count
  --    of open cases per day is exact, the by-sequence split is approximate.
  ---------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'awol_cases_open_by_seq',
           CASE WHEN GROUPING(current_notice_sequence) = 1
                THEN 'total'
                ELSE COALESCE(current_notice_sequence, 0)::text END,
           count(*), 'app'
    FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
      AND (closed_at IS NULL
           OR (closed_at AT TIME ZONE 'Asia/Manila')::date > p_date)
    GROUP BY GROUPING SETS ((current_notice_sequence), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 4. guard_balance — straight copies of the existing KPI snapshots so the
  --    Statistics page never has to fan out to a second table.
  --    kpi_daily_snapshots.value is nullable and IS null on some early days
  --    (e.g. idof_deployed on 2026-04-11); a null would violate the stats
  --    table's NOT NULL, so those days are simply absent from the series.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'guard_balance',
         CASE k.kpi_key
           WHEN 'active_workforce_count' THEN 'active_workforce'
           WHEN 'idof_deployed_total'    THEN 'idof_deployed'
           WHEN 'idof_authorized_total'  THEN 'idof_authorized'
         END,
         k.value, 'app'
  FROM kpi_daily_snapshots k
  WHERE k.day = p_date
    AND k.value IS NOT NULL
    AND k.kpi_key IN ('active_workforce_count', 'idof_deployed_total',
                      'idof_authorized_total');

  ---------------------------------------------------------------------------
  -- 5. beyond_12h — TWO independent partitions of the same day's extensions:
  --    relief proxy (client_request | hazard) and hour bucket (le4h | gt4h).
  --    Do not add dims across the two partitions; 'total' is the day's count.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM duty_extensions WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH e AS (
      SELECT relief_arrived, extension_hours
      FROM duty_extensions
      WHERE work_date = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE relief_arrived IS TRUE)      AS client_request,
        count(*) FILTER (WHERE relief_arrived IS NOT TRUE)  AS hazard,
        count(*) FILTER (WHERE extension_hours <= 4)        AS le4h,
        count(*) FILTER (WHERE extension_hours > 4)         AS gt4h,
        count(*)                                            AS total
      FROM e
    )
    SELECT p_date, 'beyond_12h', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('client_request', c.client_request::numeric),
      ('hazard',         c.hazard::numeric),
      ('le4h',           c.le4h::numeric),
      ('gt4h',           c.gt4h::numeric),
      ('total',          c.total::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 6. unmanned_post — ⚠️ unmanned_post_reviews rows are LAZY (they exist only
  --    where a review was filed), so these are FILED REVIEWS, an undercount of
  --    true unmanned posts. Labelled as such on the page.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM unmanned_post_reviews WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH c AS (
      SELECT
        count(*) FILTER (WHERE COALESCE(actual_count, 0) = 0) AS total_post,
        count(*) FILTER (WHERE actual_count > 0
                           AND actual_count < expected_count) AS partial,
        count(*)                                              AS filed
      FROM unmanned_post_reviews
      WHERE work_date = p_date
    )
    SELECT p_date, 'unmanned_post', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('total_post', c.total_post::numeric),
      ('partial',    c.partial::numeric),
      ('filed',      c.filed::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 7. biometric_violation — dims by violation_type. ⚠️ one import only.
  --    Guarded: an empty GROUPING SETS still yields the ()-row, which would
  --    write a phantom total=0 on every day the pipeline never covered.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM biometric_violations WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'biometric_violation',
           CASE WHEN GROUPING(violation_type) = 1
                THEN 'total' ELSE violation_type END,
           count(*), 'app'
    FROM biometric_violations
    WHERE work_date = p_date
      AND violation_type IS NOT NULL
    GROUP BY GROUPING SETS ((violation_type), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 8. warning — employee_offenses kind='warning'. Currently always 0 rows;
  --    kept so the metric starts populating the day warnings get recorded.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'warning', 'total', count(*), 'app'
  FROM employee_offenses
  WHERE date_reported = p_date
    AND kind = 'warning'
  HAVING count(*) > 0;

  ---------------------------------------------------------------------------
  -- 9. accessibility_filed — app-era proxy for the sheet's A–F categories
  --    (no A–F vocabulary exists app-side; travel time is free text).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'accessibility_filed', '', count(*), 'app'
  FROM accessibility_reports
  WHERE (submitted_at AT TIME ZONE 'Asia/Manila')::date = p_date
  HAVING count(*) > 0 OR p_date >= c_zero_floor;

  ---------------------------------------------------------------------------
  -- 10. gds_without_dayoff_4_1 — see compute_gds_without_dayoff (bounded
  --     streaks, deliberate lower bound since 20260817170000).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'gds_without_dayoff_4_1', '',
         compute_gds_without_dayoff(p_date), 'app'
  WHERE EXISTS (
    SELECT 1 FROM v_dtr_consecutive_streaks WHERE work_date = p_date
  );

  ---------------------------------------------------------------------------
  -- 11. deployment_stat_import_state — the "awaiting next import" marker of the
  --     day, written in the SAME call as the day's numbers so the two commit
  --     together (an import not rolled up yet, a half-finished rollup or a
  --     failed cron all keep reading "awaiting"). For every day from the zero
  --     floor on:
  --       * no run day on or after p_date at compute time  -> awaiting = true
  --       * otherwise the covering run day (the first run day >= p_date), its
  --         window start, its batch sizes and its span: the import events it
  --         spread, counted as events — returns to duty (target status on duty
  --         or borrowed: the ones the import FILED and the ones inferred from a
  --         status flip nobody filed) in batch_returns, every other import event
  --         (the out-movements, arm C) in batch_events, whether or not a
  --         movement stands behind the event; and run_span_start / run_span_end
  --         (min start / max end of the spans that count for the run day, the
  --         very windows the expansion uses, so a "that run's returns" list
  --         shows what the statistics count);
  --       * a day before the very first import window (the first window starts
  --         at most 6 days before its run day) is covered by no import and
  --         never will be: awaiting = false, run_day NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor THEN
    -- 20261111100100: windows are keyed by their END day (window_end: the day the sheet covers through); run_day is the latest
    -- run day of the window, first_run_day the earliest.
    SELECT w.window_end, w.first_run_day, w.run_day, w.window_start, w.span_start, w.span_end
      INTO v_window_end, v_first_run_day, v_run_day, v_window_start, v_span_start, v_span_end
      FROM (SELECT iw.window_end, iw.first_run_day, iw.run_day, iw.window_start, min(iw.span_start) AS span_start, max(iw.span_end) AS span_end
              FROM _deployment_stat_import_windows_v2() iw
             GROUP BY iw.window_end, iw.first_run_day, iw.run_day, iw.window_start) w
     WHERE w.window_end >= p_date
     ORDER BY w.window_end
     LIMIT 1;
    v_awaiting := NOT FOUND;

    IF NOT v_awaiting AND p_date >= v_window_start THEN
      SELECT count(DISTINCT e.event_key) FILTER (WHERE e.target_status IS NULL OR e.target_status NOT IN ('on_duty', 'borrowed')),
             count(DISTINCT e.event_key) FILTER (WHERE e.target_status IN ('on_duty', 'borrowed'))
        INTO v_batch_events, v_batch_returns
        FROM _deployment_stat_event_rows(v_window_start, v_window_end) e
       WHERE e.event_source = 'import'
         AND e.import_run_day = v_window_end;
    ELSE
      v_window_end := NULL;
      v_first_run_day := NULL;
      v_run_day := NULL;
      v_window_start := NULL;
      v_span_start := NULL;
      v_span_end := NULL;
    END IF;

    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, window_end, first_run_day, batch_events, batch_returns, run_span_start, run_span_end, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_window_end, v_first_run_day, v_batch_events, v_batch_returns, v_span_start, v_span_end, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting       = EXCLUDED.awaiting,
          run_day        = EXCLUDED.run_day,
          window_start   = EXCLUDED.window_start,
          window_end     = EXCLUDED.window_end,
          first_run_day  = EXCLUDED.first_run_day,
          batch_events   = EXCLUDED.batch_events,
          batch_returns  = EXCLUDED.batch_returns,
          run_span_start = EXCLUDED.run_span_start,
          run_span_end   = EXCLUDED.run_span_end,
          computed_at    = EXCLUDED.computed_at;
  END IF;

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.compute_deployment_stats(date) IS
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. One recompute of a day at a time: a transaction-scoped advisory lock per day (waits at most lock_timeout = 5 s, then fails) so the import runner''s per-day refresh and the nightly cron never delete-then-insert one day at once. Movement metrics count events on the day they happened (deployment_stat_events_for_day / v_deployment_stat_events: effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; what the weekly roster import files (its out-movements and, since 20261105120000, its returns to duty) or only reports as "changed since last time" (a return nobody filed, inferred from the status flip) is SPREAD over the import window (the days since the previous import''s sheet, up to the day the sheet covers through) in exact units of 1/10000 and recorded in the estimated column. From 2026-08-13 on a quiet day writes zeros for every movement metric, status_change_unfiled and accessibility_filed (never NULL); before it nothing is written for a day without events. Status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded: a flip is filed when an import-filed return is linked to it (status_audit_id), when a movement that is not an import-filed return was applied (moved_at) within 2 minutes, or when a currently applied movement that no guard_movement_audit entry ever moved into an applied state was reviewed within 2 minutes; an import-filed return never hides an unrelated flip by time; the borrowed -> on duty flip a loan return wrote (cron_return_due_borrowed or a person''s Return now, gm_return_borrowed) is not unfiled either: guard_movement_reports.return_status_audit_id names it exactly (20261125120100, #1908; no time or actor inference, so an unrelated flip of the same actor at the same instant stays unfiled); a stamp-only return, a return before the link existed that the history fill could not link unambiguously, and every manual flip stay unfiled. The returns nobody filed are also counted, as estimates, in movement_in: the two overlap. Also emits the movement-derived dims (resigned desirable/undesirable, dismissed may_reapply/blacklisted, suspension 5d/10d/15d/over_15d: answered checkboxes / exact rows only) and, from the floor on, the day''s deployment_stat_import_state row (awaiting, covering window: window_start, window_end, run_day (latest) and first_run_day, batch_events = out-movements and batch_returns = returns of the window, run_span_start / run_span_end). Also emits loans_started and loans_returned: a total row each plus one row per borrowing detachment (dim det:<detachment id>, det:none for a loan with no destination; non-zero counts only; the detachment rows add up to the total): the loans (on_duty_borrowed, review_status borrowed) that started on the day (effective_date) and that were returned on it (the PHT day of returned_at, from either return path); zero totals from the zero floor on. Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- ============================================================================================================
-- 3. _backfill_loan_figures(date, date): the targeted history fill (called by section 5 below and by the rollback runbook)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public._backfill_loan_figures(p_from date, p_to date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  d       date;
  v_days  integer := 0;
  v_rows  integer;
BEGIN
  IF p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION '_backfill_loan_figures: both dates are required' USING ERRCODE = '22023';
  END IF;
  FOR d IN SELECT g::date FROM generate_series(p_from, p_to, interval '1 day') g LOOP
    -- the very lock compute_deployment_stats takes for the day, so a recompute and this fill never rewrite one day at once
    PERFORM pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || d, 0));
    DELETE FROM deployment_stat_daily
     WHERE day = d AND source = 'app' AND metric_key IN ('loans_started', 'loans_returned');
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT d, f.metric_key, f.dim, f.value, 0, 'app'
      FROM public._deployment_stat_loan_day_counts(d) f;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      v_days := v_days + 1;
    END IF;
  END LOOP;
  RETURN v_days;
END;
$$;

COMMENT ON FUNCTION public._backfill_loan_figures(date, date) IS
  'History fill of loans_started / loans_returned (PR 4b D, by borrowing detachment since 20261125120100): per day from p_from to p_to, under compute''s per-day advisory lock, deletes the day''s source=app rows of those two keys (every dim) and inserts the helper''s rows (total + det:<id> / det:none). Never calls compute_deployment_stats and never touches another key, a sheet row or a manual row. Returns the number of days written.';

REVOKE ALL ON FUNCTION public._backfill_loan_figures(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._backfill_loan_figures(date, date) TO service_role;

-- ============================================================================================================
-- 4. _recompute_status_change_unfiled(date): ONE key of ONE day, under compute's lock
-- ============================================================================================================
CREATE FUNCTION public._recompute_status_change_unfiled(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '5s'
AS $$
DECLARE
  -- First statistics day from which a quiet day writes zeros (D1); single source: _deployment_stat_zero_floor().
  c_zero_floor    constant date := public._deployment_stat_zero_floor();
  v_rows          integer;
BEGIN
  -- the very lock compute_deployment_stats takes for the day (bounded by lock_timeout: a recompute that cannot start fails and is retried)
  PERFORM pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || p_date, 0));
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app' AND metric_key = 'status_change_unfiled';

  IF p_date >= c_zero_floor OR EXISTS (
    SELECT 1 FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'status_change_unfiled',
           CASE WHEN GROUPING(a.new_status) = 1 THEN 'total' ELSE a.new_status END,
           count(*), 'app'
    FROM employees_status_audit a
    WHERE (a.changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND a.new_status IS NOT NULL
      -- (a) the flip an import-filed return records (exact identity)
      AND NOT EXISTS (
        SELECT 1 FROM roster_import_movements ri
        WHERE ri.status_audit_id = a.id
      )
      -- (b) / (c) a movement that is not itself an import-filed return (its provenance row, if any, has no status_audit_id).
      -- _movement_moved_at() is not inlinable (one indexed probe of guard_movement_audit per movement), so it runs only for the
      -- movements of the flip's own guard, once each: its NULL (no entry ever applied the movement) is exactly tier (c)'s "no applying
      -- entry", and reviewed_at stands in for it only while the movement is currently applied.
      AND NOT EXISTS (
        SELECT 1
        FROM guard_movement_reports m
        LEFT JOIN roster_import_movements pi ON pi.movement_id = m.id
        WHERE m.guard_id = a.employee_id
          AND pi.status_audit_id IS NULL
          AND coalesce(
                public._movement_moved_at(m.id, m.created_at, pi.movement_id IS NOT NULL),
                CASE WHEN m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged') THEN m.reviewed_at END)
              BETWEEN a.changed_at - interval '2 minutes' AND a.changed_at + interval '2 minutes'
      )
      -- (d) the borrowed -> on_duty flip of a loan return: the loan NAMES it (guard_movement_reports.return_status_audit_id, written by
      -- gm_return_borrowed and by cron_return_due_borrowed in the transaction that flipped the guard, 20261125120000). An exact identity, no
      -- time or actor inference: an unrelated flip by the same actor at the same instant is no longer hidden (#1908).
      AND NOT EXISTS (SELECT 1 FROM guard_movement_reports l WHERE l.return_status_audit_id = a.id)
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app' AND metric_key = 'status_change_unfiled';
  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public._recompute_status_change_unfiled(date) IS
  'Recomputes ONLY the status_change_unfiled source=app rows of one PHT day (delete + the section 1e query of compute_deployment_stats, whose text is pinned equal by lib/deployment-stats/stats-return-now-body-parity.test.ts), under compute''s per-day advisory lock. Used by the loan follow-ups history reconciliation (20261125120100) and its rollback; never refills any other figure. Returns the number of rows the day has afterwards.';

REVOKE ALL ON FUNCTION public._recompute_status_change_unfiled(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._recompute_status_change_unfiled(date) TO service_role;

-- ============================================================================================================
-- 5. the history
-- ============================================================================================================
-- (a) the two loan figures, by detachment, for every past day with a loan
DO $history_loans$
DECLARE
  v_from   date;
  v_to     date := (now() AT TIME ZONE 'Asia/Manila')::date - 1;
  v_days   integer;
  v_t0     timestamptz := clock_timestamp();
BEGIN
  SET LOCAL lock_timeout = '10s';

  SELECT LEAST(min(effective_date), min((returned_at AT TIME ZONE 'Asia/Manila')::date))
    INTO v_from
    FROM public.guard_movement_reports
   WHERE movement_type = 'on_duty_borrowed' AND review_status = 'borrowed';

  IF v_from IS NULL OR v_from > v_to THEN
    RAISE NOTICE 'stats_loans_by_detachment: no past loan on record (not the production database?), nothing to fill';
    RETURN;
  END IF;

  v_days := public._backfill_loan_figures(v_from, v_to);
  RAISE NOTICE 'stats_loans_by_detachment: filled loans_started / loans_returned (total + by detachment) for % days (% .. %) in % s',
    v_days, v_from, v_to, round(extract(epoch FROM clock_timestamp() - v_t0)::numeric, 1);
END
$history_loans$;

-- (b) the classification difference set: audit rows the old inference filed and the link predicate does not (or the reverse). A recompute of
--     status_change_unfiled for exactly those PHT days, nothing else.
DO $history_unfiled$
DECLARE
  v_dates   date[];
  v_count   integer;
  d         date;
BEGIN
  SET LOCAL lock_timeout = '10s';

  SELECT array_agg(x.d ORDER BY x.d), count(*)::integer
    INTO v_dates, v_count
    FROM (SELECT (a.changed_at AT TIME ZONE 'Asia/Manila')::date AS d, a.id
            FROM public.employees_status_audit a
           WHERE a.old_status = 'borrowed' AND a.new_status = 'on_duty'
             AND (EXISTS (SELECT 1 FROM public.guard_movement_reports l
                           WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at
                             AND (a.changed_by IS NULL OR a.changed_by = l.returned_by))
                  IS DISTINCT FROM
                  EXISTS (SELECT 1 FROM public.guard_movement_reports l WHERE l.return_status_audit_id = a.id))) x;

  IF v_count = 0 THEN
    RAISE NOTICE 'stats_loans_by_detachment: the old inference and the link classify every loan-return flip alike (difference set empty), nothing to recompute';
    RETURN;
  END IF;

  RAISE NOTICE 'stats_loans_by_detachment: % flip(s) classified differently by the old inference and the link; recomputing status_change_unfiled for PHT date(s) %',
    v_count, (SELECT string_agg(DISTINCT u::text, ', ' ORDER BY u::text) FROM unnest(v_dates) u);
  FOR d IN SELECT DISTINCT u FROM unnest(v_dates) u ORDER BY u LOOP
    PERFORM public._recompute_status_change_unfiled(d);
  END LOOP;
END
$history_unfiled$;

-- ============================================================================================================
-- 6. postconditions: the effect, not the ledger
-- ============================================================================================================
DO $verify_loans_by_detachment$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     text;
BEGIN
  -- grants: service_role only on all four (no PUBLIC, anon, authenticated)
  FOREACH v_fn IN ARRAY ARRAY[
    'public._deployment_stat_loan_day_counts(date)',
    'public._backfill_loan_figures(date, date)',
    'public._recompute_status_change_unfiled(date)',
    'public.compute_deployment_stats(date)'
  ] LOOP
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR has_function_privilege('anon', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn::regprocedure AND x.grantee = 0) THEN
      problems := problems || (v_fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;

  -- settings carried (h28, h33)
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2) THEN
    problems := problems || 'compute_deployment_stats is not SECURITY DEFINER with exactly search_path=public and lock_timeout=5s'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._recompute_status_change_unfiled(date)'::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2) THEN
    problems := problems || '_recompute_status_change_unfiled is not SECURITY DEFINER with exactly search_path=public and lock_timeout=5s'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._deployment_stat_loan_day_counts(date)'::regprocedure
                    AND NOT p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=public']
                    AND pg_get_function_result(p.oid) = 'TABLE(metric_key text, dim text, value numeric)') THEN
    problems := problems || '_deployment_stat_loan_day_counts is not STABLE INVOKER with a pinned search_path returning (metric_key, dim, value)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._backfill_loan_figures(date, date)'::regprocedure
                    AND p.prosecdef AND p.proconfig = ARRAY['search_path=public']) THEN
    problems := problems || '_backfill_loan_figures is not SECURITY DEFINER with a pinned search_path'::text;
  END IF;

  -- the markers of both hunks, and that the other hunks of 20261118120300 are all still there
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure
                    AND p.prosrc LIKE '%l.return_status_audit_id = a.id%'
                    AND p.prosrc LIKE '%SELECT p_date, f.metric_key, f.dim, f.value, 0, ''app''%'
                    AND p.prosrc LIKE '%_deployment_stat_loan_day_counts(p_date)%'
                    AND p.prosrc LIKE '%pg_advisory_xact_lock(hashtextextended(''compute_deployment_stats:'' || p_date, 0))%'
                    AND p.prosrc LIKE '%_deployment_stat_import_windows_v2() iw%'
                    AND p.prosrc LIKE '%WHERE w.window_end >= p_date%'
                    AND p.prosrc LIKE '%e.import_run_day = v_window_end%'
                    AND p.prosrc LIKE '%window_end     = EXCLUDED.window_end%'
                    AND p.prosrc NOT LIKE '%a.changed_by = l.returned_by%'
                    AND p.prosrc NOT LIKE '%f.metric_key, ''total'', f.value%') THEN
    problems := problems || 'compute_deployment_stats is missing a hunk'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._backfill_loan_figures(date, date)'::regprocedure
                    AND p.prosrc LIKE '%compute_deployment_stats:%' AND p.prosrc NOT LIKE '%compute_deployment_stats(%' AND p.prosrc LIKE '%f.dim%') THEN
    problems := problems || '_backfill_loan_figures does not take compute''s per-day lock, calls compute or writes no dim'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._recompute_status_change_unfiled(date)'::regprocedure
                    AND p.prosrc LIKE '%compute_deployment_stats:%' AND p.prosrc NOT LIKE '%compute_deployment_stats(%'
                    AND p.prosrc LIKE '%l.return_status_audit_id = a.id%' AND p.prosrc LIKE '%metric_key = ''status_change_unfiled''%') THEN
    problems := problems || '_recompute_status_change_unfiled does not take compute''s per-day lock or lacks the link predicate'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'stats_loans_by_detachment postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_loans_by_detachment$;
