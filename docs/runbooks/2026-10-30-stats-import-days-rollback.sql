-- Rollback for docs/brainstorms/2026-10-30-stats-import-days-design.md (PR #1604): weekly-import spread + quiet-day zeros.
-- A HAND-RUN script for the owner. It is NOT a migration: it is never applied by the pipeline, `supabase db push` or replay.
--
-- WHEN TO USE. Only if the statistics must go back to the numbers and tables they had before 20261103140000 / 20261103140100
-- (for example the spread estimates are judged wrong and nobody wants them on the page while they are fixed). Revert the app code
-- FIRST (or in the same breath): the new code also works on the old schema (D10), the OLD code must never see the new data, so the
-- order is: revert/redeploy the app, then run this file. Run it in the Supabase SQL editor or psql as a role that owns the
-- objects (postgres); the Supabase MCP refuses a top-level DROP, so do not paste it into execute_sql / apply_migration.
--
-- WHAT IT DOES, in ONE transaction (any failed step, including the final postcondition, rolls everything back):
--   1. compute_deployment_stats(date)   restored to the 20261012120100 body, verbatim (SECURITY DEFINER, SET search_path = public,
--                                       ACL postgres + service_role). prosrc md5 must be 42b608e157a14bc779eabe5087b34fdd.
--   2. v_deployment_stat_events         dropped and re-created from 20260904110000, verbatim, WITH (security_invoker = true), then
--                                       REVOKE ALL FROM anon, authenticated, PUBLIC / GRANT SELECT TO service_role (a plain CREATE OR REPLACE would
--                                       keep the three appended columns; DROP + CREATE is the only way back). pg_get_viewdef md5 must be
--                                       4828b15f3179e151068e331dcb732014.
--                                       Also puts back the pre-migration comment on v_deployment_stat_coverage (20260817140000).
--   3. drops deployment_stat_events_for_day(date), _deployment_stat_event_rows(date, date), _deployment_stat_import_windows(),
--      _deployment_stat_zero_floor().
--   4. drops trigger trg_roster_import_movement_record + roster_import_movement_record(), begin_roster_import_run(),
--      finish_roster_import_run(bigint, boolean) (and the one-argument version of an earlier revision of the migration, if a database
--      ever had it). (The import runner tolerates the RPCs being absent.)
--   5. _reseed_employees_run(jsonb, boolean) restored to the 20260812153000 body, verbatim (SECURITY DEFINER, SET search_path TO 'public',
--      SET statement_timeout TO '600s', ACL postgres + service_role); _reseed_trusted_awol_date(date, date, date, date) dropped.
--      prosrc md5 must be a90c7c33282d3f45976ea6e0137e6ad8. New imports go back to dating every movement with the run day.
--   6. recomputes every statistics day from 2026-08-13 (the zero floor) to yesterday (Manila) with the restored function. The old function
--      deletes ALL of a day's source = 'app' rows before writing, so no zero row, no estimated value and no import-state-derived figure survives
--      that the old function would not write itself. Sheet and manual rows are untouched.
--   7. a postcondition block re-checks the three md5s, the view options and ACLs, the dropped objects and `estimated = 0` on every row,
--      and raises (rolling everything back) if any of it is off.
--
-- WHAT STAYS (inert, on purpose). deployment_stat_daily.estimated (all 0 after step 6, CHECK kept), roster_import_runs (incl. ok),
-- roster_import_movements (incl. sheet_dated, import_effective_date) and deployment_stat_import_state with the rows already in them: nothing writes or reads them any more
-- (the old function does not touch them), and dropping them would destroy the provenance a later re-apply would need. If the NEW app code is
-- still deployed it would read stale import-state rows; revert it first (see WHEN TO USE). Re-applying 20261103140000 / 20261103140100 later
-- is safe (they are idempotent over these tables) and recomputes floor -> yesterday itself.
--
-- HOW TO VERIFY AFTER RUNNING (read-only; the script already checks all of it before COMMIT):
--   select md5(prosrc) from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure;  -- 42b608e157a14bc779eabe5087b34fdd
--   select md5(pg_get_viewdef('public.v_deployment_stat_events'::regclass));                              -- 4828b15f3179e151068e331dcb732014
--   select md5(prosrc) from pg_proc where oid = 'public._reseed_employees_run(jsonb,boolean)'::regprocedure; -- a90c7c33282d3f45976ea6e0137e6ad8
--   select reloptions from pg_class where oid = 'public.v_deployment_stat_events'::regclass;              -- {security_invoker=true}
--   select count(*) from public.deployment_stat_daily where estimated <> 0;                               -- 0
--   select count(*) from public.deployment_stat_daily where source = 'app' and day >= '2026-08-13' and metric_key = 'accessibility_filed' and value = 0; -- 0
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '15min';

-- ============================================================================================================
-- 1. compute_deployment_stats: the 20261012120100 body, verbatim
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows integer;
BEGIN
  -- Idempotent recompute: only this day's app rows are replaced. Sheet and
  -- manual rows for the same day survive (source is part of the PK).
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  ---------------------------------------------------------------------------
  -- 1. Movement events — counted on the day they HAPPENED (stat_day of
  --    v_deployment_stat_events: effective_date for applied movements,
  --    expected_return + 1 for awol_unverified, the roster sheet's exit date
  --    for sheet-only exits). Until 2026-09-04 this block read
  --    employees_status_audit by changed_at — the day the status was TYPED —
  --    see the header of 20260904110000_deployment_stats_event_day_key.sql.
  --    Emitted only when the day has at least one event, so a day the app
  --    was not recording movements reads as "no data" rather than a wall of
  --    real zeros (the Jul 27 – Aug 12 2026 filing gap is the known case).
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM v_deployment_stat_events WHERE stat_day = p_date) THEN
    -- 1a. Fixed scalar metrics — one count per event of the type, both event
    --     sources. The backout sub-dims need the status left behind, which
    --     only a filed movement carries: a sheet-only backout counts in
    --     'total' and in none of interview/ojt/other (the split can undercount
    --     the total, exactly like the suspension buckets).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH ev AS (
      SELECT movement_type, prior_status, event_source
      FROM v_deployment_stat_events
      WHERE stat_day = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE movement_type = 'resigned')            AS resigned,
        count(*) FILTER (WHERE movement_type = 'dismissed')           AS dismissed,
        count(*) FILTER (WHERE movement_type = 'awol_notice_sent')    AS awol_1st,
        count(*) FILTER (WHERE movement_type = 'awol_permanent')      AS awol_4th,
        count(*) FILTER (WHERE movement_type = 'suspended')           AS suspension,
        count(*) FILTER (WHERE movement_type = 'under_investigation') AS under_inv,
        count(*) FILTER (WHERE movement_type = 'deceased')            AS deceased,
        count(*) FILTER (WHERE movement_type = 'backout'
                           AND prior_status = 'for_interview')       AS bo_interview,
        count(*) FILTER (WHERE movement_type = 'backout'
                           AND prior_status = 'for_ojt')             AS bo_ojt,
        count(*) FILTER (WHERE movement_type = 'backout'
                           AND event_source = 'movement'
                           AND prior_status IS DISTINCT FROM 'for_interview'
                           AND prior_status IS DISTINCT FROM 'for_ojt') AS bo_other,
        count(*) FILTER (WHERE movement_type = 'backout')             AS bo_total
      FROM ev
    )
    SELECT p_date, v.metric_key, v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('resigned',            'total',     c.resigned::numeric),
      ('dismissed',           'total',     c.dismissed::numeric),
      ('awol_notice',         '1st',       c.awol_1st::numeric),
      ('awol_notice',         '4th',       c.awol_4th::numeric),
      ('suspension',          'total',     c.suspension::numeric),
      ('under_investigation', 'total',     c.under_inv::numeric),
      ('deceased',            'total',     c.deceased::numeric),
      ('backout',             'interview', c.bo_interview::numeric),
      ('backout',             'ojt',       c.bo_ojt::numeric),
      ('backout',             'other',     c.bo_other::numeric),
      ('backout',             'total',     c.bo_total::numeric)
    ) AS v(metric_key, dim, value);

    -- 1b. movement_in — one dim per status left behind by a movement INTO
    --     duty (an assignment order or borrowing from a status that was not
    --     on duty; an AO for a guard already on duty is a transfer, not a
    --     movement in). Filed movements only — a sheet-only exit has no
    --     prior status. 'on duty' = ('on_duty','borrowed'), mirroring
    --     EMPLOYEE_ON_DUTY_COUNTED_STATUSES in lib/employee-statuses.ts.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'movement_in',
           CASE WHEN GROUPING(prior_status) = 1 THEN 'total' ELSE prior_status END,
           count(*), 'app'
    FROM v_deployment_stat_events
    WHERE stat_day = p_date
      AND event_source = 'movement'
      AND target_status IN ('on_duty', 'borrowed')
      AND prior_status NOT IN ('on_duty', 'borrowed')
      AND prior_status IS NOT NULL
    GROUP BY GROUPING SETS ((prior_status), ());

    -- 1c. movement_out — one dim per status a movement OUT of duty moved the
    --     guard to (the movement type itself).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'movement_out',
           CASE WHEN GROUPING(target_status) = 1 THEN 'total' ELSE target_status END,
           count(*), 'app'
    FROM v_deployment_stat_events
    WHERE stat_day = p_date
      AND event_source = 'movement'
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
  --     dims never depend on it. Each split is emitted (zeros included)
  --     whenever the day has >= 1 answered row; a day with none emits nothing
  --     (absent = no data, not zero).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH r AS (
    SELECT
      count(*) FILTER (WHERE desirable)     AS des,
      count(*) FILTER (WHERE NOT desirable) AS undes
    FROM v_deployment_stat_events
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
    FROM v_deployment_stat_events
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
    FROM v_deployment_stat_events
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
  --     behind them (no guard_movement_reports row reviewed within two
  --     minutes of the flip): the weekly roster reseed and manual profile
  --     edits. They carry no movement date, so they count on the day they
  --     were RECORDED, as their own metric — never as movement_in/out.
  --     Exits among them ARE dated by the sheet and are counted above (source
  --     (B) of v_deployment_stat_events); returns to duty, suspensions and
  --     notices among them appear nowhere else. Guarded like the old audit
  --     block: emitted only when the day has >= 1 audit row.
  ---------------------------------------------------------------------------
  IF EXISTS (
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
      AND NOT EXISTS (
        SELECT 1 FROM guard_movement_reports m
        WHERE m.guard_id = a.employee_id
          AND m.reviewed_at BETWEEN a.changed_at - interval '2 minutes'
                                AND a.changed_at + interval '2 minutes'
      )
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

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
  HAVING count(*) > 0;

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

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.compute_deployment_stats(date) IS
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Movement metrics count events on the day they happened (v_deployment_stat_events.stat_day — effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded. Also emits the movement-derived dims: resigned desirable/undesirable, dismissed may_reapply/blacklisted (answered checkboxes only) and suspension 5d/10d/15d/over_15d. Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- ============================================================================================================
-- 2. v_deployment_stat_events: DROP, then the 20260904110000 definition, verbatim
-- ============================================================================================================
DROP VIEW IF EXISTS public.v_deployment_stat_events;

CREATE OR REPLACE VIEW public.v_deployment_stat_events
WITH (security_invoker = true) AS
  -- (A) applied movements. 'flagged' applies like acknowledged
  -- (isApplyingTransition, lib/movements/status-transitions.ts);
  -- back_to_duty / approved_back_to_duty never flip a status; cancelled and
  -- withdrawn revert it. applied_to_status is NOT used: 31 cancelled rows
  -- still carry it as true.
  SELECT
    'movement'::text            AS event_source,
    m.id                        AS movement_id,
    m.guard_id,
    m.movement_type,
    CASE
      WHEN m.movement_type = 'awol_unverified'
        THEN COALESCE(m.expected_return + 1,
                      (m.reviewed_at AT TIME ZONE 'Asia/Manila')::date,
                      m.effective_date)
      ELSE m.effective_date
    END                         AS stat_day,
    m.prior_status,
    -- employees.status the movement moves the guard TO — the SQL mirror of
    -- statusForMovement() in lib/movements/status-transitions.ts. Change both.
    CASE m.movement_type
      WHEN 'request_back_to_duty' THEN NULL
      WHEN 'assignment_order'     THEN 'on_duty'
      WHEN 'on_duty_borrowed'     THEN 'borrowed'
      ELSE m.movement_type
    END                         AS target_status,
    m.desirable,
    m.may_reapply,
    m.effective_date,
    m.expected_return
  FROM public.guard_movement_reports m
  WHERE m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')

  UNION ALL

  -- (B) sheet-dated exits with no movement behind them. exit_movement_id is
  -- NOT a reliable link (set on 35 of 39 resignation movements' episodes, and
  -- on 12 xls_import episodes that also have a movement), so the
  -- de-duplication is by fact: an applied movement of the same type for the
  -- same guard whose effective_date falls inside the episode (a resignation
  -- filed in advance can post-date the close by a few days, hence + 30).
  SELECT
    'sheet_exit'::text          AS event_source,
    NULL::uuid                  AS movement_id,
    e.employee_id               AS guard_id,
    e.exit_reason               AS movement_type,
    e.end_date                  AS stat_day,
    NULL::text                  AS prior_status,
    e.exit_reason               AS target_status,
    NULL::boolean               AS desirable,
    NULL::boolean               AS may_reapply,
    e.end_date                  AS effective_date,
    NULL::date                  AS expected_return
  FROM public.employee_employment_episodes e
  WHERE e.end_date IS NOT NULL
    AND e.exit_reason IN ('resigned', 'dismissed', 'backout', 'awol_permanent')
    AND NOT EXISTS (
      SELECT 1 FROM public.guard_movement_reports m
      WHERE m.guard_id = e.employee_id
        AND m.movement_type = e.exit_reason
        AND m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
        AND m.effective_date BETWEEN COALESCE(e.start_date, e.end_date - 120)
                                 AND e.end_date + 30
    );

COMMENT ON VIEW public.v_deployment_stat_events IS
  'Deployment Statistics event feed: applied guard movements on their effective date (awol_unverified on expected_return + 1) plus roster-sheet-dated exits (employment episodes closed without a matching movement) on the sheet''s exit date. stat_day is the day the event counts on. Read by compute_deployment_stats() and the deployment-stats-daily route''s source check.';

REVOKE ALL ON public.v_deployment_stat_events FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.v_deployment_stat_events TO service_role;

-- v_deployment_stat_coverage keeps its definition, ACL and options; only 20261103140000 replaced its comment (F11, "days" now includes the
-- zero-filled days). Put back the text 20260817140000 set. COMMENT ON is idempotent.
COMMENT ON VIEW public.v_deployment_stat_coverage IS
  'Per-metric, per-source coverage summary of deployment_stat_daily (distinct days + first/last day). Feeds the Data Coverage panel on /dashboard/admin/deployment/statistics.';

-- ============================================================================================================
-- 3. the helpers the new view and compute were built on
-- ============================================================================================================
DROP FUNCTION IF EXISTS public.deployment_stat_events_for_day(date);
DROP FUNCTION IF EXISTS public._deployment_stat_event_rows(date, date);
DROP FUNCTION IF EXISTS public._deployment_stat_import_windows();
DROP FUNCTION IF EXISTS public._deployment_stat_zero_floor();

-- ============================================================================================================
-- 4. import provenance: trigger, its function, the begin/finish RPCs
-- ============================================================================================================
DROP TRIGGER IF EXISTS trg_roster_import_movement_record ON public.guard_movement_reports;
DROP FUNCTION IF EXISTS public.roster_import_movement_record();
DROP FUNCTION IF EXISTS public.begin_roster_import_run();
DROP FUNCTION IF EXISTS public.finish_roster_import_run(bigint, boolean);
DROP FUNCTION IF EXISTS public.finish_roster_import_run(bigint);   -- the earlier one-argument version, only if some database ever had it

-- ============================================================================================================
-- 5. _reseed_employees_run: the 20260812153000 body, verbatim (both SET clauses), then the helper goes
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '600s'
AS $function$
DECLARE
  v_direct    int := 0;
  v_prev      int := 0;
  v_name      int := 0;
  v_inserted  int := 0;
  v_changes   jsonb := '{}'::jsonb;
  v_status_tr jsonb := '[]'::jsonb;
  v_samp_stat jsonb := '[]'::jsonb;
  v_samp_det  jsonb := '[]'::jsonb;
  v_code_supp int := 0;
  v_samp_code jsonb := '[]'::jsonb;
  v_samp_exit jsonb := '[]'::jsonb;
  v_exit_ins  int := 0;
  v_post      jsonb := null;
  v_terminal  text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  -- prior-code marker bookkeeping (see header)
  v_marker_ins int := 0;
  v_resyncs    int := 0;
  v_lost       int := 0;
  -- movement filing (2026-08-12 root-cause fix — see header)
  v_system_actor uuid   := '00000000-0000-0000-0000-0000000005a5';
  v_run_date     date   := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_out_statuses text[] := ARRAY[
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
    'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_would   int   := 0;
  v_mv_filed   int   := 0;
  v_mv_no_det  int   := 0;
  v_mv_dup     int   := 0;
  v_samp_mv    jsonb := '[]'::jsonb;
BEGIN
  CREATE TEMP TABLE _roster_in (
    row_id              serial PRIMARY KEY,
    name                text,
    guard_code          text,
    prev_codes          text[] NOT NULL DEFAULT '{}',
    status              text,
    birth_date          date,
    height_feet         int,
    height_inches       int,
    gender              text,
    civil_status        text,
    religion            text,
    educational_attainment text,
    contact_number      text,
    email               text,
    street              text,
    city                text,
    date_hired          date,
    sss_number          text,
    bir_tin             text,
    philhealth_prn      text,
    atm_number          text,
    net_worth           numeric,
    detachment_id       uuid,
    date_resigned       date,
    date_dismissed      date,
    date_backed_out     date,
    awol_date           date,
    matched_employee_id uuid,
    match_via           text,
    -- The employee's previous_guard_codes as they stood BEFORE this run, the
    -- code the prev_code branch is about to rename away, and (apply only) the
    -- id of the employee this row INSERTed. All three feed the marker set.
    prev_before          text[] NOT NULL DEFAULT '{}',
    superseded_code      text,
    inserted_employee_id uuid
  ) ON COMMIT DROP;

  -- One row per (employee, code) that must end this run visible in the array.
  CREATE TEMP TABLE _prior_code_desired (
    employee_id uuid,
    row_id      int,
    code        text
  ) ON COMMIT DROP;

  -- One row per guard whose sheet status moves them ONTO an out-guard status
  -- (movement filing, see header). Populated BEFORE the apply UPDATEs so
  -- old_status/old_det are the real pre-run values.
  CREATE TEMP TABLE _movement_targets (
    employee_id uuid PRIMARY KEY,
    new_status  text NOT NULL,
    old_status  text,
    old_det     uuid,
    new_det     uuid
  ) ON COMMIT DROP;

  INSERT INTO _roster_in (
    name, guard_code, prev_codes, status, birth_date, height_feet, height_inches,
    gender, civil_status, religion, educational_attainment, contact_number, email,
    street, city, date_hired, sss_number, bir_tin, philhealth_prn, atm_number,
    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date
  )
  SELECT
    NULLIF(r->>'name',''),
    NULLIF(r->>'guard_code',''),
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(r->'prev_codes')), '{}')::text[],
    NULLIF(r->>'status',''),
    NULLIF(r->>'birth_date','')::date,
    NULLIF(r->>'height_feet','')::int,
    NULLIF(r->>'height_inches','')::int,
    NULLIF(r->>'gender',''),
    NULLIF(r->>'civil_status',''),
    NULLIF(r->>'religion',''),
    NULLIF(r->>'educational_attainment',''),
    NULLIF(r->>'contact_number',''),
    NULLIF(r->>'email',''),
    NULLIF(r->>'street',''),
    NULLIF(r->>'city',''),
    NULLIF(r->>'date_hired','')::date,
    NULLIF(r->>'sss_number',''),
    NULLIF(r->>'bir_tin',''),
    NULLIF(r->>'philhealth_prn',''),
    NULLIF(r->>'atm_number',''),
    NULLIF(r->>'net_worth','')::numeric,
    NULLIF(r->>'detachment_id','')::uuid,
    NULLIF(r->>'date_resigned','')::date,
    NULLIF(r->>'date_dismissed','')::date,
    NULLIF(r->>'date_backed_out','')::date,
    NULLIF(r->>'awol_date','')::date
  FROM jsonb_array_elements(payload) r;

  UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
  FROM public.employees e
  WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'prev_code'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON e.guard_code = ANY(i2.prev_codes)
    WHERE i2.matched_employee_id IS NULL
      AND i2.guard_code IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
    ORDER BY i2.row_id, e.guard_code DESC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'name'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON lower(trim(e.full_name)) = lower(trim(i2.name))
    WHERE i2.matched_employee_id IS NULL
      AND i2.name IS NOT NULL
      AND (
        i2.guard_code IS NULL
        OR NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
      )
    ORDER BY i2.row_id, e.created_at ASC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.email = i.email
        AND (i.matched_employee_id IS NULL OR e.id <> i.matched_employee_id)
    );

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND i.row_id > (
      SELECT MIN(i2.row_id) FROM _roster_in i2 WHERE i2.email = i.email
    );

  -- ── prior-code markers: snapshot ──────────────────────────────────────────
  -- Must run BEFORE the apply block, which mutates both of the things captured
  -- here (previous_guard_codes on every branch, guard_code on prev_code).
  UPDATE _roster_in i SET
    prev_before     = COALESCE(e.previous_guard_codes, '{}'),
    superseded_code = CASE WHEN i.match_via = 'prev_code'
                            AND e.guard_code IS NOT NULL
                            AND e.guard_code <> i.guard_code
                           THEN e.guard_code END
  FROM public.employees e
  WHERE e.id = i.matched_employee_id;

  -- Desired set, matched rows: pre-run array ∪ sheet prev_codes ∪ the
  -- superseded code, minus the code the employee will END the run with, minus
  -- codes that already have a backing closed episode (same guard as
  -- 20260728010600). Note the final-code test mirrors the apply UPDATEs: the
  -- prev_code branch ends on i.guard_code, every other branch keeps e.guard_code
  -- (name-matched rows deliberately do NOT adopt the sheet code — invariant #16).
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT i.matched_employee_id, i.row_id, c.code
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  CROSS JOIN LATERAL unnest(
    i.prev_before
    || COALESCE(i.prev_codes, '{}'::text[])
    || CASE WHEN i.superseded_code IS NOT NULL THEN ARRAY[i.superseded_code] ELSE '{}'::text[] END
  ) AS c(code)
  WHERE c.code IS NOT NULL AND c.code <> ''
    AND c.code <> CASE WHEN i.match_via = 'prev_code' THEN i.guard_code
                       ELSE COALESCE(e.guard_code, '') END
    AND NOT EXISTS (
      SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = i.matched_employee_id
        AND ep.guard_code = c.code
        AND ep.exit_reason IS NOT NULL);

  -- Desired set, rows about to be INSERTed: the employee id is unknown until
  -- apply (resolved below), and a brand-new employee has no closed episodes, so
  -- every non-empty prev_code needs a marker. Without one, _episode_open_on_insert
  -- wipes the array inside the INSERT itself.
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT NULL::uuid, i.row_id, c.code
  FROM _roster_in i
  CROSS JOIN LATERAL unnest(COALESCE(i.prev_codes, '{}'::text[])) AS c(code)
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND c.code IS NOT NULL AND c.code <> ''
    AND c.code IS DISTINCT FROM i.guard_code;

  -- Prospective count; replaced with the real ROW_COUNT on apply.
  SELECT count(*) INTO v_marker_ins
  FROM (
    SELECT DISTINCT COALESCE(employee_id::text, 'row:' || row_id) AS k, code
    FROM _prior_code_desired
  ) m;

  SELECT
    COUNT(*) FILTER (WHERE match_via = 'direct'),
    COUNT(*) FILTER (WHERE match_via = 'prev_code'),
    COUNT(*) FILTER (WHERE match_via = 'name'),
    COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                     AND (guard_code IS NOT NULL OR name IS NOT NULL))
  INTO v_direct, v_prev, v_name, v_inserted
  FROM _roster_in;

  SELECT jsonb_build_object(
    'matched',          count(*),
    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'gender',           count(*) FILTER (WHERE i.gender IS NOT NULL AND i.gender IS DISTINCT FROM e.gender),
    'civil_status',     count(*) FILTER (WHERE i.civil_status IS NOT NULL AND i.civil_status IS DISTINCT FROM e.civil_status),
    'religion',         count(*) FILTER (WHERE i.religion IS NOT NULL AND i.religion IS DISTINCT FROM e.religion),
    'birth_date',       count(*) FILTER (WHERE i.birth_date IS NOT NULL AND i.birth_date IS DISTINCT FROM e.birth_date),
    'educational_attainment', count(*) FILTER (WHERE i.educational_attainment IS NOT NULL AND i.educational_attainment IS DISTINCT FROM e.educational_attainment),
    'contact_number',   count(*) FILTER (WHERE i.contact_number IS NOT NULL AND i.contact_number IS DISTINCT FROM e.contact_number),
    'email',            count(*) FILTER (WHERE i.email IS NOT NULL AND i.email IS DISTINCT FROM e.email),
    'sss_number',       count(*) FILTER (WHERE i.sss_number IS NOT NULL AND i.sss_number IS DISTINCT FROM e.sss_number),
    'bir_tin',          count(*) FILTER (WHERE i.bir_tin IS NOT NULL AND i.bir_tin IS DISTINCT FROM e.bir_tin),
    'philhealth_prn',   count(*) FILTER (WHERE i.philhealth_prn IS NOT NULL AND i.philhealth_prn IS DISTINCT FROM e.philhealth_prn),
    'atm_number',       count(*) FILTER (WHERE i.atm_number IS NOT NULL AND i.atm_number IS DISTINCT FROM e.atm_number),
    'net_worth',        count(*) FILTER (WHERE i.net_worth IS NOT NULL AND i.net_worth IS DISTINCT FROM e.net_worth),
    'start_date',       count(*) FILTER (WHERE i.date_hired IS NOT NULL AND i.date_hired IS DISTINCT FROM e.start_date),
    'end_date',         count(*) FILTER (WHERE (CASE
                                             WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                             THEN COALESCE(public._reseed_exit_date(
                                                    COALESCE(i.status, e.status),
                                                    COALESCE(i.date_hired, e.start_date),
                                                    i.date_resigned, i.date_dismissed,
                                                    i.date_backed_out, i.awol_date), e.end_date)
                                             ELSE NULL END) IS DISTINCT FROM e.end_date),
    'height',           count(*) FILTER (WHERE (i.height_feet IS NOT NULL AND i.height_feet IS DISTINCT FROM e.height_feet)
                                            OR (i.height_inches IS NOT NULL AND i.height_inches IS DISTINCT FROM e.height_inches))
  )
  INTO v_changes
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id;

  SELECT COALESCE(jsonb_agg(t ORDER BY (t->>'n')::int DESC), '[]'::jsonb)
  INTO v_status_tr
  FROM (
    SELECT jsonb_build_object('from', e.status, 'to', i.status, 'n', count(*)) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    GROUP BY e.status, i.status
    ORDER BY count(*) DESC
    LIMIT 40
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_stat
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', e.status, 'new', i.status) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_det
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', od.name, 'new', nd.name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    LEFT JOIN public.detachments od ON od.id = e.detachment_id
    LEFT JOIN public.detachments nd ON nd.id = i.detachment_id
    WHERE i.detachment_id IS NOT NULL
      AND e.detachment_id IS NOT NULL
      AND i.detachment_id <> e.detachment_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_exit
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'status', COALESCE(i.status, e.status),
                              'old', e.end_date, 'new', x.d,
                              'days_off', CASE WHEN e.end_date IS NOT NULL
                                               THEN x.d - e.end_date END) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    CROSS JOIN LATERAL (
      SELECT public._reseed_exit_date(
               COALESCE(i.status, e.status),
               COALESCE(i.date_hired, e.start_date),
               i.date_resigned, i.date_dismissed, i.date_backed_out, i.awol_date) AS d
    ) x
    WHERE x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date
    ORDER BY (CASE WHEN e.end_date IS NULL THEN 0 ELSE abs(x.d - e.end_date) END) DESC,
             e.guard_code
    LIMIT 25
  ) s;

  -- Movement filing targets: sheet moves a MATCHED guard onto one of the 13
  -- out-guard tracker statuses (IS DISTINCT FROM → real change only, so the
  -- pre-existing orphan stock is untouched). Runs in the report section, i.e.
  -- before IF p_apply, so e.status/e.detachment_id are pre-apply values —
  -- both for the prior_* snapshot and for the dry-run would_file count.
  INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det)
  SELECT i.matched_employee_id, i.status, e.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id)
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.status IS NOT NULL
    AND i.status IS DISTINCT FROM e.status
    AND i.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL),
    count(*) FILTER (WHERE t.new_det IS NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NOT NULL)
  INTO v_mv_would, v_mv_no_det, v_mv_dup
  FROM _movement_targets t
  LEFT JOIN LATERAL (
    SELECT r.id FROM public.guard_movement_reports r
    WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
      AND r.effective_date = v_run_date AND r.duplicate_of IS NULL
    LIMIT 1
  ) d ON true;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_mv
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', t.new_status, 'from', t.old_status) AS x
    FROM _movement_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT count(*) INTO v_exit_ins
  FROM _roster_in i
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                                 i.date_resigned, i.date_dismissed,
                                 i.date_backed_out, i.awol_date) IS NOT NULL;

  SELECT count(*) INTO v_code_supp
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
    AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_code
  FROM (
    SELECT jsonb_build_object('db_code', e.guard_code, 'sheet_code', i.guard_code,
                              'name', e.full_name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
      AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code
    ORDER BY e.guard_code
    LIMIT 200
  ) s;

  IF p_apply THEN
    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';

    UPDATE public.employees e SET
      guard_code              = i.guard_code,
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(
          COALESCE(e.previous_guard_codes, '{}'::text[])
          || COALESCE(i.prev_codes, '{}'::text[])
          || CASE WHEN e.guard_code IS NOT NULL AND e.guard_code <> i.guard_code
                  THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
        ) c
        WHERE c IS NOT NULL AND c <> '' AND c <> i.guard_code
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'prev_code';

    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    INSERT INTO public.employees (
      employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
      sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
      start_date, end_date, previous_guard_codes
    )
    SELECT
      'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),
      i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
      i.educational_attainment, i.contact_number, i.email,
      i.street, i.city, i.detachment_id,
      i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
      i.date_hired,
      public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                               i.date_resigned, i.date_dismissed,
                               i.date_backed_out, i.awol_date),
      COALESCE(i.prev_codes, '{}'::text[])
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    UPDATE public.employees e
    SET detachment_id = NULL
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
      AND e.status = ANY(v_terminal)
      AND e.detachment_id IS NOT NULL
      AND ((i.guard_code IS NOT NULL AND e.guard_code = i.guard_code)
           OR (i.guard_code IS NULL AND i.name IS NOT NULL
               AND lower(trim(e.full_name)) = lower(trim(i.name))));

    -- ── prior-code markers: mint ────────────────────────────────────────────
    -- Deliberately AFTER the terminal-detachment clear above, and writing to a
    -- SEPARATE column: that statement (and the INSERT before it) select rows by
    -- `matched_employee_id IS NULL`, so reusing matched_employee_id to hold the
    -- new ids would silently turn both into no-ops on a future edit.
    UPDATE _roster_in i SET inserted_employee_id = sub.eid
    FROM (
      SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
      FROM _roster_in i2
      JOIN public.employees e
        ON (i2.guard_code IS NOT NULL AND e.guard_code = i2.guard_code)
        OR (i2.guard_code IS NULL AND i2.name IS NOT NULL
            AND lower(trim(e.full_name)) = lower(trim(i2.name)))
      WHERE i2.matched_employee_id IS NULL
        AND (i2.guard_code IS NOT NULL OR i2.name IS NOT NULL)
      ORDER BY i2.row_id, e.created_at DESC
    ) sub
    WHERE i.row_id = sub.row_id;

    UPDATE _prior_code_desired d SET employee_id = i.inserted_employee_id
    FROM _roster_in i
    WHERE d.employee_id IS NULL
      AND d.row_id = i.row_id
      AND i.inserted_employee_id IS NOT NULL;

    -- Movement filing (root-cause fix, see header). Insert-branch guards —
    -- brand-new employees created this run with an out-guard status — join the
    -- target set now that their ids exist; prior_status NULL (no prior state).
    INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det)
    SELECT i.inserted_employee_id, i.status, NULL, NULL, i.detachment_id
    FROM _roster_in i
    WHERE i.inserted_employee_id IS NOT NULL
      AND i.matched_employee_id IS NULL
      AND i.status IS NOT NULL
      AND i.status = ANY(v_out_statuses)
    ON CONFLICT (employee_id) DO NOTHING;

    -- File the movements. Runs AFTER the employees UPDATE branches, so the
    -- status is already applied and applied_to_status = true is truthful.
    -- detachment_id is NOT NULL on guard_movement_reports → no-detachment
    -- targets are skipped (counted in skipped_no_detachment). Same-day rerun
    -- idempotency via the NOT EXISTS duplicate check; across days a rerun is
    -- naturally a no-op (status no longer distinct → never a target).
    -- expected_return stays NULL even for REQUIRES_END types: the sheet
    -- carries no dates and inventing one would be fabrication (see header).
    INSERT INTO public.guard_movement_reports (
      guard_id, movement_type, detachment_id, effective_date,
      submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
      prior_status, prior_detachment_id, notes
    )
    SELECT t.employee_id, t.new_status, t.new_det, v_run_date,
           v_system_actor, 'acknowledged', v_system_actor, now(), true,
           t.old_status, t.old_det,
           'Auto-filed by roster reseed — sheet moved status '
             || COALESCE(t.old_status, '(new employee)') || ' → ' || t.new_status
             || '; sheet carries no dates, effective date = reseed run date'
    FROM _movement_targets t
    WHERE t.new_det IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.guard_movement_reports r
        WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
          AND r.effective_date = v_run_date AND r.duplicate_of IS NULL
      );
    GET DIAGNOSTICS v_mv_filed = ROW_COUNT;

    -- Same shape as the ~1,000 markers that already exist (spec §1.3): dateless,
    -- source 'legacy_array', exit_reason 'unknown_legacy'. The sync trigger fires
    -- on this INSERT and DERIVES the arrays — the markers are the fix, so the
    -- RPC's own array writes above are left exactly as they were.
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, end_date, exit_reason, source, notes)
    -- The NULL dates are cast explicitly: under SELECT DISTINCT an untyped NULL
    -- resolves to text before the INSERT can coerce it to date, and the
    -- statement fails. (20260728010600 got away with bare NULLs — no DISTINCT.)
    SELECT DISTINCT d.employee_id, d.code, NULL::date, NULL::date, 'unknown_legacy', 'legacy_array',
           'prior-code marker minted by _reseed_employees_run — the roster reseed '
           || 'put this code in employees.previous_guard_codes, which is DERIVED '
           || 'from episodes; with no marker the sync trigger recomputes it away'
      FROM _prior_code_desired d
     WHERE d.employee_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_employment_episodes ep
          WHERE ep.employee_id = d.employee_id
            AND ep.guard_code = d.code
            AND ep.exit_reason IS NOT NULL)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_marker_ins = ROW_COUNT;

    -- ── prior-code markers: reverse-direction resync ────────────────────────
    -- The other way the two can disagree: episodes carry a code the stored array
    -- does not. Harmless-looking, but the code is invisible to guard-code search
    -- and to sheet/vendor matching (invariant #16) until something happens to
    -- touch that employee's episodes. Normally zero rows — the IS DISTINCT FROM
    -- makes this a no-op — it exists so a run never LEAVES a row it touched
    -- drifted in either direction. Recomputing strictly from episodes is safe
    -- because every desired code was just given a marker; the assert below
    -- aborts the chunk if that were ever untrue.
    UPDATE public.employees e
       SET previous_guard_codes = d.derived
      FROM (
        SELECT t.eid,
               COALESCE((
                 SELECT array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC)
                 FROM public.employee_employment_episodes ep
                 WHERE ep.employee_id = t.eid
                   AND ep.guard_code IS NOT NULL
                   AND ep.exit_reason IS NOT NULL
                   AND ep.guard_code <> COALESCE(x.guard_code, '')
               ), '{}') AS derived
        FROM (
          SELECT DISTINCT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS eid
          FROM _roster_in i
          WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL
        ) t
        JOIN public.employees x ON x.id = t.eid
      ) d
     WHERE e.id = d.eid
       AND COALESCE(e.previous_guard_codes, '{}') IS DISTINCT FROM d.derived;
    GET DIAGNOSTICS v_resyncs = ROW_COUNT;

    -- ── prior-code markers: DATA SAFETY assert ──────────────────────────────
    -- Every code this run meant to preserve must now be visible in the array.
    -- Self-relative — the desired set is built per-employee from that employee's
    -- own pre-run state — so pre-existing drift elsewhere cannot false-positive
    -- it. Raising aborts the whole chunk rather than letting codes disappear
    -- silently, which is exactly how this class hid for months.
    SELECT count(*) INTO v_lost
      FROM (SELECT DISTINCT employee_id, code FROM _prior_code_desired
             WHERE employee_id IS NOT NULL) d
      JOIN public.employees e ON e.id = d.employee_id
     WHERE d.code <> COALESCE(e.guard_code, '')
       AND NOT (d.code = ANY(COALESCE(e.previous_guard_codes, '{}')));
    IF v_lost <> 0 THEN
      RAISE EXCEPTION 'DATA SAFETY: % prior code(s) lost during reseed apply', v_lost;
    END IF;

    SELECT jsonb_build_object(
      'total_guards',    COUNT(*) FILTER (WHERE employee_type='guard'),
      'with_atm',        COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
      'with_prev_codes', COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
      'with_sss',        COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
      'with_gender',     COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL),
      'with_detachment', COUNT(*) FILTER (WHERE employee_type='guard' AND detachment_id IS NOT NULL),
      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL
          AND source <> 'legacy_array'),
      -- Global drift, both directions. Both read 0 today; either going non-zero
      -- means a path is still writing the array without a marker (or writing the
      -- array behind the trigger's back). Same predicates as v_prior_code_orphans.
      'prior_code_orphans', (
        SELECT COUNT(*) FROM public.employees e2
        CROSS JOIN LATERAL unnest(COALESCE(e2.previous_guard_codes, '{}')) AS c(code)
        WHERE c.code IS NOT NULL AND c.code <> ''
          AND c.code <> COALESCE(e2.guard_code, '')
          AND NOT EXISTS (
            SELECT 1 FROM public.employee_employment_episodes ep
            WHERE ep.employee_id = e2.id AND ep.guard_code = c.code
              AND ep.exit_reason IS NOT NULL)),
      'prior_code_underived', (
        SELECT COUNT(*) FROM (
          SELECT DISTINCT ep.employee_id, ep.guard_code
          FROM public.employee_employment_episodes ep
          JOIN public.employees e3 ON e3.id = ep.employee_id
          WHERE ep.guard_code IS NOT NULL AND ep.exit_reason IS NOT NULL
            AND ep.guard_code <> COALESCE(e3.guard_code, '')
            AND NOT (ep.guard_code = ANY(COALESCE(e3.previous_guard_codes, '{}')))) z)
    )
    INTO v_post
    FROM public.employees;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'match', jsonb_build_object('direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted),
    'changes', v_changes,
    'exit_date_on_insert', v_exit_ins,
    'status_transitions', v_status_tr,
    'name_code_suppressed', v_code_supp,
    -- Prospective on dry-run, actual on apply. Additive keys — existing runner
    -- and report scripts read the result with .get() and are unaffected.
    'prior_code_markers', v_marker_ins,
    'prior_code_resyncs', v_resyncs,
    -- movements block: would_file is prospective (matched rows, computed pre-
    -- apply); filed is the actual apply-path row count (includes insert-branch
    -- guards). Additive keys — runners read with .get().
    'movements', jsonb_build_object(
      'would_file', v_mv_would,
      'filed', v_mv_filed,
      'skipped_no_detachment', v_mv_no_det,
      'skipped_duplicate', v_mv_dup),
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv),
    'post', v_post
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;

