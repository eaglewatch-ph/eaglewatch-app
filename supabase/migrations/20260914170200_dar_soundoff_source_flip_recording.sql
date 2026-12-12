-- Make both DTR propagation paths say what they overwrote, and stop the DAR
-- silently destroying a manual correction. Spec §5.5, plus the §5.9 carry.
--
-- Today dar_apply_entry_to_dtr's ON CONFLICT DO UPDATE inspects neither the
-- existing `source` nor `manually_edited_at`. So:
--   * a DAR replaces a guard's sound-off evidence (07:03 -> 19:12 becomes
--     07:00 -> 19:00) and stamps source='dar'; the real times are gone;
--   * a DAR also replaces an admin's manual correction — the one write on this
--     table that carries a reason code and an editor — with no trace at all.
--     PR2 (20260911180000) already established that the DAR's *reconcile* path
--     must never touch a manually_edited_at cell; its *propagate* path was the
--     half that never got the rule.
--   * apply_soundoff_to_dtr reverses the first case later and resets
--     source='soundoff', so which one a cell holds depends only on who wrote
--     last.
--
-- Behaviour changes, deliberately asymmetric:
--   DAR side   — a manually corrected cell is now KEPT, and the DAR's intended
--                values are recorded as a 'kept_prior' conflict for an admin to
--                resolve. A DAR is hand-typed for ~22 guard-days at once; a
--                manual DTR edit is one cell, chosen, with a reason.
--   Sound-off side — behaviour UNCHANGED. A sound-off is device evidence for
--                one guard and invariant #2 makes it the source of truth; the
--                DTR pipeline carries ~6,600 rows and is not the place to add a
--                new refusal in this PR. It now RECORDS the flip, nothing more.
--                (Whether a sound-off should also respect manually_edited_at on
--                its time_in/time_out is a real question — it already does for
--                its day_off branch only — but it is a separate change with a
--                far larger blast radius.)

