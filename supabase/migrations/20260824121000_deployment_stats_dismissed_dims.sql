-- Deployment Statistics KPI auto-fill PR 2 — dismissed may_reapply/
-- blacklisted dims in the nightly rollup.
--
-- Extends section 1d of compute_deployment_stats() with the dismissal mirror
-- of the resigned desirable/undesirable split (20260818181000): the dims come
-- from the new guard_movement_reports.may_reapply checkbox (20260824120000).
-- Only rows where the question was answered count (may_reapply IS NOT NULL),
-- so the nullable column doubles as the reliable-from gate — pre-ship days
-- emit no dim rows and stay total-only, exactly like the resigned split
-- (no retro-labelling; owner ruling 2026-08-24: unticked = blacklisted).
--
-- Everything outside the new dismissed block is byte-identical to the live
-- definition (verified against pg_get_functiondef before editing —
-- 20260818181000 is still the newest writer of this function).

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
  -- 1. employees_status_audit — transition counts for the PHT calendar day.
  --    Emitted only when the day has at least one audit row, so a day with no
  --    audit coverage reads as "no data" rather than a wall of real zeros.
  ---------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  ) THEN
    -- 1a. Fixed scalar metrics.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH a AS (
      SELECT old_status, new_status
      FROM employees_status_audit
      WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE new_status = 'resigned')            AS resigned,
        count(*) FILTER (WHERE new_status = 'dismissed')           AS dismissed,
        count(*) FILTER (WHERE new_status = 'awol_notice_sent')    AS awol_1st,
        count(*) FILTER (WHERE new_status = 'awol_permanent')      AS awol_4th,
        count(*) FILTER (WHERE new_status = 'suspended')           AS suspension,
        count(*) FILTER (WHERE new_status = 'under_investigation') AS under_inv,
        count(*) FILTER (WHERE new_status = 'deceased')            AS deceased,
        count(*) FILTER (WHERE new_status = 'backout'
                           AND old_status = 'for_interview')       AS bo_interview,
        count(*) FILTER (WHERE new_status = 'backout'
                           AND old_status = 'for_ojt')             AS bo_ojt,
        count(*) FILTER (WHERE new_status = 'backout'
                           AND old_status IS DISTINCT FROM 'for_interview'
                           AND old_status IS DISTINCT FROM 'for_ojt') AS bo_other,
        count(*) FILTER (WHERE new_status = 'backout')             AS bo_total
      FROM a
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

    -- 1b. movement_in — one dim per raw old_status of a transition INTO duty.
    --     'on duty' = ('on_duty','borrowed'), mirroring
    --     EMPLOYEE_ON_DUTY_COUNTED_STATUSES in lib/employee-statuses.ts.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'movement_in',
           CASE WHEN GROUPING(old_status) = 1 THEN 'total' ELSE old_status END,
           count(*), 'app'
    FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND new_status IN ('on_duty', 'borrowed')
      AND old_status NOT IN ('on_duty', 'borrowed')
      AND old_status IS NOT NULL
    GROUP BY GROUPING SETS ((old_status), ());

    -- 1c. movement_out — one dim per raw new_status of a transition OUT of duty.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'movement_out',
           CASE WHEN GROUPING(new_status) = 1 THEN 'total' ELSE new_status END,
           count(*), 'app'
    FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND old_status IN ('on_duty', 'borrowed')
      AND new_status NOT IN ('on_duty', 'borrowed')
      AND new_status IS NOT NULL
    GROUP BY GROUPING SETS ((new_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1d. Movement-derived dims (PR3). employees_status_audit carries no
  --     movement link, so the desirable/undesirable and suspension-duration
  --     splits come from guard_movement_reports directly: APPLIED rows
  --     (review_status acknowledged/deployed — the two applied states, per
  --     the movements skill's closer rule) whose apply day (reviewed_at, PHT)
  --     is p_date. reviewed_at is stamped at the same moment the status flip
  --     fires the audit trigger, so dims land on the same day as the
  --     audit-based totals. The split can undercount the total when a status
  --     changed WITHOUT a movement (roster reseeds, profile edits) — dims are
  --     the split of what the app can attribute, by design. Deliberately
  --     OUTSIDE the section-1 audit guard: a late acknowledgement writes an
  --     audit row anyway, but the dims must not depend on that coupling.
  ---------------------------------------------------------------------------
  -- resigned desirable/undesirable. Both dims (incl. a genuine zero) are
  -- emitted whenever the day has >=1 answered resignation; a day with none
  -- emits nothing (absent = no data, not zero).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH r AS (
    SELECT
      count(*) FILTER (WHERE desirable)     AS des,
      count(*) FILTER (WHERE NOT desirable) AS undes
    FROM guard_movement_reports
    WHERE movement_type = 'resigned'
      AND desirable IS NOT NULL
      AND review_status IN ('acknowledged', 'deployed')
      AND (reviewed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  )
  SELECT p_date, 'resigned', v.dim, v.value, 'app'
  FROM r
  CROSS JOIN LATERAL (VALUES
    ('desirable',   r.des::numeric),
    ('undesirable', r.undes::numeric)
  ) AS v(dim, value)
  WHERE r.des + r.undes > 0;

  -- dismissed may_reapply/blacklisted — the dismissal mirror of the resigned
  -- split above, from the "May re-apply?" checkbox (unticked = blacklisted).
  -- Both dims (incl. a genuine zero) are emitted whenever the day has >=1
  -- answered dismissal; a day with none emits nothing (absent = no data).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH d AS (
    SELECT
      count(*) FILTER (WHERE may_reapply)     AS reap,
      count(*) FILTER (WHERE NOT may_reapply) AS blk
    FROM guard_movement_reports
    WHERE movement_type = 'dismissed'
      AND may_reapply IS NOT NULL
      AND review_status IN ('acknowledged', 'deployed')
      AND (reviewed_at AT TIME ZONE 'Asia/Manila')::date = p_date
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
    FROM guard_movement_reports
    WHERE movement_type = 'suspended'
      AND expected_return IS NOT NULL
      AND review_status IN ('acknowledged', 'deployed')
      AND (reviewed_at AT TIME ZONE 'Asia/Manila')::date = p_date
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
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Scheduled nightly as deployment-stats-daily. Since PR3 also emits movement-derived dims: resigned desirable/undesirable and dismissed may_reapply/blacklisted (each from its answered checkbox only) and suspension 5d/10d/15d/over_15d (derived from the movement''s start/end dates, inclusive).';
