-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Performance pass on the non-compliance dashboard.
--
--  (A) Materialize v_dtr_consecutive_streaks. The window function over the
--      whole dtr_entries table was the bottleneck on every page load.
--      pg_cron refreshes the matview every 5 minutes so guards' streak
--      counts are at most ~5 min stale.
--
--  (B) public.non_compliance_load() RPC packs the six source queries the
--      dashboard runs into one jsonb response, replacing the JS Promise.all
--      with one round-trip.

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA cron TO postgres;

-- v_dtr_duty_streak_current depends on the view — drop it first.
DROP VIEW IF EXISTS public.v_dtr_duty_streak_current;
DROP VIEW IF EXISTS public.v_dtr_consecutive_streaks;

CREATE MATERIALIZED VIEW public.v_dtr_consecutive_streaks AS
WITH typed AS (
  SELECT
    d.guard_id,
    d.detachment_id,
    d.work_date,
    d.status,
    d.shift,
    d.work_date
      - (ROW_NUMBER() OVER (PARTITION BY d.guard_id, d.status ORDER BY d.work_date) - 1)
      * INTERVAL '1 day' AS island_key
  FROM public.dtr_entries d
  WHERE d.status IN ('present', 'day_off')
    AND NOT EXISTS (
      SELECT 1
      FROM public.guard_movement_reports m
      WHERE m.guard_id = d.guard_id
        AND m.movement_type IN (
          'on_sick_leave','on_emergency_leave','on_vacation_leave',
          'on_maternity_leave','on_training_leave'
        )
        AND m.review_status = 'acknowledged'
        AND d.work_date >= m.effective_date
        AND (m.expected_return IS NULL OR d.work_date < m.expected_return)
    )
),
streaks AS (
  SELECT
    guard_id, detachment_id, work_date, status, shift,
    ROW_NUMBER() OVER (PARTITION BY guard_id, status, island_key ORDER BY work_date) AS streak_len
  FROM typed
)
SELECT
  guard_id,
  detachment_id,
  work_date,
  CASE WHEN status = 'present' THEN streak_len END AS duty_streak_days,
  CASE WHEN status = 'day_off' THEN streak_len END AS off_streak_days,
  shift
FROM streaks;

CREATE UNIQUE INDEX v_dtr_consecutive_streaks_pk
  ON public.v_dtr_consecutive_streaks (guard_id, work_date);

CREATE INDEX v_dtr_consecutive_streaks_det_date
  ON public.v_dtr_consecutive_streaks (detachment_id, work_date);

CREATE INDEX v_dtr_consecutive_streaks_duty
  ON public.v_dtr_consecutive_streaks (duty_streak_days)
  WHERE duty_streak_days IS NOT NULL;

CREATE INDEX v_dtr_consecutive_streaks_off
  ON public.v_dtr_consecutive_streaks (off_streak_days)
  WHERE off_streak_days IS NOT NULL;

GRANT SELECT ON public.v_dtr_consecutive_streaks TO authenticated;

CREATE OR REPLACE VIEW public.v_dtr_duty_streak_current AS
WITH latest AS (
  SELECT DISTINCT ON (guard_id)
    guard_id, detachment_id, work_date, duty_streak_days, off_streak_days, shift
  FROM public.v_dtr_consecutive_streaks
  ORDER BY guard_id, work_date DESC
)
SELECT
  guard_id,
  detachment_id,
  work_date AS latest_work_date,
  duty_streak_days AS current_duty_streak,
  shift
FROM latest
WHERE duty_streak_days IS NOT NULL;

GRANT SELECT ON public.v_dtr_duty_streak_current TO authenticated;

CREATE OR REPLACE FUNCTION public.refresh_consecutive_streaks()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  REFRESH MATERIALIZED VIEW CONCURRENTLY public.v_dtr_consecutive_streaks;
END;
$$;

SELECT cron.schedule(
  'refresh-consecutive-streaks',
  '*/5 * * * *',
  $$SELECT public.refresh_consecutive_streaks();$$
);


-- (B) Bundled RPC — single jsonb response replaces the 6-query Promise.all
CREATE OR REPLACE FUNCTION public.non_compliance_load(
  p_detachment_ids uuid[],
  p_period_start   date,
  p_period_end     date,
  p_client_kind    text
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'incidents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',       guard_id,
        'detachment_id',  detachment_id,
        'incident_date',  incident_date,
        'incident_type',  incident_type,
        'incident_at',    incident_at,
        'shift',          shift
      ))
      FROM v_dtr_noncompliance_incidents
      WHERE detachment_id = ANY(p_detachment_ids)
        AND incident_date BETWEEN p_period_start AND p_period_end
        AND incident_type IN ('late_start', 'missing_end')
    ), '[]'::jsonb),

    'streaks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',          guard_id,
        'detachment_id',     detachment_id,
        'work_date',         work_date,
        'duty_streak_days',  duty_streak_days,
        'off_streak_days',   off_streak_days,
        'shift',             shift
      ))
      FROM v_dtr_consecutive_streaks
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND (duty_streak_days >= 7 OR off_streak_days >= 2)
    ), '[]'::jsonb),

    'uir_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',       guard_id,
        'detachment_id',  detachment_id,
        'store_id',       store_id,
        'deviation_date', deviation_date,
        'kind',           kind,
        'uir_id',         uir_id,
        'uir_count',      uir_count,
        'deviation_at',   deviation_at,
        'shift',          shift
      ))
      FROM v_uir_deviations
      WHERE detachment_id = ANY(p_detachment_ids)
        AND deviation_date BETWEEN p_period_start AND p_period_end
    ), '[]'::jsonb),

    'inspection_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id',                   id,
        'client_kind',          client_kind,
        'guard_id',             guard_id,
        'guard_name',           guard_name,
        'detachment_id',        detachment_id,
        'sa_id',                sa_id,
        'submitted_at',         submitted_at,
        'haircut_flagged',      haircut_flagged,
        'uniform_flagged',      uniform_flagged,
        'bearing_low',          bearing_low,
        'attitude_low',         attitude_low,
        'logbook_flagged',      logbook_flagged,
        'sec_procedures_low',   sec_procedures_low
      ))
      FROM v_inspection_deviations
      WHERE client_kind = p_client_kind
        AND detachment_id = ANY(p_detachment_ids)
        AND submitted_at >= (p_period_start::timestamptz)
        AND submitted_at <= ((p_period_end + INTERVAL '1 day')::timestamptz)
    ), '[]'::jsonb),

    'unmanned', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id',            id,
        'detachment_id', detachment_id,
        'work_date',     work_date,
        'shift',         shift
      ))
      FROM unmanned_post_reviews
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND review_status = 'approved'
    ), '[]'::jsonb),

    'duty_warnings', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',             guard_id,
        'detachment_id',        detachment_id,
        'latest_work_date',     latest_work_date,
        'current_duty_streak',  current_duty_streak,
        'shift',                shift
      ))
      FROM v_dtr_duty_streak_current
      WHERE detachment_id = ANY(p_detachment_ids)
        AND current_duty_streak IN (5, 6)
    ), '[]'::jsonb)
  );
$$;

GRANT EXECUTE ON FUNCTION public.non_compliance_load(uuid[], date, date, text) TO authenticated;
