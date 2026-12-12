-- upsert_dtr_from_dar carried its own hours-only is_extension rule, so the
-- estate had two copies and lib/dtr/extension-rule.test.ts could only see one.
-- No DAR-sourced dtr_entries row has ever existed (0 all-time, 2 dar_entries
-- total), so this cannot move a row today; it exists so the "one copy of the
-- rule" claim in docs/runbooks/extension-signals.md is actually true.
--
-- The DAR path is in fact a BETTER fit for Rule C's plausibility gate than the
-- sound-off path: DAR time_in/time_out are real clock times a supervisor
-- records, not submission timestamps, so the clock arm is meaningful rather
-- than filing-lag noise.
--
-- Everything below is the live definition verbatim except the is_extension
-- expression. is_undertime is deliberately untouched — Rule C only ever
-- covered the extension flag.

CREATE OR REPLACE FUNCTION public.upsert_dtr_from_dar()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_counts_as_present boolean;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
BEGIN
  -- Skip drafts.
  IF NEW.draft_or_submitted = 'draft' THEN
    RETURN NEW;
  END IF;

  -- Skip rows with no guard (unmanned posts don't get dtr_entries rows).
  IF NEW.guard_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Data-driven status branching: look up counts_as_present from dar_status_codes
  -- so new status codes added later are automatically classified.
  SELECT counts_as_present INTO v_counts_as_present
  FROM public.dar_status_codes
  WHERE code = NEW.status_code;

  -- Unknown status (FK should prevent this, but defensive).
  IF v_counts_as_present IS NULL THEN
    RETURN NEW;
  END IF;

  -- Leave branch: any status that doesn't count as present.
  -- 'day_off' also has counts_as_present=false; the CASE picks the right dtr_entries.status.
  -- store_id is intentionally NOT written -- DAR is detachment-scoped, and on UPDATE
  -- Postgres preserves whatever store_id a prior soundoff-sourced row had.
  IF NOT v_counts_as_present THEN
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

  -- counts_as_present branch (present / AUGMENT / BORROWED).
  IF NEW.time_in IS NOT NULL AND NEW.time_out IS NOT NULL THEN
    v_hours := ROUND(EXTRACT(EPOCH FROM (NEW.time_out - NEW.time_in)) / 3600.0, 2);
    v_prescribed := public.prescribed_hours_for_shift(NEW.detachment_id, NEW.work_date, NEW.shift);
    v_duty_end   := public.duty_end_for_shift(NEW.detachment_id, NEW.work_date, NEW.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date, NEW.time_in, NEW.time_out,
       'present', NEW.shift, v_hours, v_hours,
       -- Rule C, single-sourced (was: v_prescribed IS NOT NULL AND v_hours > v_prescribed)
       public.dtr_is_extension(v_hours, v_prescribed, NEW.time_in, NEW.time_out, v_duty_end),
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
$function$;
