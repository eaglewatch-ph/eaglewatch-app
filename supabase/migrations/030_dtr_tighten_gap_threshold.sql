-- ================================================================
-- Migration 030: Tighten extension/undertime threshold to 1 minute
--
-- Before: is_extension  = hours_rendered > prescribed + 0.5   (30 min slack)
--         is_undertime  = hours_rendered < prescribed         (exact)
-- After:  is_extension  = hours_rendered > prescribed + 1/60  (>1 min over)
--         is_undertime  = hours_rendered < prescribed - 1/60  (>1 min under)
--
-- Any duty gap greater than one minute above or below the detachment's
-- authorized hours is now flagged.
-- ================================================================

CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
  v_tol        numeric := 1.0 / 60.0;  -- 1 minute in hours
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

    INSERT INTO public.dtr_entries (
      guard_id, store_id, detachment_id, work_date, time_out, status, shift,
      hours_worked, hours_rendered, is_extension, is_undertime
    )
    VALUES (
      NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, NEW.submitted_at, 'present', NEW.shift,
      NULL, NEW.hours_rendered,
      CASE
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered > v_prescribed + v_tol
        THEN true ELSE false
      END,
      CASE
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered < v_prescribed - v_tol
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
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered > v_prescribed + v_tol
        THEN true ELSE false
      END,
      is_undertime   = CASE
        WHEN NEW.hours_rendered IS NOT NULL
          AND v_prescribed IS NOT NULL
          AND NEW.hours_rendered < v_prescribed - v_tol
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

-- Backfill existing rows with the tightened threshold.
UPDATE public.dtr_entries d
SET is_extension = (
      d.status = 'present'
      AND d.hours_rendered IS NOT NULL
      AND d.detachment_id IS NOT NULL
      AND d.hours_rendered > COALESCE(
            public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift),
            d.hours_rendered + 1
          ) + (1.0 / 60.0)
    ),
    is_undertime = (
      d.status = 'present'
      AND d.hours_rendered IS NOT NULL
      AND d.detachment_id IS NOT NULL
      AND d.hours_rendered < COALESCE(
            public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift),
            d.hours_rendered + 1
          ) - (1.0 / 60.0)
    );

-- Recompute flag_type for every (detachment, date) pair.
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
