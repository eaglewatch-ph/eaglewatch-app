-- ================================================================
-- Migration 020: DTR shift column
-- Carries DS/NS onto each DTR row so the UI and DMC print don't
-- need to re-derive it from guard_soundoffs at render time.
-- ================================================================

ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS shift text CHECK (shift IN ('DS','NS'));

-- Backfill: earliest sound-off shift for each (guard, work_date).
WITH first_soundoff AS (
  SELECT DISTINCT ON (s.guard_id, s.submitted_at::date)
    s.guard_id, s.submitted_at::date AS work_date, s.shift
  FROM public.guard_soundoffs s
  WHERE s.shift IS NOT NULL
  ORDER BY s.guard_id, s.submitted_at::date, s.submitted_at ASC
)
UPDATE public.dtr_entries d
SET shift = f.shift
FROM first_soundoff f
WHERE d.guard_id = f.guard_id
  AND d.work_date = f.work_date
  AND d.shift IS DISTINCT FROM f.shift;

-- Secondary fallback: use the employee's default shift if still null.
UPDATE public.dtr_entries d
SET shift = e.shift
FROM public.employees e
WHERE d.guard_id = e.id
  AND d.shift IS NULL
  AND e.shift IN ('DS','NS');

-- Extend the upsert trigger so new/updated DTR rows carry the shift.
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_work_date date;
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
    INSERT INTO public.dtr_entries (
      guard_id, store_id, detachment_id, work_date, time_out, status,
      hours_worked, hours_rendered, is_extension, shift
    )
    VALUES (
      NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, NEW.submitted_at, 'present',
      NULL, NEW.hours_rendered, false, NEW.shift
    )
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = NEW.submitted_at,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(public.dtr_entries.shift, EXCLUDED.shift),
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2)
        ELSE NULL
      END,
      hours_rendered = NEW.hours_rendered,
      is_extension   = CASE
        WHEN NEW.hours_rendered IS NOT NULL AND public.dtr_entries.time_in IS NOT NULL
        THEN NEW.hours_rendered > (
          ROUND(EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2) + 0.5
        )
        ELSE false
      END,
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();

  ELSIF NEW.type = 'day_off' THEN
    INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, hours_worked, shift)
    VALUES (NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, 'day_off', 0, NEW.shift)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = 'day_off',
      detachment_id  = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      shift          = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
  END IF;

  RETURN NEW;
END;
$$;
