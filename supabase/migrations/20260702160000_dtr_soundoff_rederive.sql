-- Sound-off day-off guard — PR A correctness fixes (extends 20260702150000).
--
-- Sound-offs are the source of truth for dtr_entries (CLAUDE.md invariant #2).
-- The 20260702150000 backstop only fired on INSERT and reasoned from the DTR
-- cell's own columns, which left several gaps the Fable review surfaced:
--
--   #1  Deleting a Start left `time_in` on the cell, so a refiled Day-Off
--       no-op'd against the stale column and payroll stayed 'present' on a
--       rest day. Fix: (a) re-derive the cell on UPDATE/DELETE (#5 below) and
--       (b) make the Day-Off no-op reason from LIVE sound-offs (does any
--       start/end still anchor to this work_date?) not the DTR columns.
--   #3  The start/end status flip clobbered admin-corrected (manually_edited)
--       cells. Gate the flip on `manually_edited_at IS NULL` — manual cells win
--       over sound-offs in BOTH directions (owner policy).
--   #4  The Day-Off no-op protected leave/holiday only; `absent` (and manual)
--       cells were unprotected despite the header comment. Add both.
--   #5  Nothing re-derived a cell when a sound-off was edited or deleted (the
--       INSERT-only trigger). Add AFTER UPDATE / AFTER DELETE re-derivation.
--   #9  Flipping day_off->present via a Start left hours_worked=0 (the day_off
--       remnant), so an open shift read as a 0-hour day. Reset it to NULL.
--
-- Anchoring rule (unchanged, now centralised in soundoff_work_date): a Start /
-- Day-Off belongs to its own PHT date; an End belongs to the PHT date of the
-- matching OPEN Start it closes (else its own date — an orphan end).

-- ---------------------------------------------------------------------------
-- soundoff_work_date: the single source of the (guard_id, work_date) mapping.
-- apply_soundoff_to_dtr, the Day-Off live-check, and the re-derivation replay
-- all key on this, so a sound-off always lands on exactly one cell.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.soundoff_work_date(
  p_guard_id uuid, p_type text, p_submitted_at timestamptz)
 RETURNS date
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_type = 'end' THEN COALESCE(
      -- PHT date of the most recent Start before this End with no End already
      -- closing it (the matching open Start).
      (SELECT (s.submitted_at AT TIME ZONE 'Asia/Manila')::date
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
        LIMIT 1),
      -- Orphan end: fall back to its own PHT date.
      (p_submitted_at AT TIME ZONE 'Asia/Manila')::date)
    ELSE (p_submitted_at AT TIME ZONE 'Asia/Manila')::date
  END
$function$;

