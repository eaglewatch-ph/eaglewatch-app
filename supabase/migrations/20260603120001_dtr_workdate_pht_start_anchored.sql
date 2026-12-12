-- Start-anchored DTR work_date bucketing.
--
-- Bug: upsert_dtr_from_soundoff used NEW.submitted_at::date, evaluated in the
-- UTC session tz, so an early-morning-PHT clock-in (~06:00 PHT = ~22:00 UTC the
-- previous day) was filed one calendar day early — planting phantom 'present'
-- rows on day-offs and splitting shifts. Fix: a shift belongs to the PHT date
-- of its START; a clock-out (end) inherits its matching open start's date.
-- Night shifts (start one evening, end next morning) stay on the start date.

CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(
  p_guard_id       uuid,
  p_store_id       uuid,
  p_detachment_id  uuid,
  p_shift          text,
  p_type           text,
  p_submitted_at   timestamptz,
  p_hours_rendered numeric
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_pht_date   date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;
  v_work_date  date;
  v_start_at   timestamptz;
  v_prescribed numeric;
  v_end_ts     timestamptz;
BEGIN
  IF p_type = 'start' THEN
    v_work_date := v_pht_date;
    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      source        = 'soundoff',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF p_type = 'end' THEN
    -- Anchor to the matching OPEN start: the most recent start before this end
    -- with no end already closing it. NULL => orphan end (fall back to own date).
    SELECT s.submitted_at INTO v_start_at
    FROM public.guard_soundoffs s
    WHERE s.guard_id = p_guard_id
      AND s.type = 'start'
      AND s.submitted_at < p_submitted_at
      AND NOT EXISTS (
        SELECT 1 FROM public.guard_soundoffs e
        WHERE e.guard_id = p_guard_id AND e.type = 'end'
          AND e.submitted_at > s.submitted_at
          AND e.submitted_at < p_submitted_at)
    ORDER BY s.submitted_at DESC
    LIMIT 1;

    v_work_date  := COALESCE((v_start_at AT TIME ZONE 'Asia/Manila')::date, v_pht_date);
    v_prescribed := public.prescribed_hours_for_shift(p_detachment_id, v_work_date, p_shift);
    v_end_ts     := public.duty_end_for_shift(p_detachment_id, v_work_date, p_shift);

    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift,
       NULL, p_hours_rendered,
       CASE
         WHEN p_submitted_at IS NULL THEN false
         WHEN v_end_ts IS NOT NULL THEN p_submitted_at > v_end_ts
         WHEN p_hours_rendered IS NOT NULL AND v_prescribed IS NOT NULL AND p_hours_rendered > v_prescribed THEN true
         ELSE false
       END,
       CASE
         WHEN p_hours_rendered IS NOT NULL AND v_prescribed IS NOT NULL AND p_hours_rendered < v_prescribed THEN true
         ELSE false
       END,
       'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = EXCLUDED.time_out,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(EXTRACT(EPOCH FROM (EXCLUDED.time_out - public.dtr_entries.time_in)) / 3600.0, 2)
        ELSE NULL END,
      hours_rendered = EXCLUDED.hours_rendered,
      is_extension   = EXCLUDED.is_extension,
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'soundoff',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();

  ELSIF p_type = 'day_off' THEN
    v_work_date := v_pht_date;
    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, status, hours_worked, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, 'day_off', 0, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = 'day_off',
      detachment_id  = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      is_undertime   = false,
      source         = 'soundoff',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
  END IF;
END;
$$;

-- The live trigger now just delegates to the shared routine.
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  PERFORM public.apply_soundoff_to_dtr(
    NEW.guard_id, NEW.store_id, NEW.detachment_id, NEW.shift, NEW.type,
    NEW.submitted_at, NEW.hours_rendered);
  RETURN NEW;
END;
$$;

-- Supports the end->start lookup above (and the backfill replay).
CREATE INDEX IF NOT EXISTS idx_guard_soundoffs_guard_submitted
  ON public.guard_soundoffs (guard_id, submitted_at);

-- Lock down the SECURITY DEFINER routine: callable only by service_role (the
-- trigger runs as definer regardless). Prevents anon/authenticated from
-- forging dtr_entries via /rest/v1/rpc/* (default PUBLIC grant). See
-- 20260601_140000_advisor_function_hardening.sql.
REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)
  TO service_role;
