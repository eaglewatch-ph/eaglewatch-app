-- compute_deployment_stats(p_date) — nightly rollup into deployment_stat_daily
-- (source='app'). Idempotent: deletes the day's 'app' rows, then re-inserts.
-- Spec: docs/brainstorms/2026-08-17-deployment-statistics-design.md
--
-- ---------------------------------------------------------------------------
-- Vocabulary findings (verified against the live DB 2026-08-17, plan Task 2).
-- These are why the dims below look the way they do:
--
--  * duty_extensions.reason is guard FREE TEXT ("Extended mall hours", "12"…) —
--    there is NO client-request/hazard vocabulary. We PROXY it off
--    relief_arrived: false => 'hazard' (nobody came to relieve), true =>
--    'client_request'. Both relief_arrived and extension_hours are NOT NULL
--    across all 4,431 rows, so the two splits each partition the day exactly.
--    Hour buckets 'le4h' / 'gt4h' mirror the sheet's Minimum(<4h)/Hazard(>4h)
--    rows and are an INDEPENDENT partition of the same day (do not add across).
--
--  * employee_offenses has ZERO kind='warning' rows (all 6,017 are offenses),
--    so `warning` computes 0 app-side. The block is kept so the metric lights up
--    the day warnings start being recorded; coverage.ts carries the caveat.
--
--  * biometric_violations.violation_type ∈ (excessive_io, successive_do,
--    workday_pattern) keyed on work_date. Only ONE import exists (work_date
--    2026-02-02 → 2026-02-17) — partial coverage, flagged in coverage.ts.
--
--  * awol_notices is EMPTY, so the 1st..4th notice flow can NOT come from a
--    notice event log. `awol_notice` dim '1st' therefore comes from the status
--    audit (new_status='awol_notice_sent') and '4th' from 'awol_permanent';
--    2nd/3rd stay sheet-only. The daily STOCK by sequence comes from
--    awol_cases.current_notice_sequence (see the caveat on that block).
--
--  * Client groups for lacking_relievers_* (exact clients.name values):
--      McDonalds + area='NCR'      -> mm_mcdo_ncr
--      McDonalds + any other area  -> prov_mcdo_r3
--      'Eton Properties Phl. Inc.' -> mm_eton
--      'Accenture'                 -> mm_accenture   (incl. its 3 Luzon dets,
--                                                     matching the sheet)
--      UP Hub is NOT a client — it is the Ayala "UP Technohub" site cluster
--      plus the Manulife UP Hub augmentation, matched on detachment NAME.
--      Then city-based Cavite / Pililia, then area fallback (NCR=mm_others).
--    Precedence is strictly top-down; see client_group_for_detachment().
--
--  * demand_snapshots status_* columns are temporary-OUT counts.
--    status_rtb = under_investigation (dim 'ui'); status_sus_rtb is LEGACY and
--    deliberately excluded from the temporary_out total.
-- ---------------------------------------------------------------------------

-- Client-group bucket for the lacking_relievers_* dims. IMMUTABLE-ish helper
-- kept separate so the mapping can be re-tuned without touching the rollup.
CREATE OR REPLACE FUNCTION public.client_group_for_detachment(
  p_client_name text,
  p_area        text,
  p_city        text,
  p_det_name    text
) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_client_name = 'McDonalds' AND p_area = 'NCR'      THEN 'mm_mcdo_ncr'
    WHEN p_client_name = 'McDonalds'                         THEN 'prov_mcdo_r3'
    WHEN p_client_name = 'Eton Properties Phl. Inc.'         THEN 'mm_eton'
    WHEN p_client_name = 'Accenture'                         THEN 'mm_accenture'
    WHEN p_det_name ILIKE '%UP Tech%'
      OR p_det_name ILIKE '%UP Hub%'                         THEN 'mm_up_hub'
    WHEN p_city ILIKE '%cavite%'
      OR p_city IN ('Bacoor', 'Imus', 'Dasmariñas', 'Dasmarinas') THEN 'prov_cavite'
    WHEN p_city ILIKE '%pilil%'                              THEN 'prov_pililia'
    WHEN p_area = 'NCR'                                      THEN 'mm_others'
    ELSE 'prov_others'
  END;
$$;

COMMENT ON FUNCTION public.client_group_for_detachment(text, text, text, text) IS
  'Buckets a detachment into the Daily Report sheet''s Metro Manila / Province client groups for the lacking_relievers_* dims. Precedence is top-down: named clients, then the UP Hub name match, then Cavite/Pililia city match, then area fallback.';


-- PROVISIONAL: guards with no day off, 4:1 basis. Counts distinct guards whose
-- consecutive duty streak ending p_date is >= p_threshold days, off the
-- v_dtr_consecutive_streaks matview (historical, one row per guard/work_date).
-- Its own function so the formula is swappable without rewriting the rollup.
-- ⚠️ The SHEET's "Gds w/out day off (4:1)" row is NOT this — it is a formula
-- (lacking_relievers_4_1 × 6), so the two eras are on different scales and must
-- not be plotted as one continuous series. coverage.ts carries that warning.
CREATE OR REPLACE FUNCTION public.compute_gds_without_dayoff(
  p_date      date,
  p_threshold integer DEFAULT 8
) RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(DISTINCT guard_id)::integer
  FROM v_dtr_consecutive_streaks
  WHERE work_date = p_date
    AND duty_streak_days >= p_threshold;
$$;

COMMENT ON FUNCTION public.compute_gds_without_dayoff(date, integer) IS
  'PROVISIONAL guards-without-day-off count for deployment stats: distinct guards whose consecutive duty streak ending on p_date reaches p_threshold days. Owner must confirm the threshold before the metric loses its provisional badge.';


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
  -- 10. gds_without_dayoff_4_1 — PROVISIONAL (see compute_gds_without_dayoff).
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
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Scheduled nightly as deployment-stats-daily.';

REVOKE ALL ON FUNCTION public.compute_deployment_stats(date) FROM public, anon;
REVOKE ALL ON FUNCTION public.compute_gds_without_dayoff(date, integer) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;
GRANT EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer) TO service_role;


-- ---------------------------------------------------------------------------
-- Nightly schedule: 00:45 PHT = 16:45 UTC, i.e. AFTER the demand snapshot
-- (23:55 PHT) and the DAR roster snapshot (00:30 PHT) have landed, computing
-- the PHT day that just ended. cron.schedule upserts by jobname, so
-- re-applying this migration is idempotent.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM cron.unschedule('deployment-stats-daily');
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

SELECT cron.schedule(
  'deployment-stats-daily',
  '45 16 * * *',
  $$SELECT compute_deployment_stats(((now() AT TIME ZONE 'Asia/Manila')::date - 1))$$
);