-- ── Shared "something else owns this cell" recorder for the sound-off side ──
CREATE OR REPLACE FUNCTION public.dtr_note_incoming_source(
  p_guard_id uuid,
  p_work_date date,
  p_to_source text,
  p_resolution text,
  p_new_time_in timestamptz,
  p_new_time_out timestamptz,
  p_new_hours numeric,
  p_new_status text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_prior public.dtr_entries;
BEGIN
  SELECT * INTO v_prior
  FROM public.dtr_entries
  WHERE guard_id = p_guard_id AND work_date = p_work_date;

  -- No cell yet, or the same source rewriting its own row: not a flip.
  IF NOT FOUND THEN RETURN; END IF;
  IF v_prior.source IS NOT DISTINCT FROM p_to_source THEN RETURN; END IF;

  PERFORM public.dtr_record_source_conflict(
    v_prior, p_to_source, p_resolution,
    p_new_time_in, p_new_time_out, p_new_hours, p_new_status);
END;
$$;

REVOKE ALL ON FUNCTION public.dtr_note_incoming_source(
  uuid, date, text, text, timestamptz, timestamptz, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dtr_note_incoming_source(
  uuid, date, text, text, timestamptz, timestamptz, numeric, text) TO service_role;

-- ── DAR -> DTR ──────────────────────────────────────────────────────────────
-- Body lifted from 20260911180000 with three additions: the conflict probe, the
-- manual-edit refusal, and time_from_schedule carried onto both write branches.
-- SET search_path is restated because CREATE OR REPLACE REPLACES proconfig
-- wholesale rather than merging it.
CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(d dar_entries)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_counts_as_present boolean;
  v_dtr_status        text;
  v_propagates        boolean;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
  v_prior             public.dtr_entries;
  v_new_status        text;
BEGIN
  IF d.guard_id IS NULL OR d.draft_or_submitted = 'draft' THEN
    RETURN;
  END IF;

  SELECT counts_as_present, dtr_status, propagates_to_dtr
    INTO v_counts_as_present, v_dtr_status, v_propagates
  FROM public.dar_status_codes
  WHERE code = d.status_code;

  -- BORROWED: the guard is at another detachment today and THAT site's DAR owns
  -- their dtr_entries row. Writing anything here would overwrite real hours with
  -- this site's guess. Also the unknown-code path (no row -> NULL).
  IF v_propagates IS NULL OR NOT v_propagates THEN
    RETURN;
  END IF;

  IF v_counts_as_present IS NULL THEN
    RETURN;
  END IF;

  -- A present row with no time in writes nothing (see the final branch), so it
  -- must not raise a conflict either — a write that never happens cannot have
  -- overwritten anything. performDarSubmit refuses this shape by name anyway.
  IF v_counts_as_present AND d.time_in IS NULL THEN
    RETURN;
  END IF;

  -- What this row is about to assert, so a conflict record can state both sides.
  IF NOT v_counts_as_present THEN
    v_hours := 0;
    v_new_status := v_dtr_status;
  ELSE
    v_new_status := 'present';
    IF d.time_out IS NOT NULL THEN
      v_hours := ROUND(EXTRACT(EPOCH FROM (d.time_out - d.time_in)) / 3600.0, 2);
    ELSE
      v_hours := NULL;
    END IF;
  END IF;

  SELECT * INTO v_prior
  FROM public.dtr_entries
  WHERE guard_id = d.guard_id AND work_date = d.work_date;

  IF FOUND THEN
    -- A deliberate human correction, with a reason code and an editor. The DAR
    -- does not get to erase it silently; record what it wanted instead.
    IF v_prior.manually_edited_at IS NOT NULL THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'dar', 'kept_prior', d.time_in, d.time_out, v_hours, v_new_status);
      RETURN;
    END IF;

    IF v_prior.source IS DISTINCT FROM 'dar' THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'dar', 'overwritten', d.time_in, d.time_out, v_hours, v_new_status);
    END IF;
  END IF;

  IF NOT v_counts_as_present THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source, time_from_schedule)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date,
       v_dtr_status,
       0, 'dar', false)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status             = EXCLUDED.status,
      detachment_id      = EXCLUDED.detachment_id,
      time_in            = NULL,
      time_out           = NULL,
      hours_worked       = 0,
      hours_rendered     = NULL,
      is_extension       = false,
      is_undertime       = false,
      source             = 'dar',
      time_from_schedule = false,
      confirmed_by       = NULL,
      confirmed_at       = NULL,
      updated_at         = now();
    RETURN;
  END IF;

  IF d.time_in IS NOT NULL AND d.time_out IS NOT NULL THEN
    v_prescribed := public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift);
    v_duty_end   := public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source,
       time_from_schedule)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date, d.time_in, d.time_out,
       'present', d.shift, v_hours, v_hours,
       public.dtr_is_extension(v_hours, v_prescribed, d.time_in, d.time_out, v_duty_end),
       (v_prescribed IS NOT NULL AND v_hours < v_prescribed),
       'dar', d.time_from_schedule)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in            = EXCLUDED.time_in,
      time_out           = EXCLUDED.time_out,
      status             = 'present',
      detachment_id      = EXCLUDED.detachment_id,
      shift              = EXCLUDED.shift,
      hours_worked       = EXCLUDED.hours_worked,
      hours_rendered     = EXCLUDED.hours_rendered,
      is_extension       = EXCLUDED.is_extension,
      is_undertime       = EXCLUDED.is_undertime,
      source             = 'dar',
      time_from_schedule = EXCLUDED.time_from_schedule,
      confirmed_by       = NULL,
      confirmed_at       = NULL,
      updated_at         = now();
    RETURN;
  END IF;

  -- time_in only (a DAR filed mid-shift).
  INSERT INTO public.dtr_entries
    (guard_id, detachment_id, work_date, time_in, status, shift, source,
     time_from_schedule)
  VALUES
    (d.guard_id, d.detachment_id, d.work_date, d.time_in,
     'present', d.shift, 'dar', d.time_from_schedule)
  ON CONFLICT (guard_id, work_date) DO UPDATE SET
    time_in            = EXCLUDED.time_in,
    detachment_id      = EXCLUDED.detachment_id,
    shift              = EXCLUDED.shift,
    source             = 'dar',
    time_from_schedule = EXCLUDED.time_from_schedule,
    confirmed_by       = NULL,
    confirmed_at       = NULL,
    updated_at         = now();
END;
$function$;

-- ── sound-off -> DTR ────────────────────────────────────────────────────────
-- Body unchanged except for one dtr_note_incoming_source call per branch, ahead
-- of each upsert. Every existing SET is restated (search_path would otherwise
-- be dropped by CREATE OR REPLACE).
CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(
  p_guard_id uuid, p_store_id uuid, p_detachment_id uuid, p_shift text,
  p_type text, p_submitted_at timestamptz, p_hours_rendered numeric)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
  v_end_ts     timestamptz;
  v_prior      public.dtr_entries;
  v_resolution text;
