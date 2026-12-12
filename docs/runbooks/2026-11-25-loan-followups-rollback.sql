-- Rollback for the loan follow-ups (docs/brainstorms/2026-11-13-loan-followups-plan.md): migrations 20261125120000 (M1: the return_status_audit_id link,
-- its guard, cron_run_results, the replaced gm_return_borrowed / cron_return_due_borrowed) and 20261125120100 (M2: loans by borrowing detachment, the
-- link predicate in compute_deployment_stats). A HAND-RUN script for the owner. It is NOT a migration: never applied by the pipeline, `supabase db push`
-- or replay. Run it in the Supabase SQL editor or psql as a role that owns the objects (postgres); the Supabase MCP refuses a top-level DROP, so do not
-- paste it into execute_sql / apply_migration.
--
-- WHEN TO USE. Only if M1 and/or M2 must come out. Revert / redeploy the application code FIRST (the Statistics card reads the det:% rows, the Cron Health
-- read and the Review placement action read cron_run_results / the link-era notices). The two migrations come out TOGETHER: M2 needs M1's column, and
-- this script does not support a half rollback.
--
-- WHAT IT DOES, in ONE transaction (any failed step, including the final postcondition, rolls everything back):
--   0. REFUSES (raises, changes nothing) unless compute_deployment_stats, cron_return_due_borrowed and gm_return_borrowed are each exactly the body M1/M2
--      wrote (md5 of prosrc; for cron_return_due_borrowed also the body of 20261201120000, which writes the per-run cron_run_result_history of #2063 and which this
--      script restores over just the same: step 6 drops that table too) or the body this script restores (a re-run). A later migration that redefines one of them would otherwise be overwritten
--      silently; if it raises, take that migration into account first.
--   1. compute_deployment_stats back to its 20261118120300 body, verbatim (every SET, the comment, the service_role-only ACL). FIRST.
--   2. _deployment_stat_loan_day_counts DROP + CREATE back to (metric_key, value) (the OUT columns change, CREATE OR REPLACE is refused), ACL re-asserted;
--      _backfill_loan_figures back to its 20261118120300 body.
--   3. DELETE the det:% rows (source 'app') of loans_started / loans_returned; the 'total' rows stay (they are what 20261118120300 wrote).
--   4. cron_return_due_borrowed back to 20261122120000 and gm_return_borrowed back to 20261118120100 (bodies, comments, ACLs). They stop writing the link
--      and the run result; returns already linked keep their link until step 6.
--   5. REVERSE RECONCILIATION (Codex recheck P2-3), BEFORE the column is dropped: _recompute_status_change_unfiled is rewritten to the RESTORED rule (the
--      old instant + actor inference), then the audit rows the link rule and the restored rule classify differently are found (e.g. one loan matching
--      two flips: linked -> one filed; restored rule -> both filed), their PHT dates printed and status_change_unfiled recomputed for those dates ONLY,
--      through that helper, never compute_deployment_stats (a day outside the nightly window must not refill every other figure with today's rules).
--   6. DROP TRIGGER trg_guard_movement_reports_guard_return_audit_link, DROP FUNCTION its guard, DROP TABLE cron_run_result_history (#2063, if 20261201120000 was applied) and cron_run_results (after the cron body is
--      restored), then, and only then, ALTER TABLE ... DROP COLUMN return_status_audit_id (its FK and UNIQUE go with it). NEVER CASCADE: it would drop
--      the trigger silently if the order were wrong.
--   7. DROP FUNCTION _recompute_status_change_unfiled LAST (step 5 needs it).
--   8. Re-check all of it (md5 of the restored bodies and comments, settings, grants, the objects gone, no det:% row) and raise if any is off.
--   It runs cleanly TWICE; the second run changes nothing (every CREATE OR REPLACE is idempotent, every DROP is IF EXISTS, the difference set is empty).
--
-- WHAT STAYS. returned_by (the column and what it holds), the returned_by guard, the notices already written, sheet / manual rows of any key.
--
-- COST AND TIMING. The reconciliation takes compute's per-day advisory lock for each date in the difference set (expected: none or a handful); do not run
-- it during the nightly statistics job or while an import runs (a recompute that wants a held day waits and then fails with 55P03, self-healing).
--
-- AFTER RUNNING (read-only; the script already checks all of it before COMMIT):
--   select to_regclass('public.cron_run_results'), to_regprocedure('public._recompute_status_change_unfiled(date)');                          -- both null
--   select count(*) from information_schema.columns where table_name = 'guard_movement_reports' and column_name = 'return_status_audit_id';   -- 0
--   select count(*) from deployment_stat_daily where metric_key in ('loans_started','loans_returned') and dim like 'det:%';                  -- 0
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '15min';

-- ============================================================================================================
-- 0. Refuse to overwrite a function that is neither the M1/M2 body nor the restored one
-- ============================================================================================================
DO $guard_rollback$
DECLARE
  v_compute text := (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = to_regprocedure('public.compute_deployment_stats(date)'));
  v_cron    text := (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = to_regprocedure('public.cron_return_due_borrowed()'));
  v_gm      text := (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_return_borrowed(uuid, boolean)'));
BEGIN
  IF v_compute IS NULL OR v_compute NOT IN ('83ae30e71cf92edfc3243c82604ebd37', '66d7645aa29c8ed954fd41466c3f1c33')
     OR v_cron IS NULL OR v_cron NOT IN ('48054993c23ea66314d87f1ef767a26d', '26bc2e2e802e4e48ed42e7fda75f4e6e', 'bd121b792db662483f2f80d851dcd4c5')
     OR v_gm IS NULL OR v_gm NOT IN ('fa0d00ac871f2846b1fa85f53a168985', 'ff39c7f0bb1400c44d482e628083ae74') THEN
    RAISE EXCEPTION 'loan follow-ups rollback refused, nothing was changed: compute_deployment_stats (md5 %), cron_return_due_borrowed (md5 %) or gm_return_borrowed (md5 %) is neither the body of migration 20261125120000 / 20261125120100 / 20261201120000 nor the body this script restores. A later migration redefined one of them: take it into account before running this script.',
      coalesce(v_compute, 'NULL'), coalesce(v_cron, 'NULL'), coalesce(v_gm, 'NULL') USING ERRCODE = '55000';
  END IF;
END
$guard_rollback$;

-- ============================================================================================================
-- 1. Restore compute_deployment_stats, verbatim (20261118120300 section 2)
-- ============================================================================================================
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
      -- (d) the borrowed -> on_duty flip of a loan return: cron_return_due_borrowed (no actor) or the actor who pressed Return now
      -- (gm_return_borrowed stamps returned_by = auth.uid() in the same transaction). One transaction: now() is BOTH changed_at's DEFAULT and
      -- returned_at. No foreign key on either actor column, so deleting the admin's account changes nothing here (20261118120300).
      AND NOT (a.old_status = 'borrowed' AND a.new_status = 'on_duty' AND EXISTS (
        SELECT 1 FROM guard_movement_reports l
         WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at
           AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)))
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1f. loans_started / loans_returned (20261118120300): the loans (on_duty_borrowed, review_status borrowed) that started on the day
  --     (effective_date) and that were returned on it (the PHT day of returned_at, whichever path stamped it: the nightly job or
  --     gm_return_borrowed). One 'total' row each, app-computed from dates already stored (so past days can be refilled by
  --     _backfill_loan_figures), exact (estimated 0), not import-fed. A loan started and returned on one day counts once in each.
  --     Zero rows from the zero floor on; before it only a day with at least one loan or return.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
  SELECT p_date, f.metric_key, 'total', f.value, 0, 'app'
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
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. One recompute of a day at a time: a transaction-scoped advisory lock per day (waits at most lock_timeout = 5 s, then fails) so the import runner''s per-day refresh and the nightly cron never delete-then-insert one day at once. Movement metrics count events on the day they happened (deployment_stat_events_for_day / v_deployment_stat_events: effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; what the weekly roster import files (its out-movements and, since 20261105120000, its returns to duty) or only reports as "changed since last time" (a return nobody filed, inferred from the status flip) is SPREAD over the import window (the days since the previous import''s sheet, up to the day the sheet covers through) in exact units of 1/10000 and recorded in the estimated column. From 2026-08-13 on a quiet day writes zeros for every movement metric, status_change_unfiled and accessibility_filed (never NULL); before it nothing is written for a day without events. Status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded: a flip is filed when an import-filed return is linked to it (status_audit_id), when a movement that is not an import-filed return was applied (moved_at) within 2 minutes, or when a currently applied movement that no guard_movement_audit entry ever moved into an applied state was reviewed within 2 minutes; an import-filed return never hides an unrelated flip by time; the borrowed -> on duty flip of cron_return_due_borrowed (no actor, changed_at exactly equal to the loan''s returned_at, written in one transaction) is not unfiled either, and neither is the same flip of a person''s Return now (gm_return_borrowed: the flip''s actor is the one the loan''s returned_by names, at the very same instant); a return pressed before PR 4b (returned_by NULL) and every manual flip stay unfiled. The returns nobody filed are also counted, as estimates, in movement_in: the two overlap. Also emits the movement-derived dims (resigned desirable/undesirable, dismissed may_reapply/blacklisted, suspension 5d/10d/15d/over_15d: answered checkboxes / exact rows only) and, from the floor on, the day''s deployment_stat_import_state row (awaiting, covering window: window_start, window_end, run_day (latest) and first_run_day, batch_events = out-movements and batch_returns = returns of the window, run_span_start / run_span_end). Also emits loans_started and loans_returned (one total row each): the loans (on_duty_borrowed, review_status borrowed) that started on the day (effective_date) and that were returned on it (the PHT day of returned_at, from either return path); zeros from the zero floor on. Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- ============================================================================================================
-- 2. The helper back to (metric_key, value) and _backfill_loan_figures back to its 20261118120300 body
-- ============================================================================================================
DROP FUNCTION IF EXISTS public._deployment_stat_loan_day_counts(date);
CREATE FUNCTION public._deployment_stat_loan_day_counts(p_date date)
RETURNS TABLE (metric_key text, value numeric)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH s AS (
    SELECT count(*) FILTER (WHERE effective_date = p_date)::numeric AS n_started,
           count(*) FILTER (WHERE (returned_at AT TIME ZONE 'Asia/Manila')::date = p_date)::numeric AS n_returned
      FROM guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
  )
  SELECT v.k, v.n
    FROM s
   CROSS JOIN LATERAL (VALUES ('loans_started', s.n_started), ('loans_returned', s.n_returned)) AS v(k, n)
   WHERE p_date >= public._deployment_stat_zero_floor() OR s.n_started + s.n_returned > 0;
$$;

COMMENT ON FUNCTION public._deployment_stat_loan_day_counts(date) IS
  'The two loan figures of one PHT day for compute_deployment_stats section 1f and _backfill_loan_figures: loans_started (effective_date = the day) and loans_returned (returned_at falls on the day in Asia/Manila), over on_duty_borrowed loans with review_status borrowed. From the zero floor on two rows (zeros on a quiet day); before it rows only for a day with a loan or a return.';

REVOKE ALL ON FUNCTION public._deployment_stat_loan_day_counts(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_loan_day_counts(date) TO service_role;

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
    SELECT d, f.metric_key, 'total', f.value, 0, 'app'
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
  'One-time history fill of loans_started / loans_returned (PR 4b D): per day from p_from to p_to, under compute''s per-day advisory lock, deletes the day''s source=app rows of those two keys and inserts the helper''s rows. Never calls compute_deployment_stats and never touches another key, a sheet row or a manual row. Returns the number of days written.';

REVOKE ALL ON FUNCTION public._backfill_loan_figures(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._backfill_loan_figures(date, date) TO service_role;

-- ============================================================================================================
-- 3. The detachment rows of the two keys go; the total rows stay
-- ============================================================================================================
DELETE FROM public.deployment_stat_daily WHERE source = 'app' AND metric_key IN ('loans_started', 'loans_returned') AND dim LIKE 'det:%';

-- ============================================================================================================
-- 4. cron_return_due_borrowed back to 20261122120000, gm_return_borrowed back to 20261118120100
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today     date := (now() at time zone 'Asia/Manila')::date;
  v_count     int := 0;
  v_skipped   int := 0;
  v_errors    int := 0;
  v_first_state text;
  v_notice_on boolean;
  g           record;
  l           record;
  v_cur_status text;
  v_cur_det    uuid;
  v_open       int;
  v_ids        uuid[];
  v_due_ids    uuid[];
  v_pstatus    text;
  v_prior      uuid;
  v_to         uuid;
  v_conf       jsonb;
  v_reason     text;
  v_blk        int;
  v_rows       int;
  v_enabled    boolean;
  v_code       text;
BEGIN
  FOR g IN
    SELECT DISTINCT guard_id
      FROM public.guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
       AND returned_at IS NULL
       AND expected_return IS NOT NULL
       AND expected_return < v_today
     ORDER BY guard_id
  LOOP
    v_blk := 0;
    BEGIN
      -- the guard first; a row held by another transaction (or gone) skips this guard as a whole
      SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      -- every open loan of the guard, counted under the guard lock, then locked in id order; a busy loan skips the guard
      SELECT count(*)::int INTO v_open
        FROM public.guard_movement_reports x
       WHERE x.guard_id = g.guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.returned_at IS NULL;
      v_ids := ARRAY[]::uuid[];
      v_due_ids := ARRAY[]::uuid[];
      FOR l IN
        SELECT m.id, m.expected_return, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
          FROM public.guard_movement_reports m
         WHERE m.guard_id = g.guard_id AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
         ORDER BY m.id
           FOR NO KEY UPDATE SKIP LOCKED
      LOOP
        v_ids := v_ids || l.id;
        IF l.expected_return IS NOT NULL AND l.expected_return < v_today THEN
          v_due_ids := v_due_ids || l.id;
        END IF;
        v_pstatus := l.prior_status;
        v_prior := l.prior_detachment_id;
        v_to := l.borrowed_to_detachment_id;
      END LOOP;
      IF cardinality(v_ids) < v_open THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
      IF cardinality(v_due_ids) = 0 THEN
        CONTINUE;   -- nothing is due any more (returned or changed since the scan)
      END IF;

      -- the one return rule: restorable only for the sole open loan, with a provable home and the guard in the loan's state
      IF cardinality(v_ids) = 1
         AND v_pstatus IS NOT NULL AND v_pstatus <> 'borrowed'
         AND v_cur_status = 'borrowed'
         AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_to, v_prior) THEN
        v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_prior);
        IF v_conf IS NULL THEN
          UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior WHERE e.id = g.guard_id;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows = 0 THEN
            RAISE EXCEPTION 'cron_return_due_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
          END IF;
          v_reason := NULL;            -- restored: no notice
        ELSE
          v_reason := 'not_moved';     -- the home store has closed: loan closed, guard left where they are
        END IF;
      ELSIF cardinality(v_ids) >= 2 THEN
        v_reason := 'several_loans';
      ELSE
        v_reason := 'not_moved';
      END IF;

      UPDATE public.guard_movement_reports m SET returned_at = now() WHERE m.id = ANY (v_due_ids) AND m.returned_at IS NULL;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> cardinality(v_due_ids) THEN
        RAISE EXCEPTION 'cron_return_due_borrowed: a loan was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_blk := v_rows;

      IF v_reason IS NOT NULL THEN
        SELECT r.enabled INTO v_enabled FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_check';
        IF v_enabled IS TRUE THEN
          SELECT e.guard_code INTO v_code FROM public.employees e WHERE e.id = g.guard_id;
          INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
          VALUES ('deployment.loan_return_check', 'medium',
                  CASE v_reason WHEN 'several_loans' THEN 'Borrowed guard has several loans: check placement'
                                ELSE 'Borrowed guard was not moved back: check placement' END,
                  CASE v_reason WHEN 'several_loans' THEN 'A guard with more than one open loan had a due loan closed overnight. The guard was not moved. Open Borrowed Guards (Returned) and check where the guard is posted.'
                                ELSE 'A due loan was closed overnight but the guard was left where they are. Open Borrowed Guards (Returned) and check where the guard is posted.' END,
                  'employees', g.guard_id, 'unread',
                  jsonb_build_object('guard_id', g.guard_id, 'guard_code', v_code, 'reason', v_reason, 'loans_closed', v_blk));
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- this guard only: its stamp, restore, audit row and notice are rolled back together; the loans stay due for tomorrow
      v_blk := 0;
      RAISE WARNING 'cron_return_due_borrowed: a guard was skipped after an error (guard id %)', g.guard_id;
      -- count it, and keep the SQLSTATE of the FIRST failure only (a 5-character code, never the message: h14)
      IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF;
      v_errors := v_errors + 1;
    END;
    v_count := v_count + v_blk;
  END LOOP;

  IF v_skipped > 0 THEN
    RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;
  END IF;

  -- Visibility of a systematic failure (#1923): per-guard isolation (O25) keeps the successful returns, so a cause that hits every guard
  -- of one kind would otherwise leave the job green with a lower count. Logged once, constant text, then ONE admin notice. The notice has
  -- its own sub-block: if it cannot be written that is a WARNING only. Never raise an error here: it would roll back the returns above.
  IF v_errors > 0 THEN
    RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;
    BEGIN
      SELECT r.enabled INTO v_notice_on FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_errors';
      IF v_notice_on IS TRUE THEN
        INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
        VALUES ('deployment.loan_return_errors', 'high',
                'The nightly borrowed-guard return had errors',
                'The nightly job that sends borrowed guards back could not process some guards and left their loans open for tomorrow. If this repeats, ask engineering to check the database log for the job borrowed-auto-return.',
                'cron', NULL, 'unread',
                jsonb_build_object('errors', v_errors, 'returned', v_count, 'skipped', v_skipped, 'first_sqlstate', v_first_state));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';
    END;
  END IF;

  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION public.cron_return_due_borrowed() IS
  'Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard''s ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan''s state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped. A guard whose block fails is skipped (WARNING); the failures are counted, logged once, and one admin_notifications row (deployment.loan_return_errors) is written in its own sub-block (#1923).';

REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;

CREATE OR REPLACE FUNCTION public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_actor      uuid;
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_m          record;
  v_open       integer := 0;
  v_l          record;
  v_conf       jsonb;
  v_unassigned uuid;
  v_dest       uuid;
  v_rows       integer;
BEGIN
  -- ---- a. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_return_borrowed: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_movement_id IS NULL THEN
    RAISE EXCEPTION 'gm_return_borrowed: p_movement_id is required' USING ERRCODE = '22023';
  END IF;

  -- ---- b. plain read of the guard id (no lock yet): the guard row must be locked BEFORE any loan, the order every writer uses --
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_movement_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'not_borrowed');   -- no such loan (3a raised P0002): nothing was written
  END IF;

  -- ---- c. locks: the guard, then the guard's open loans in id order, then the target loan ----------------------------------
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): nothing was written.
    RAISE EXCEPTION 'gm_return_borrowed: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  FOR v_l IN
    SELECT m.id
      FROM public.guard_movement_reports m
     WHERE m.guard_id = v_guard AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
     ORDER BY m.id
       FOR UPDATE
  LOOP
    v_open := v_open + 1;
  END LOOP;

  SELECT m.guard_id, m.movement_type, m.review_status, m.returned_at, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- d. re-verified under the locks --------------------------------------------------------------------------------------
  IF v_m.guard_id IS DISTINCT FROM v_guard OR v_m.movement_type IS DISTINCT FROM 'on_duty_borrowed'
     OR v_m.review_status IS DISTINCT FROM 'borrowed' THEN
    RETURN jsonb_build_object('status', 'not_borrowed');
  END IF;
  IF v_m.returned_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_returned', 'guard_id', v_guard);   -- the idempotent double click
  END IF;
  IF v_open >= 2 THEN
    RETURN jsonb_build_object('status', 'other_open_loan', 'open_loans', v_open);   -- nothing was written, no timestamp was read
  END IF;

  -- ---- e. the sole open loan, restorable (O20 (b) + (c)) -----------------------------------------------------------------------
  IF v_m.prior_status IS NOT NULL AND v_m.prior_status <> 'borrowed'
     AND v_cur_status = 'borrowed'
     AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_m.borrowed_to_detachment_id, v_m.prior_detachment_id) THEN
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_m.prior_detachment_id);
    IF v_conf IS NOT NULL THEN
      IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;
    END IF;
    v_dest := CASE WHEN v_unassigned IS NOT NULL THEN NULL ELSE v_m.prior_detachment_id END;

    UPDATE public.employees e SET status = 'on_duty', detachment_id = v_dest WHERE e.id = v_guard;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor
     WHERE m.id = p_movement_id AND m.returned_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';   -- rolls the employee write back too
    END IF;

    RETURN jsonb_build_object('status', 'returned', 'guard_id', v_guard, 'restored_detachment_id', v_dest)
           || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
  END IF;

  -- ---- f. the sole open loan, NOT restorable: stamp only; the guard is left exactly as they are -----------------------------
  UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor
   WHERE m.id = p_movement_id AND m.returned_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('status', 'stamped', 'guard_id', v_guard);
