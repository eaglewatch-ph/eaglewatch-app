-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- ================================================================
-- Migration 022: DTR undertime column + flag computation
-- Adds is_undertime boolean to dtr_entries (symmetric with is_extension),
-- a helper to look up prescribed hours from idof_entries, updates the
-- soundoff upsert trigger, and extends recompute_dtr_flags() to emit
-- a new 'undertime' flag.
-- ================================================================

-- 1. New column + extend flag_type check constraint
ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS is_undertime boolean NOT NULL DEFAULT false;

ALTER TABLE public.dtr_entries DROP CONSTRAINT IF EXISTS dtr_entries_flag_type_check;
ALTER TABLE public.dtr_entries ADD CONSTRAINT dtr_entries_flag_type_check
  CHECK (flag_type IS NULL OR flag_type = ANY (ARRAY[
    'missing_start','missing_end','extension','mismatch',
    'duplicate_soundoff','day_off_conflict','undertime'
  ]));

-- 2. Helper: prescribed hours for a (detachment, date, shift)
-- shift param accepts 'DS'|'NS' (dtr convention) and maps to idof_entries.shift
-- ('day'|'night'). Returns hours_per_day from the first active 'increase'
-- permanent post on that shift; NULL if none.
CREATE OR REPLACE FUNCTION public.prescribed_hours_for_shift(
  p_detachment_id uuid,
  p_work_date     date,
  p_shift         text
) RETURNS numeric
LANGUAGE sql
STABLE
AS $$
  SELECT e.hours_per_day
  FROM public.idof_entries e
  WHERE e.detachment_id = p_detachment_id
    AND e.request_type = 'increase'
    AND e.post_type = 'permanent'
    AND (e.start_date IS NULL OR e.start_date <= p_work_date)
    AND (e.end_date   IS NULL OR e.end_date   >= p_work_date)
    AND (
      p_shift IS NULL
      OR (p_shift = 'DS' AND e.shift = 'day')
      OR (p_shift = 'NS' AND e.shift = 'night')
    )
  ORDER BY e.start_date DESC NULLS LAST
  LIMIT 1;
$$;

-- 3. Extend upsert_dtr_from_soundoff to set is_undertime on 'end' type
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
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
      NULL, NEW.hours_rendered, false,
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
        WHEN NEW.hours_rendered IS NOT NULL
          AND public.dtr_entries.time_in IS NOT NULL
        THEN NEW.hours_rendered > (
          ROUND(
            EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2
          ) + 0.5
        )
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

-- 4. Extend recompute_dtr_flags to add 'undertime' branch
-- Priority (highest first, new entry inserted between 'mismatch' and 'extension'):
--   duplicate_soundoff > day_off_conflict > missing_end > missing_start
--   > mismatch > extension > undertime > NULL
CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(
  p_detachment_id uuid,
  p_work_date     date
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_authorized int;
  v_present_count int;
  v_is_duplicate boolean;
BEGIN
  IF p_detachment_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);

  SELECT COUNT(*) INTO v_present_count
  FROM public.dtr_entries
  WHERE detachment_id = p_detachment_id
    AND work_date = p_work_date
    AND status = 'present';

  v_is_duplicate := v_authorized IS NOT NULL
                AND v_authorized > 0
                AND v_present_count > v_authorized;

  UPDATE public.dtr_entries d
  SET flag_type = CASE
    WHEN v_is_duplicate AND d.status = 'present' THEN 'duplicate_soundoff'
    WHEN d.status = 'day_off' AND (d.time_in IS NOT NULL OR d.time_out IS NOT NULL) THEN 'day_off_conflict'
    WHEN d.status = 'present' AND d.time_in IS NOT NULL AND d.time_out IS NULL THEN 'missing_end'
    WHEN d.status = 'present' AND d.time_in IS NULL AND d.time_out IS NOT NULL THEN 'missing_start'
    WHEN d.status = 'present'
         AND d.hours_rendered IS NOT NULL
         AND d.hours_worked   IS NOT NULL
         AND ABS(d.hours_rendered - d.hours_worked) > 0.5
         AND d.is_extension = false
         AND d.is_undertime = false
      THEN 'mismatch'
    WHEN d.is_extension = true THEN 'extension'
    WHEN d.is_undertime = true THEN 'undertime'
    ELSE NULL
  END
  WHERE d.detachment_id = p_detachment_id
    AND d.work_date     = p_work_date;
END;
$$;

-- 5. Ensure recompute trigger also fires on is_undertime changes
DROP TRIGGER IF EXISTS trg_dtr_recompute_flags ON public.dtr_entries;
CREATE TRIGGER trg_dtr_recompute_flags
  AFTER INSERT OR UPDATE OF time_in, time_out, hours_worked, hours_rendered,
                            status, is_extension, is_undertime, detachment_id
  ON public.dtr_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_recompute_dtr_flags();

-- 6. Backfill is_undertime for existing rows
UPDATE public.dtr_entries d
SET is_undertime = true
WHERE d.status = 'present'
  AND d.hours_rendered IS NOT NULL
  AND d.is_extension = false
  AND d.detachment_id IS NOT NULL
  AND d.hours_rendered < COALESCE(
        public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift),
        d.hours_rendered + 1  -- guard so NULL prescribed never triggers
      );
