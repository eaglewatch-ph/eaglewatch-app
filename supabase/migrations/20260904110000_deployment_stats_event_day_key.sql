-- Deployment Statistics — count movements on the day they HAPPENED.
--
-- Until now every movement-derived metric in compute_deployment_stats()
-- (resigned, dismissed, backout, awol_notice 1st/4th, suspension,
-- under_investigation, deceased, movement_in/out and the §1d dims) was keyed
-- on the day the guard's status was ENCODED — employees_status_audit.changed_at
-- (§1a–1c) and guard_movement_reports.reviewed_at (§1d). Verified on prod
-- 2026-09-04: only 39% of applied movements are applied on their effective
-- day (25% land 2–3 days late, 9% are applied BEFORE their date); a day with
-- no status flips at all wrote NOTHING even when movements were effective
-- (Aug 13: 63 movements, blank column); and the weekly roster reseed — bare
-- employees.status writes with no movement behind them — read as a
-- 63-in / 65-out / 40-discipline spike on Aug 5 with zero movements filed or
-- effective. Owner ruling 2026-09-04: statistics go by the movement date.
-- Design: docs/brainstorms/2026-09-04-stats-day-key-design.md
--
-- Three event sources, each counted on the day ITS OWN record says the event
-- happened — never on the day it was typed in:
--   (A) applied guard_movement_reports → effective_date. Exception:
--       awol_unverified rows copy the SOURCE LEAVE's effective_date (see
--       apply_awol_unverified), so they count on expected_return + 1 — the
--       day the guard failed to return.
--   (B) exits the app only knows from the roster sheet — resigned /
--       dismissed / backout / awol_permanent employment episodes closed by
--       the reseed with the sheet's Date Resigned / Date Dismissed / Date
--       Backed Out / AWOL Date as end_date, and NO applied movement of that
--       type for the guard. In the last 90 days 86 of 112 resignations and
--       92 of 101 dismissals reached the app this way; keying on movements
--       alone would have silently dropped them. deceased is excluded — the
--       sheet has no date column for it and the import stamped every
--       deceased episode 2026-05-27.
--   (C) status changes with NO movement and NO date (the returns to duty,
--       suspensions and notices the reseed brings in; manual profile edits) —
--       a new status_change_unfiled metric on the day they were RECORDED, so
--       the reseed stays visible as what it is instead of masquerading as
--       movements.
-- v_deployment_stat_events is the single definition of (A)+(B): the rollup
-- reads it, and the deployment-stats-daily route counts it for its source
-- check, so the check can never use a different rule than the thing it checks.
--
-- Everything outside section 1 of compute_deployment_stats is byte-identical
-- to the live definition (verified against pg_get_functiondef 2026-09-04 —
-- 20260824121000 was the newest writer).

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

-- Supabase's default privileges hand SELECT to anon/authenticated on every
-- new relation; nothing session-facing reads this feed.
REVOKE ALL ON public.v_deployment_stat_events FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.v_deployment_stat_events TO service_role;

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

    -- 2b. lacking_relievers_4_1 / _6_1 per client group + total.
    --     Shortfall is clamped per detachment (GREATEST(0, …)) so a site with
    --     spare relievers cannot mask another site's shortage.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH g AS (
      SELECT
        client_group_for_detachment(c.name, d.area, d.city, d.name) AS grp,
        GREATEST(0, COALESCE(ds.req_reliever_4_1, 0)
                    - COALESCE(ds.actual_reliever, 0)) AS short_4_1,
        GREATEST(0, COALESCE(ds.req_reliever_6_1, 0)
                    - COALESCE(ds.actual_reliever, 0)) AS short_6_1
      FROM demand_snapshots ds
      JOIN detachments d ON d.id = ds.detachment_id
      LEFT JOIN clients c ON c.id = d.client_id
      WHERE ds.snapshot_date = p_date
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

-- The nightly route now recomputes a 120-day trailing window (~0.1–0.2 s per
-- day) instead of one day, so its duration baseline — an EMA seeded at ~0.2 s
-- — would flag every run as slow for weeks. Reset it; the first run re-seeds.
DELETE FROM app_settings
WHERE key IN (
  'cron.health.deployment-stats-daily.duration_baseline_ms',
  'cron.health.deployment-stats-daily.last_duration_ms'
);

-- Recompute the whole app era so history lands on the day it happened:
-- compute_deployment_stats is idempotent per day and sheet/manual rows
-- survive. From APP_ERA_START (2026-02-01, lib/deployment-stats/coverage.ts)
-- to yesterday PHT — the same span the original backfill covered.
-- replay-ok: pure recompute — no prod-keyed ids, no assertions, no RAISE; on
-- an empty database every day writes nothing and the loop completes silently.
DO $$
DECLARE
  d date;
BEGIN
  FOR d IN
    SELECT generate_series(
      '2026-02-01'::date,
      ((now() AT TIME ZONE 'Asia/Manila')::date - 1),
      '1 day'
    )::date
  LOOP
    PERFORM compute_deployment_stats(d);
  END LOOP;
END $$;