END
$$;


COMMENT ON FUNCTION public.gm_return_borrowed(uuid, boolean) IS
  'Atomic manual Return now (#1778 3a, replaced in PR 4b B): actor gate (42501); locks the guard employees row, then the guard''s open loans ORDER BY id, then the loan. Two or more open loans -> other_open_loan (+open_loans), nothing written. The sole open loan: restorable (prior_status not NULL / borrowed AND the guard is in the loan''s state) -> asks gm_closed_store_conflict, writes status on_duty + store (NULL when p_unassign_if_store_closed was honored) and returned_at/returned_by together -> returned; otherwise stamps returned_at/returned_by only, the guard untouched -> stamped. Also already_returned / not_borrowed / conflict store_closed. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.gm_return_borrowed(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(uuid, boolean) TO authenticated, service_role;

-- ============================================================================================================
-- 5. Reverse reconciliation: status_change_unfiled under the RESTORED rule, for the dates the two rules disagree on (column still present)
-- ============================================================================================================
-- the helper of M2 rewritten to the restored (old instant + actor) predicate; it stays until step 7 and is the ONE helper both directions use
CREATE OR REPLACE FUNCTION public._recompute_status_change_unfiled(p_date date)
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
      -- (d) the borrowed -> on_duty flip of a loan return: cron_return_due_borrowed (no actor) or the actor who pressed Return now
      -- (gm_return_borrowed stamps returned_by = auth.uid() in the same transaction). One transaction: now() is BOTH changed_at's DEFAULT and
      -- returned_at. No foreign key on either actor column, so deleting the admin's account changes nothing here (20261118120300).
      AND NOT (a.old_status = 'borrowed' AND a.new_status = 'on_duty' AND EXISTS (
        SELECT 1 FROM guard_movement_reports l
         WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at
           AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)))
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app' AND metric_key = 'status_change_unfiled';
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public._recompute_status_change_unfiled(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._recompute_status_change_unfiled(date) TO service_role;

-- replay-ok: hand-run script, never replayed; the difference set is empty on a database without loans.
DO $reverse_reconcile$
DECLARE
  v_dates date[];
  v_count integer;
  d       date;
BEGIN
  SET LOCAL lock_timeout = '10s';
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND attname = 'return_status_audit_id' AND NOT attisdropped) THEN
    RAISE NOTICE 'loan follow-ups rollback: the link column is already gone (a re-run), nothing to reconcile';
    RETURN;
  END IF;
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
    RAISE NOTICE 'loan follow-ups rollback: the link rule and the restored rule classify every loan-return flip alike (difference set empty), nothing to recompute';
    RETURN;
  END IF;
  RAISE NOTICE 'loan follow-ups rollback: % flip(s) classified differently by the link and the restored rule; recomputing status_change_unfiled for PHT date(s) %',
    v_count, (SELECT string_agg(DISTINCT u::text, ', ' ORDER BY u::text) FROM unnest(v_dates) u);
  FOR d IN SELECT DISTINCT u FROM unnest(v_dates) u ORDER BY u LOOP
    PERFORM public._recompute_status_change_unfiled(d);
  END LOOP;