DROP FUNCTION IF EXISTS public._reseed_trusted_awol_date(date, date, date, date);

-- ============================================================================================================
-- 6. recompute the zero-floor days with the restored function (it replaces every app row of a day)
-- ============================================================================================================
DO $recompute$
DECLARE
  d date;
BEGIN
  FOR d IN SELECT g::date FROM generate_series(DATE '2026-08-13', (now() AT TIME ZONE 'Asia/Manila')::date - 1, interval '1 day') g LOOP
    PERFORM public.compute_deployment_stats(d);
  END LOOP;
END
$recompute$;

-- ============================================================================================================
-- 7. postcondition: raise (and so roll everything back) unless the old state is really back
-- ============================================================================================================
DO $verify_rollback$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_md5    text;
  v_n      bigint;
BEGIN
  SELECT md5(prosrc) INTO v_md5 FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure;
  IF v_md5 IS DISTINCT FROM '42b608e157a14bc779eabe5087b34fdd' THEN
    problems := problems || format('compute_deployment_stats prosrc md5 is %s', v_md5);
  END IF;
  SELECT md5(pg_get_viewdef('public.v_deployment_stat_events'::regclass)) INTO v_md5;
  IF v_md5 IS DISTINCT FROM '4828b15f3179e151068e331dcb732014' THEN
    problems := problems || format('v_deployment_stat_events definition md5 is %s', v_md5);
  END IF;
  SELECT md5(prosrc) INTO v_md5 FROM pg_proc WHERE oid = 'public._reseed_employees_run(jsonb,boolean)'::regprocedure;
  IF v_md5 IS DISTINCT FROM 'a90c7c33282d3f45976ea6e0137e6ad8' THEN
    problems := problems || format('_reseed_employees_run prosrc md5 is %s', v_md5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.v_deployment_stat_events'::regclass AND c.reloptions @> ARRAY['security_invoker=true']) THEN
    problems := problems || 'v_deployment_stat_events lost security_invoker'::text;
  END IF;
  IF has_table_privilege('anon', 'public.v_deployment_stat_events', 'SELECT') OR has_table_privilege('authenticated', 'public.v_deployment_stat_events', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.v_deployment_stat_events', 'SELECT') THEN
    problems := problems || 'v_deployment_stat_events ACL is not service_role only'::text;
  END IF;
  IF (SELECT proconfig::text || prosecdef::text || proacl::text FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure)
       IS DISTINCT FROM '{search_path=public}true{postgres=X/postgres,service_role=X/postgres}' THEN
    problems := problems || 'compute_deployment_stats config / SECURITY DEFINER / ACL differ from the old definition'::text;
  END IF;
  IF (SELECT proconfig::text || prosecdef::text || proacl::text FROM pg_proc WHERE oid = 'public._reseed_employees_run(jsonb,boolean)'::regprocedure)
       IS DISTINCT FROM '{search_path=public,statement_timeout=600s}true{postgres=X/postgres,service_role=X/postgres}' THEN
    problems := problems || '_reseed_employees_run config / SECURITY DEFINER / ACL differ from the old definition'::text;
  END IF;
  SELECT count(*) INTO v_n FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND p.proname IN ('deployment_stat_events_for_day', '_deployment_stat_event_rows', '_deployment_stat_import_windows', '_deployment_stat_zero_floor',
                       'roster_import_movement_record', 'begin_roster_import_run', 'finish_roster_import_run', '_reseed_trusted_awol_date');
  IF v_n <> 0 THEN
    problems := problems || format('%s new function(s) are still there', v_n);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_roster_import_movement_record' AND NOT tgisinternal) THEN
    problems := problems || 'trg_roster_import_movement_record is still there'::text;
  END IF;
  SELECT count(*) INTO v_n FROM public.deployment_stat_daily WHERE estimated <> 0;
  IF v_n <> 0 THEN
    problems := problems || format('%s deployment_stat_daily row(s) still carry an estimated value', v_n);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'stats import-days rollback: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify_rollback$;

COMMIT;
