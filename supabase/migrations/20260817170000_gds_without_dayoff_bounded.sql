-- Deployment Statistics defect fix #1 — `gds_without_dayoff_4_1`.
--
-- THE DEFECT. The PR1 formula counted every guard whose consecutive duty
-- streak reached the threshold, with no check on where that streak STARTED.
-- v_dtr_consecutive_streaks builds its islands from dtr_entries rows, so a
-- streak also "starts" wherever the DTR data merely begins — the guard's first
-- ever DTR row, or a filing gap. Those streaks are left-censored: we cannot
-- see whether the guard rested the day before, so counting them asserts a
-- violation the data does not support.
--
-- Measured on live data (2026-08-16, threshold 7): 50 guards reached the
-- threshold, but only 17 had an observable rest day before their streak began.
-- Of the 33 unbounded ones, 14 were the SLT1 detachment alone — it onboarded
-- onto DTR on 2026-07-30 and has filed `present` for all 14 guards every day
-- since, so the whole roster showed an identical 18-day "streak" that is
-- purely an artifact of the data start date. Across the full history the split
-- is 1,124 bounded / 1,569 unbounded on 2,693 threshold-reaching rows.
--
-- THE FIX. Count a streak only when it is BOUNDED — i.e. the day immediately
-- before the streak started is an observed rest day for that guard:
--   * a dtr_entries row with a rest status ('day_off' / 'leave' / 'holiday'
--     — deliberately NOT 'absent', which is not a rest day), or
--   * an acknowledged leave movement covering that day. This second branch
--     mirrors the exact predicate v_dtr_consecutive_streaks itself uses to
--     drop leave days, so the bounded test and the streak builder can never
--     disagree about what counts as leave (24 rows across all history).
-- No row for that day at all = unobserved = not counted. The metric is
-- therefore a deliberate LOWER BOUND: "guards we can prove worked N straight
-- days without a rest day", not an estimate of all of them.
--
-- THE THRESHOLD. Now 7, not 8. Day 7 of unbroken duty is the first day past
-- the Labor Code's one-rest-day-in-seven rule, and 7 is already the line the
-- rest of the app draws: non_compliance_load() flags duty_streak_days >= 7,
-- lib/deviations/load-for-guard.ts flags >= 7, and 5-6 is the warning band in
-- v_dtr_duty_streak_current. 8 matched nothing, so the Statistics page and the
-- Non-Compliance dashboard would have disagreed about the same guard.
-- (THRESHOLDS.fatigueDays = 14 is a separate, more severe anomaly line and is
-- intentionally left alone.) Mirrored TS-side as
-- GDS_WITHOUT_DAYOFF_THRESHOLD_DAYS in lib/deployment-stats/coverage.ts.

CREATE OR REPLACE FUNCTION public.compute_gds_without_dayoff(
  p_date      date,
  p_threshold integer DEFAULT 7
) RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(DISTINCT s.guard_id)::integer
  FROM v_dtr_consecutive_streaks s
  WHERE s.work_date = p_date
    AND s.duty_streak_days >= p_threshold
    -- Bounded: the day before the streak started is an observed rest day.
    -- streak_start = work_date - (duty_streak_days - 1), so the day before it
    -- is work_date - duty_streak_days.
    AND (
      EXISTS (
        SELECT 1
        FROM dtr_entries r
        WHERE r.guard_id  = s.guard_id
          AND r.work_date = s.work_date - (s.duty_streak_days)::int
          AND r.status IN ('day_off', 'leave', 'holiday')
      )
      OR EXISTS (
        SELECT 1
        FROM guard_movement_reports m
        WHERE m.guard_id = s.guard_id
          AND m.movement_type IN (
            'on_sick_leave','on_emergency_leave','on_vacation_leave',
            'on_maternity_leave','on_training_leave'
          )
          AND m.review_status = 'acknowledged'
          AND (s.work_date - (s.duty_streak_days)::int) >= m.effective_date
          AND (m.expected_return IS NULL
               OR (s.work_date - (s.duty_streak_days)::int) < m.expected_return)
      )
    );
$$;

COMMENT ON FUNCTION public.compute_gds_without_dayoff(date, integer) IS
  'Guards-without-day-off count for deployment stats: distinct guards whose consecutive duty streak ending on p_date reaches p_threshold days (default 7, matching non_compliance_load) AND whose streak is BOUNDED — preceded by an observed rest day (day_off/leave/holiday DTR row, or an acknowledged leave movement). Left-censored streaks that merely start where the DTR data starts are excluded, so the figure is a deliberate lower bound.';

REVOKE ALL ON FUNCTION public.compute_gds_without_dayoff(date, integer) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer) TO service_role;


-- Recompute every app-era value of the metric with the corrected formula.
-- Set-based and idempotent: the day set is exactly the EXISTS guard used by
-- compute_deployment_stats (days present in the streaks matview), so an empty
-- matview — a replay from zero — writes nothing and asserts nothing.
-- replay-ok: pure recompute from whatever rows exist, no prod-keyed assertions.
DELETE FROM deployment_stat_daily
 WHERE metric_key = 'gds_without_dayoff_4_1'
   AND source = 'app';

INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
SELECT d.work_date, 'gds_without_dayoff_4_1', '',
       compute_gds_without_dayoff(d.work_date), 'app'
FROM (
  SELECT DISTINCT work_date
  FROM v_dtr_consecutive_streaks
  -- Stop at yesterday PHT, the same boundary the nightly rollup uses. Today is
  -- still accumulating DTR rows, and writing a partial value here would put a
  -- day in the table that has this metric and nothing else. Same now()-bounded
  -- shape as 20260817120000_deployment_stats_app_backfill.sql.
  WHERE work_date < (now() AT TIME ZONE 'Asia/Manila')::date
) d
ON CONFLICT (day, metric_key, dim, source) DO UPDATE SET value = EXCLUDED.value;