-- ---------------------------------------------------------------------------
-- apply_soundoff_to_dtr: re-created with the #1/#3/#4/#9 fixes. Incremental
-- upsert used by BOTH the INSERT trigger and the re-derivation replay.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(p_guard_id uuid, p_store_id uuid, p_detachment_id uuid, p_shift text, p_type text, p_submitted_at timestamp with time zone, p_hours_rendered numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
  v_end_ts     timestamptz;
BEGIN
  IF p_type = 'start' THEN
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;
    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      -- A start means the guard reported: clear a stale day_off. #3: never flip
      -- an admin-corrected (manually_edited) cell — manual wins over sound-offs.
      status        = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN 'present' ELSE public.dtr_entries.status END,
      -- #9: when flipping day_off->present, drop the day_off's 0/NULL hours so
      -- the now-open shift reads as pending-time-out, not a 0-hour day.
      hours_worked  = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN NULL ELSE public.dtr_entries.hours_worked END,
      hours_rendered = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN NULL ELSE public.dtr_entries.hours_rendered END,
      source        = 'soundoff',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF p_type = 'end' THEN
    v_work_date  := public.soundoff_work_date(p_guard_id, 'end', p_submitted_at);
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
      -- An end means the guard rendered duty: clear a stale day_off. #3: never
      -- flip an admin-corrected (manually_edited) cell.
      status        = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN 'present' ELSE public.dtr_entries.status END,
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
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;

    -- #1: reason from the SOUND-OFFS, not the DTR columns. A day_off is a no-op
    -- when ANY worked sound-off (start/end) still anchors to this work_date —
    -- even if a since-deleted Start left a stale time_in behind. End-anchoring
    -- (an NS end at 06:00 belongs to yesterday) is handled by soundoff_work_date.
    IF NOT EXISTS (
      SELECT 1 FROM public.guard_soundoffs g
       WHERE g.guard_id = p_guard_id
         AND g.type IN ('start', 'end')
         AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = v_work_date
    ) THEN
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
        updated_at     = now()
      -- #4: never overwrite an authoritative leave/holiday/absent cell or an
      -- admin-corrected (manually_edited) cell — the existing cell wins.
      WHERE public.dtr_entries.status NOT IN ('leave', 'holiday', 'absent')
        AND public.dtr_entries.manually_edited_at IS NULL;
    END IF;
  END IF;
END;
$function$;

-- ---------------------------------------------------------------------------
-- rederive_dtr_cell: rebuild one (guard_id, work_date) cell from scratch out of
-- whatever sound-offs still anchor to it. The structural fix (#5): an edit or
-- delete of a sound-off now heals the derived cell instead of leaving a ghost.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_manual timestamptz;
  r RECORD;
BEGIN
  IF p_work_date IS NULL THEN RETURN; END IF;

  -- Manual cells win over sound-offs in both directions — never rebuild them.
  SELECT manually_edited_at INTO v_manual
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL THEN RETURN; END IF;

  -- Drop the sound-off-derived cell so it rebuilds cleanly. Non-sound-off cells
  -- (dar-sourced leave/holiday/absent) are left for their own source to own.
  -- If no sound-offs remain below, the cell simply stays deleted.
  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
     AND source = 'soundoff' AND manually_edited_at IS NULL;

  -- Replay every remaining sound-off that anchors to this work_date, in order.
  -- apply_soundoff_to_dtr recomputes the same anchor, so each upsert lands here
  -- (a Start rebuilds time_in; its End rebuilds time_out + hours; a lone
  -- Day-Off rebuilds the rest day).
  FOR r IN
    SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type,
           g.submitted_at, g.hours_rendered
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
     ORDER BY g.submitted_at ASC
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type,
      r.submitted_at, r.hours_rendered);
  END LOOP;
END;
$function$;

-- ---------------------------------------------------------------------------
-- Re-derivation trigger (#5). Fires on UPDATE / DELETE of a sound-off and
-- rebuilds the affected cell(s). An edit that moves the timestamp / changes the
-- type can shift the anchor, so both the OLD and the NEW work_date are rebuilt.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rederive_dtr_from_soundoff_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_old_date date;
  v_new_date date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_old_date := public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at);
    PERFORM public.rederive_dtr_cell(OLD.guard_id, v_old_date);
    RETURN OLD;
  ELSE  -- UPDATE
    v_new_date := public.soundoff_work_date(NEW.guard_id, NEW.type, NEW.submitted_at);
    PERFORM public.rederive_dtr_cell(NEW.guard_id, v_new_date);
    v_old_date := public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at);
    IF OLD.guard_id IS DISTINCT FROM NEW.guard_id
       OR v_old_date IS DISTINCT FROM v_new_date THEN
      PERFORM public.rederive_dtr_cell(OLD.guard_id, v_old_date);
    END IF;
    RETURN NEW;
  END IF;
END;
$function$;

DROP TRIGGER IF EXISTS trg_rederive_dtr_after_update ON public.guard_soundoffs;
CREATE TRIGGER trg_rederive_dtr_after_update
  AFTER UPDATE ON public.guard_soundoffs
  FOR EACH ROW
  WHEN (OLD.type IS DISTINCT FROM NEW.type
     OR OLD.shift IS DISTINCT FROM NEW.shift
     OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id
     OR OLD.hours_rendered IS DISTINCT FROM NEW.hours_rendered
     OR OLD.submitted_at IS DISTINCT FROM NEW.submitted_at
     OR OLD.store_id IS DISTINCT FROM NEW.store_id)
  EXECUTE FUNCTION public.rederive_dtr_from_soundoff_change();

DROP TRIGGER IF EXISTS trg_rederive_dtr_after_delete ON public.guard_soundoffs;
CREATE TRIGGER trg_rederive_dtr_after_delete
  AFTER DELETE ON public.guard_soundoffs
  FOR EACH ROW
  EXECUTE FUNCTION public.rederive_dtr_from_soundoff_change();

-- ---------------------------------------------------------------------------
-- Hardening: these SECURITY DEFINER routines write dtr_entries; keep them
-- callable only by service_role (the triggers run as definer regardless).
-- Mirrors 20260603120001. Also re-hardens apply_soundoff_to_dtr, whose ACL
-- had drifted back to anon/authenticated after an intervening CREATE OR REPLACE.
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.soundoff_work_date(uuid,text,timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.soundoff_work_date(uuid,text,timestamptz)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid,date)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.rederive_dtr_from_soundoff_change()
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_from_soundoff_change()
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)
  TO service_role;
