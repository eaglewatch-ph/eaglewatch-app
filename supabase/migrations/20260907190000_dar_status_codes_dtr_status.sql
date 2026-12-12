-- DAR → DTR status mapping: stop crediting AWOL / suspended / under-investigation
-- guards with a REST DAY.
--
-- THE DEFECT (latent — DAR has never been switched on, see below)
-- `upsert_dtr_from_dar()` wrote the non-present branch as:
--
--     CASE WHEN NEW.status_code = 'day_off' THEN 'day_off' ELSE 'leave' END
--
-- Every `dar_status_codes` row with counts_as_present = false that is not
-- literally `day_off` therefore landed in dtr_entries as status `leave`. Four
-- of those thirteen codes are the opposite of rest:
--
--     AWOL  Absent without leave
--     SUSP  Suspended
--     UI    Under investigation
--     RTB   Returned to bench
--
-- and DTR `leave` is a rest day to the duty-streak rule — it is one of the
-- three bounding statuses in `duty_streak_is_bounded()` and in the `bounded`
-- CTE of `v_dtr_consecutive_streaks`. So an AWOL or suspended guard's next duty
-- run would have started `streak_start_evidence = 'rested'`: the consecutive-duty
-- violation that AWOL day should have exposed gets silently absolved instead.
-- `absent` is deliberately NOT a bounding status ("being absent is not resting",
-- 20260817170000_gds_without_dayoff_bounded.sql) — it is a gap, which drops the
-- streak start to 'filing_gap'/'unknown'. That is the safe direction.
--
-- WHY IT IS STILL LATENT: `dar_entries` holds 3 rows on prod, all `draft`, and
-- the trigger returns immediately on draft — so zero DAR-sourced dtr_entries
-- rows have ever existed. Nothing to backfill; this is a fix-before-launch.
--
-- THE FIX: the same one 20260520021200_group_1_followups.sql already reached for
-- when the hardcoded status list let RTB fall through — push the decision into
-- the table instead of a CASE in the function. `dar_status_codes.dtr_status`
-- names the dtr_entries.status each code produces, NOT NULL, so a code added
-- later cannot silently inherit a rest day from an ELSE branch. The FK
-- dar_entries.status_code -> dar_status_codes.code means these 16 rows are the
-- whole universe of codes the trigger can ever see.
--
-- Leave-vs-absent split, and how it lines up with the movement-side rule
-- (REST_CREDITING_LEAVE_TYPES in lib/movements/leave-window.ts):
--   201L EDL EL ML PL SL TRN VL -> 'leave'   rest; PL covers both maternity and
--                                            paternity leave, ML (mourning) has
--                                            no movement counterpart but is
--                                            plainly rest
--   AWOL SUSP UI RTB            -> 'absent'  unavailable, NOT resting — the same
--                                            four out-statuses leave-window.ts
--                                            already excludes by name
--   day_off                     -> 'day_off'
--   present AUGMENT BORROWED    -> 'present' (counts_as_present = true; the
--                                            trigger reaches these through its
--                                            time_in/time_out branch, not here)

alter table public.dar_status_codes
  add column if not exists dtr_status text;

-- Explicit per code. The ELSE is reachable only by a code added between this
-- migration being written and being applied; it resolves to the SAFE side
-- (`absent` never credits rest), which is the whole point of the change.
update public.dar_status_codes
   set dtr_status = case
         when code = 'day_off'                                       then 'day_off'
         when code in ('201L','EDL','EL','ML','PL','SL','TRN','VL')  then 'leave'
         when code in ('AWOL','SUSP','UI','RTB')                     then 'absent'
         when counts_as_present                                      then 'present'
         else 'absent'
       end
 where dtr_status is null;

alter table public.dar_status_codes
  alter column dtr_status set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.dar_status_codes'::regclass
       and conname  = 'dar_status_codes_dtr_status_check'
  ) then
    alter table public.dar_status_codes
      add constraint dar_status_codes_dtr_status_check
      check (dtr_status in ('present','absent','day_off','leave','holiday'));
  end if;

  -- Keeps the two classification columns from disagreeing: a code that counts
  -- as present must produce a `present` DTR row and nothing else may.
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.dar_status_codes'::regclass
       and conname  = 'dar_status_codes_present_agrees_with_dtr_status'
  ) then
    alter table public.dar_status_codes
      add constraint dar_status_codes_present_agrees_with_dtr_status
      check (counts_as_present = (dtr_status = 'present'));
  end if;
end $$;

comment on column public.dar_status_codes.dtr_status is
  'The dtr_entries.status that upsert_dtr_from_dar() writes for this code. '
  'NOT NULL on purpose: a new code must state whether it is rest. '
  'day_off/leave/holiday are REST to duty_streak_is_bounded() and to the '
  'bounded CTE of v_dtr_consecutive_streaks; absent is not. AWOL/SUSP/UI/RTB '
  'must therefore stay ''absent'' — see 20260907190000.';

-- Body verbatim from 20260728093000_dar_use_shared_extension_rule.sql (the live
-- definition, read off prod with pg_get_functiondef before writing) except for
-- the non-present INSERT, which now reads dtr_status instead of the CASE.
create or replace function public.upsert_dtr_from_dar()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_counts_as_present boolean;
  v_dtr_status        text;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
BEGIN
  IF NEW.draft_or_submitted = 'draft' THEN
    RETURN NEW;
  END IF;

  IF NEW.guard_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT counts_as_present, dtr_status
    INTO v_counts_as_present, v_dtr_status
  FROM public.dar_status_codes
  WHERE code = NEW.status_code;

  IF v_counts_as_present IS NULL THEN
    RETURN NEW;
  END IF;

  IF NOT v_counts_as_present THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date,
       v_dtr_status,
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
