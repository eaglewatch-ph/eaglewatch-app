-- 20260520_021000_upsert_dtr_from_dar.sql
--
-- ⚠ SUPERSEDED by 20260520_021200_group_1_followups.sql, which rewrites
-- this function to be data-driven (reads counts_as_present from
-- dar_status_codes instead of a hardcoded IN list). Closed the RTB-status
-- bug. Do not modify this file in place — write a new migration instead.
--
-- DAR → dtr_entries propagation. Fires on INSERT/UPDATE of dar_entries
-- when draft_or_submitted IN ('submitted','amended'). Mirrors
-- upsert_dtr_from_soundoff but sets source='dar'.

CREATE OR REPLACE FUNCTION public.upsert_dtr_from_dar()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prescribed numeric;
  v_hours      numeric;
BEGIN
  -- Skip drafts.
  IF NEW.draft_or_submitted = 'draft' THEN
    RETURN NEW;
  END IF;

  -- Skip rows with no guard (unmanned posts don't get dtr_entries rows).
  IF NEW.guard_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Status-driven branching mirrors the soundoff trigger.
  IF NEW.status_code IN ('day_off','VL','EL','SL','PL','ML','TRN','EDL','201L','AWOL','SUSP','UI') THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date,
       CASE WHEN NEW.status_code = 'day_off' THEN 'day_off' ELSE 'leave' END,
       0, 'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = EXCLUDED.status,
      detachment_id  = EXCLUDED.detachment_id,
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      is_undertime   = false,
      source         = 'dar',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
    RETURN NEW;
  END IF;

  -- Present / AUGMENT / BORROWED with time_in + time_out → compute hours.
  IF NEW.time_in IS NOT NULL AND NEW.time_out IS NOT NULL THEN
    v_hours := ROUND(EXTRACT(EPOCH FROM (NEW.time_out - NEW.time_in)) / 3600.0, 2);
    v_prescribed := public.prescribed_hours_for_shift(NEW.detachment_id, NEW.work_date, NEW.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date, NEW.time_in, NEW.time_out,
       'present', NEW.shift, v_hours, v_hours,
       (v_prescribed IS NOT NULL AND v_hours > v_prescribed),
       (v_prescribed IS NOT NULL AND v_hours < v_prescribed),
       'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in        = EXCLUDED.time_in,
      time_out       = EXCLUDED.time_out,
      status         = 'present',
      detachment_id  = EXCLUDED.detachment_id,
      shift          = EXCLUDED.shift,
      hours_worked   = EXCLUDED.hours_worked,
      hours_rendered = EXCLUDED.hours_rendered,
      is_extension   = EXCLUDED.is_extension,
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'dar',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
    RETURN NEW;
  END IF;

  -- Time_in only (mid-shift submit): set time_in but leave hours null.
  IF NEW.time_in IS NOT NULL THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date, NEW.time_in,
       'present', NEW.shift, 'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      detachment_id = EXCLUDED.detachment_id,
      shift         = EXCLUDED.shift,
      source        = 'dar',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS upsert_dtr_from_dar_trg ON public.dar_entries;
CREATE TRIGGER upsert_dtr_from_dar_trg
  AFTER INSERT OR UPDATE ON public.dar_entries
  FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_dar();