BEGIN
  IF p_type = 'start' THEN
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;

    PERFORM public.dtr_note_incoming_source(
      p_guard_id, v_work_date, 'soundoff', 'overwritten',
      p_submitted_at, NULL, NULL, 'present');

    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      status        = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN 'present' ELSE public.dtr_entries.status END,
      hours_worked  = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN NULL ELSE public.dtr_entries.hours_worked END,
      hours_rendered = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN NULL ELSE public.dtr_entries.hours_rendered END,
      source        = 'soundoff',
      -- Device evidence is never a schedule.
      time_from_schedule = false,
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF p_type = 'end' THEN
    v_work_date  := public.soundoff_work_date(p_guard_id, 'end', p_submitted_at);
    v_prescribed := public.prescribed_hours_for_shift(p_detachment_id, v_work_date, p_shift);
    v_end_ts     := public.duty_end_for_shift(p_detachment_id, v_work_date, p_shift);

    PERFORM public.dtr_note_incoming_source(
      p_guard_id, v_work_date, 'soundoff', 'overwritten',
      NULL, p_submitted_at, p_hours_rendered, 'present');

    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift,
       NULL, p_hours_rendered,
       -- New cell: no existing time_in to measure a span against.
       public.dtr_is_extension(p_hours_rendered, v_prescribed, NULL, p_submitted_at, v_end_ts),
       CASE
         WHEN p_hours_rendered IS NOT NULL AND v_prescribed IS NOT NULL AND p_hours_rendered < v_prescribed THEN true
         ELSE false
       END,
       'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = EXCLUDED.time_out,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      status        = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN 'present' ELSE public.dtr_entries.status END,
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(EXTRACT(EPOCH FROM (EXCLUDED.time_out - public.dtr_entries.time_in)) / 3600.0, 2)
        ELSE NULL END,
      hours_rendered = EXCLUDED.hours_rendered,
      -- Existing cell: measure the span against the Start we already have.
      is_extension   = public.dtr_is_extension(
                         EXCLUDED.hours_rendered, v_prescribed,
                         public.dtr_entries.time_in, EXCLUDED.time_out, v_end_ts),
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'soundoff',
      time_from_schedule = false,
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();

  ELSIF p_type = 'day_off' THEN
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;

    IF NOT EXISTS (
      SELECT 1 FROM public.guard_soundoffs g
       WHERE g.guard_id = p_guard_id
         AND g.type IN ('start', 'end')
         AND g.deleted_at IS NULL
         AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = v_work_date
    ) THEN
      -- This branch's upsert carries its own WHERE, so the write does not
      -- always happen. Say which it was rather than claiming an overwrite that
      -- the WHERE is about to refuse.
      SELECT * INTO v_prior
      FROM public.dtr_entries
      WHERE guard_id = p_guard_id AND work_date = v_work_date;

      IF FOUND AND v_prior.source IS DISTINCT FROM 'soundoff' THEN
        v_resolution := CASE
          WHEN v_prior.status IN ('leave', 'absent') OR v_prior.manually_edited_at IS NOT NULL
          THEN 'kept_prior' ELSE 'overwritten' END;
        PERFORM public.dtr_record_source_conflict(
          v_prior, 'soundoff', v_resolution, NULL, NULL, 0, 'day_off');
      END IF;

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
        time_from_schedule = false,
        confirmed_by   = NULL,
        confirmed_at   = NULL,
        updated_at     = now()
      WHERE public.dtr_entries.status NOT IN ('leave', 'absent')
        AND public.dtr_entries.manually_edited_at IS NULL;
    END IF;
  END IF;
END;
$function$;

-- Both propagation functions are SECURITY DEFINER and are only ever reached
-- through their AFTER triggers (upsert_dtr_from_dar / upsert_dtr_from_soundoff),
-- which are themselves DEFINER-owned by postgres — so the inner call runs as the
-- owner and needs no session-role grant. These REVOKEs restate the ACL the live
-- functions already carry (postgres + service_role, no anon, no authenticated);
-- they matter on a replay from zero, where CREATE OR REPLACE is a plain CREATE
-- and this database hands every new function EXECUTE to anon and authenticated.
REVOKE EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(public.dar_entries)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(public.dar_entries)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(
  uuid, uuid, uuid, text, text, timestamptz, numeric) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(
  uuid, uuid, uuid, text, text, timestamptz, numeric) TO service_role;

REVOKE EXECUTE ON FUNCTION public.dtr_note_incoming_source(
  uuid, date, text, text, timestamptz, timestamptz, numeric, text)
  FROM PUBLIC, anon, authenticated;