END
$reverse_reconcile$;

-- ============================================================================================================
-- 6. The guard, the run-result table, then the column (never CASCADE)
-- ============================================================================================================
DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_return_audit_link ON public.guard_movement_reports;
DROP FUNCTION IF EXISTS public.guard_movement_reports_guard_return_audit_link();
DROP TABLE IF EXISTS public.cron_run_result_history;   -- #2063 (20261201120000): a no-op when that migration was never applied
DROP TABLE IF EXISTS public.cron_run_results;
ALTER TABLE public.guard_movement_reports DROP COLUMN IF EXISTS return_status_audit_id;

-- ============================================================================================================
-- 7. The reconciliation helper goes LAST
-- ============================================================================================================
DROP FUNCTION IF EXISTS public._recompute_status_change_unfiled(date);

-- ============================================================================================================
-- 8. Postconditions: the effect, not the ledger
-- ============================================================================================================
DO $verify_rollback$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     text;
  v_prosrc text;
BEGIN
  -- the restored bodies and comments, byte for byte (md5)
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) <> '66d7645aa29c8ed954fd41466c3f1c33' THEN problems := problems || 'compute prosrc md5 is not the 20261118120300 one'::text; END IF;
  IF md5(coalesce(obj_description('public.compute_deployment_stats(date)'::regprocedure, 'pg_proc'), '')) <> '4ab6faf58a6818c4c01863a57b0cfdcf' THEN problems := problems || 'compute comment is not the 20261118120300 one'::text; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.cron_return_due_borrowed()'::regprocedure) <> 'bd121b792db662483f2f80d851dcd4c5' THEN problems := problems || 'cron prosrc md5 is not the 20261122120000 one'::text; END IF;
  IF md5(coalesce(obj_description('public.cron_return_due_borrowed()'::regprocedure, 'pg_proc'), '')) <> '8422602bb83fca6279f841f7f319b643' THEN problems := problems || 'cron comment is not the 20261122120000 one'::text; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.gm_return_borrowed(uuid, boolean)'::regprocedure) <> 'ff39c7f0bb1400c44d482e628083ae74' THEN problems := problems || 'gm_return_borrowed prosrc md5 is not the 20261118120100 one'::text; END IF;
  IF md5(coalesce(obj_description('public.gm_return_borrowed(uuid, boolean)'::regprocedure, 'pg_proc'), '')) <> 'b0573ba1cc8ae657f85fdef501b628d0' THEN problems := problems || 'gm_return_borrowed comment is not the 20261118120100 one'::text; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public._deployment_stat_loan_day_counts(date)'::regprocedure) <> '0ea9f392f0f22cfbfeace0cd8932ef40'
     OR pg_get_function_result('public._deployment_stat_loan_day_counts(date)'::regprocedure) <> 'TABLE(metric_key text, value numeric)' THEN problems := problems || 'the helper is not the 20261118120300 (metric_key, value) one'::text; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public._backfill_loan_figures(date, date)'::regprocedure) <> 'af9f506d4d025dee8192d00e9ff5bcb3' THEN problems := problems || '_backfill_loan_figures prosrc md5 is not the 20261118120300 one'::text; END IF;

  -- settings and ACLs carried (h28, h33)
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure AND p.prosecdef AND p.proconfig = ARRAY['search_path=public', 'lock_timeout=5s']) THEN
    problems := problems || 'compute lost a SET clause or SECURITY DEFINER'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.cron_return_due_borrowed()'::regprocedure AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'cron_return_due_borrowed lost a SET clause or SECURITY DEFINER'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.gm_return_borrowed(uuid, boolean)'::regprocedure AND NOT p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2) THEN
    problems := problems || 'gm_return_borrowed lost a SET clause or became SECURITY DEFINER'::text; END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.compute_deployment_stats(date)', 'public._deployment_stat_loan_day_counts(date)', 'public._backfill_loan_figures(date, date)', 'public.cron_return_due_borrowed()'] LOOP
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') OR has_function_privilege('anon', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn::regprocedure AND x.grantee = 0) THEN
      problems := problems || (v_fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('authenticated', 'public.gm_return_borrowed(uuid, boolean)', 'EXECUTE') OR NOT has_function_privilege('service_role', 'public.gm_return_borrowed(uuid, boolean)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.gm_return_borrowed(uuid, boolean)', 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = 'public.gm_return_borrowed(uuid, boolean)'::regprocedure AND x.grantee = 0) THEN
    problems := problems || 'gm_return_borrowed is not EXECUTE-able by authenticated + service_role only'::text; END IF;

  -- the objects of M1 / M2 are gone
  IF to_regclass('public.cron_run_results') IS NOT NULL THEN problems := problems || 'cron_run_results still exists'::text; END IF;
  IF to_regclass('public.cron_run_result_history') IS NOT NULL THEN problems := problems || 'cron_run_result_history still exists'::text; END IF;
  IF to_regprocedure('public.guard_movement_reports_guard_return_audit_link()') IS NOT NULL THEN problems := problems || 'the link guard function still exists'::text; END IF;
  IF to_regprocedure('public._recompute_status_change_unfiled(date)') IS NOT NULL THEN problems := problems || '_recompute_status_change_unfiled still exists'::text; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_guard_movement_reports_guard_return_audit_link') THEN problems := problems || 'the link guard trigger still exists'::text; END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND attname = 'return_status_audit_id' AND NOT attisdropped) THEN problems := problems || 'the return_status_audit_id column still exists'::text; END IF;
  IF EXISTS (SELECT 1 FROM public.deployment_stat_daily WHERE source = 'app' AND metric_key IN ('loans_started', 'loans_returned') AND dim LIKE 'det:%') THEN problems := problems || 'det:% rows remain'::text; END IF;
  -- returned_by stays
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND attname = 'returned_by' AND NOT attisdropped) THEN problems := problems || 'returned_by was dropped (it must stay)'::text; END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'loan follow-ups rollback postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_rollback$;

COMMIT;
