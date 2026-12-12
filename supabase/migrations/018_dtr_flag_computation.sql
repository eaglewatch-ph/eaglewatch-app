-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- ================================================================
-- Migration 018: DTR flag computation
-- Recomputes flag_type for all DTR entries on a given detachment/date
-- whenever a sound-off arrives. Also exposes a helper function
-- that server actions can call after manual edits.
-- ================================================================

-- Authorized guards per (detachment, date) is derived from idof_entries:
-- sum over permanent-post entries active on that date, adding for 'increase'
-- and subtracting for 'decrease', using the DOW-specific count.
CREATE OR REPLACE FUNCTION public.authorized_guards_on_date(
  p_detachment_id uuid,
  p_work_date     date
) RETURNS integer
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(SUM(
    (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
    (CASE EXTRACT(DOW FROM p_work_date)::int
       WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
       WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
       WHEN 6 THEN e.sat_count END)
  ), 0)::int
  FROM public.idof_entries e
  WHERE e.detachment_id = p_detachment_id
    AND e.post_type = 'permanent'
    AND (e.start_date IS NULL OR e.start_date <= p_work_date)
    AND (e.end_date   IS NULL OR e.end_date   >= p_work_date);
$$;

-- -----------------------------------------------------------------
-- Recompute flag_type for every DTR entry at (detachment_id, work_date).
-- Priority (highest first):
--   duplicate_soundoff > day_off_conflict > missing_end > missing_start
--   > mismatch > extension > NULL
-- -----------------------------------------------------------------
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
      THEN 'mismatch'
    WHEN d.is_extension = true THEN 'extension'
    ELSE NULL
  END
  WHERE d.detachment_id = p_detachment_id
    AND d.work_date     = p_work_date;
END;
$$;

-- -----------------------------------------------------------------
-- Trigger wrapper: after any DTR row changes from the soundoff upsert,
-- recompute flags for that (detachment_id, work_date) group.
-- -----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_dtr_recompute_flags ON public.dtr_entries;

CREATE TRIGGER trg_dtr_recompute_flags
  AFTER INSERT OR UPDATE OF time_in, time_out, hours_worked, hours_rendered,
                            status, is_extension, detachment_id
  ON public.dtr_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_recompute_dtr_flags();

-- -----------------------------------------------------------------
-- Ensure the soundoff upsert also sets detachment_id on dtr_entries,
-- since the flag trigger groups by (detachment_id, work_date).
-- Previously detachment_id was set by migration 011 in its own trigger;
-- here we extend upsert_dtr_from_soundoff to write detachment_id too.
-- -----------------------------------------------------------------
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
    INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, time_in, status)
    VALUES (NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, NEW.submitted_at, 'present')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF NEW.type = 'end' THEN
    INSERT INTO public.dtr_entries (
      guard_id, store_id, detachment_id, work_date, time_out, status,
      hours_worked, hours_rendered, is_extension
    )
    VALUES (
      NEW.guard_id, NEW.store_id, NEW.detachment_id, v_work_date, NEW.submitted_at, 'present',
      NULL, NEW.hours_rendered, false
    )
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = NEW.submitted_at,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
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
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
  END IF;

  RETURN NEW;
END;
$$;
