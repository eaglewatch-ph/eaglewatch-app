-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- ================================================================
-- Switch is_extension to "stayed past the official shift end time".
--
-- Before: is_extension = hours_rendered > prescribed_hours_for_shift
--         (a guard who clocks in early and leaves exactly on time
--         incorrectly appears as an extension because rendered > prescribed)
--
-- After:  is_extension = time_out > duty_*_end timestamp for the shift
--         Fallback to the prescribed-hours rule when duty_*_end IS NULL
--         on the detachment row, so detachments without configured end-
--         times never silently lose extension flags.
--
-- Night-shift midnight crossing: when duty_ns_end < duty_ns_start the
-- end time belongs to work_date + 1 day (e.g., 18:00 start → 06:00
-- end on the following morning).
--
-- is_undertime logic is unchanged.
-- ================================================================

-- ----------------------------------------------------------------
-- 1. Helper: resolve the scheduled shift-end as a timestamptz.
--    Returns NULL when the detachment has no configured end time
--    for the given shift, so callers can fall back cleanly.
-- ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.duty_end_for_shift(
  p_detachment_id uuid,
  p_work_date     date,
  p_shift         text
) RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN p_shift = 'DS' AND d.duty_ds_end IS NOT NULL
      THEN (p_work_date::timestamp + d.duty_ds_end::time) AT TIME ZONE 'Asia/Manila'

    WHEN p_shift = 'NS' AND d.duty_ns_end IS NOT NULL AND d.duty_ns_start IS NOT NULL
      THEN (
        p_work_date::timestamp
        + d.duty_ns_end::time
        + CASE
            WHEN d.duty_ns_end < d.duty_ns_start THEN INTERVAL '1 day'
            ELSE INTERVAL '0'
          END
      ) AT TIME ZONE 'Asia/Manila'

    ELSE NULL
  END
  FROM public.detachments d
  WHERE d.id = p_detachment_id;
$$;

-- ----------------------------------------------------------------
-- 2. Rewrite the trigger function with new is_extension logic.
--    Only the type='end' branch's is_extension expression changes;
--    is_undertime, type='start', and type='day_off' are untouched.
-- ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
  v_end_ts     timestamptz;
BEGIN
  v_work_date := NEW.submitted_at::date;

  IF NEW.type = 'start' THEN
    INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, time_in, status, shift)
    VALUES (NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, NEW.submitted_at, 'present', NEW.shift)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF NEW.type = 'end' THEN
    v_prescribed := public.prescribed_hours_for_shift(NEW.detachment_id, v_work_date, NEW.shift);
    v_end_ts     := public.duty_end_for_shift(NEW.detachment_id, v_work_date, NEW.shift);

    INSERT INTO public.dtr_entries (
      guard_id, store_id, detachment_id, work_date, time_out, status, shift,
      hours_worked, hours_rendered, is_extension, is_undertime
    )
    VALUES (
      NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, NEW.submitted_at, 'present', NEW.shift,
      NULL, NEW.hours_rendered,
      -- is_extension: past-end-time when end configured; fallback to prescribed-hours
      CASE
        WHEN v_end_ts IS NOT NULL THEN NEW.submitted_at > v_end_ts
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered > v_prescribed
        THEN true
        ELSE false
      END,
      -- is_undertime: unchanged (prescribed-hours rule)
      CASE
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered < v_prescribed
        THEN true ELSE false
      END
    )
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = NEW.submitted_at,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(
          EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2
        )
        ELSE NULL
      END,
      hours_rendered = NEW.hours_rendered,
      is_extension   = CASE
        WHEN v_end_ts IS NOT NULL THEN NEW.submitted_at > v_end_ts
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered > v_prescribed
        THEN true
        ELSE false
      END,
      is_undertime   = CASE
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered < v_prescribed
        THEN true ELSE false
      END,
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();

  ELSIF NEW.type = 'day_off' THEN
    INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, hours_worked)
    VALUES (NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, 'day_off', 0)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = 'day_off',
      detachment_id  = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      is_undertime   = false,
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
  END IF;

  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------
-- 3. Backfill: recompute is_extension on all historical dtr_entries
--    using the same logic as the trigger.
-- ----------------------------------------------------------------
UPDATE public.dtr_entries d
SET is_extension = (
  SELECT CASE
    WHEN d.status <> 'present'      THEN false
    WHEN d.time_out IS NULL          THEN false
    WHEN d.detachment_id IS NULL     THEN false
    WHEN end_ts IS NOT NULL          THEN d.time_out > end_ts
    WHEN d.hours_rendered IS NOT NULL
      THEN d.hours_rendered > COALESCE(
             public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift),
             d.hours_rendered + 1
           )
    ELSE false
  END
  FROM (SELECT public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift) AS end_ts) sub
);

-- ----------------------------------------------------------------
-- 4. Recompute flag_type per (detachment, work_date) since
--    is_extension drives the flag.
-- ----------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT detachment_id, work_date
    FROM public.dtr_entries
    WHERE detachment_id IS NOT NULL
  LOOP
    PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date);
  END LOOP;
END $$;
