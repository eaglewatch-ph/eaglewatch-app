-- 20270101140000_dtr_hours_overflow_clamp.sql
--
-- #2450: a Start-to-End gap of ~41.7 days or more overflowed numeric(5,2) (dtr_entries.hours_worked / hours_rendered) inside
-- two DTR derive functions, so the sound-off / DAR write failed with "numeric field overflow". Live dtr_entries.hours_worked already
-- reaches 935.88, so this is reachable. A derived span above the column limit (999.99) is now stored as NULL hours (uncredited), never as
-- the column maximum, so a mistyped date cannot bill 999.99 h; the End / DAR row itself still files. Nothing changes below the limit.
--
-- Restated verbatim from their latest definitions (20261008190000_dar_source_of_truth.sql: apply_soundoff_to_dtr and
-- dar_apply_entry_to_dtr; rederive_dtr_cell only calls apply_soundoff_to_dtr and has no hours expression, so it is untouched).
-- Only the two EXTRACT(EPOCH ...) expressions change (plus COALESCE on the DAR is_undertime, which a NULL v_hours would otherwise null). SECURITY DEFINER, search_path and the service_role-only EXECUTE grants are
-- re-asserted below, not assumed (CLAUDE.md RLS migration guards).

CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(
  p_guard_id uuid, p_store_id uuid, p_detachment_id uuid, p_shift text,
  p_type text, p_submitted_at timestamp with time zone, p_hours_rendered numeric)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $function$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
  v_end_ts     timestamptz;
  v_prior      public.dtr_entries;
  v_had_prior  boolean;
  v_rows       integer;
BEGIN
  IF p_type = 'end' THEN
    v_work_date := public.soundoff_work_date(p_guard_id, 'end', p_submitted_at);
  ELSE
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;
  END IF;

  -- (a) The incoming site owns this date: the sound-off is evidence only.
  IF public.dar_owns_hours(p_detachment_id, v_work_date) THEN
    SELECT * INTO v_prior FROM public.dtr_entries
     WHERE guard_id = p_guard_id AND work_date = v_work_date;
    IF FOUND AND public.dar_owns_hours(v_prior.detachment_id, v_prior.work_date) THEN
      PERFORM public.dtr_log_soundoff_refusal(
        p_guard_id, v_work_date,
        CASE WHEN p_type = 'start' THEN p_submitted_at END,
        CASE WHEN p_type = 'end'   THEN p_submitted_at END,
        CASE WHEN p_type = 'end' THEN p_hours_rendered WHEN p_type = 'day_off' THEN 0 END,
        CASE WHEN p_type = 'day_off' THEN 'day_off' ELSE 'present' END);
    END IF;
    RETURN;
  END IF;

  IF p_type = 'start' THEN
    SELECT * INTO v_prior FROM public.dtr_entries
     WHERE guard_id = p_guard_id AND work_date = v_work_date;
    v_had_prior := FOUND;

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
      updated_at    = now()
    WHERE NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date);
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    IF v_rows = 0 THEN
      PERFORM public.dtr_log_soundoff_refusal(p_guard_id, v_work_date, p_submitted_at, NULL, NULL, 'present');
    ELSIF v_had_prior AND v_prior.source IS DISTINCT FROM 'soundoff' THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'soundoff', 'overwritten', p_submitted_at, NULL, NULL, 'present');
    END IF;

  ELSIF p_type = 'end' THEN
    v_prescribed := public.prescribed_hours_for_shift(p_detachment_id, v_work_date, p_shift);
    v_end_ts     := public.duty_end_for_shift(p_detachment_id, v_work_date, p_shift);

    SELECT * INTO v_prior FROM public.dtr_entries
     WHERE guard_id = p_guard_id AND work_date = v_work_date;
    v_had_prior := FOUND;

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
        AND ROUND(EXTRACT(EPOCH FROM (EXCLUDED.time_out - public.dtr_entries.time_in)) / 3600.0, 2) <= 999.99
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
      updated_at     = now()
    WHERE NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date);
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    IF v_rows = 0 THEN
      PERFORM public.dtr_log_soundoff_refusal(p_guard_id, v_work_date, NULL, p_submitted_at, p_hours_rendered, 'present');
    ELSIF v_had_prior AND v_prior.source IS DISTINCT FROM 'soundoff' THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'soundoff', 'overwritten', NULL, p_submitted_at, p_hours_rendered, 'present');
    END IF;

  ELSIF p_type = 'day_off' THEN
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;

    IF NOT EXISTS (
      SELECT 1 FROM public.guard_soundoffs g
       WHERE g.guard_id = p_guard_id
         AND g.type IN ('start', 'end')
         AND g.deleted_at IS NULL
         AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = v_work_date
    ) THEN
      SELECT * INTO v_prior FROM public.dtr_entries
       WHERE guard_id = p_guard_id AND work_date = v_work_date;
      v_had_prior := FOUND;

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
        AND public.dtr_entries.manually_edited_at IS NULL
        AND NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date);
      GET DIAGNOSTICS v_rows = ROW_COUNT;

      IF v_rows = 0 THEN
        SELECT * INTO v_prior FROM public.dtr_entries
         WHERE guard_id = p_guard_id AND work_date = v_work_date;
        -- Same reporting as before for refused non-sound-off cells (leave,
        -- absent, hand-edited), plus any DAR-owned cell.
        IF v_prior.source IS DISTINCT FROM 'soundoff'
           OR public.dar_owns_hours(v_prior.detachment_id, v_prior.work_date) THEN
          PERFORM public.dtr_log_soundoff_refusal(p_guard_id, v_work_date, NULL, NULL, 0, 'day_off');
        END IF;
      ELSIF v_had_prior AND v_prior.source IS DISTINCT FROM 'soundoff' THEN
        PERFORM public.dtr_record_source_conflict(
          v_prior, 'soundoff', 'overwritten', NULL, NULL, 0, 'day_off');
      END IF;
    END IF;
  END IF;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid, uuid, uuid, text, text, timestamptz, numeric) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid, uuid, uuid, text, text, timestamptz, numeric) TO service_role;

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
      -- Past numeric(5,2) the span is unstorable: leave it uncredited (NULL), never the column maximum.
      IF v_hours > 999.99 THEN v_hours := NULL; END IF;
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
      confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status IS NOT DISTINCT FROM EXCLUDED.status
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.time_in IS NULL
                                 AND public.dtr_entries.time_out IS NULL
                                 AND public.dtr_entries.hours_worked IS NOT DISTINCT FROM 0
                                 AND public.dtr_entries.hours_rendered IS NULL
                            THEN public.dtr_entries.confirmed_by ELSE NULL END,
      confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status IS NOT DISTINCT FROM EXCLUDED.status
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.time_in IS NULL
                                 AND public.dtr_entries.time_out IS NULL
                                 AND public.dtr_entries.hours_worked IS NOT DISTINCT FROM 0
                                 AND public.dtr_entries.hours_rendered IS NULL
                            THEN public.dtr_entries.confirmed_at ELSE NULL END,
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
       COALESCE(v_prescribed IS NOT NULL AND v_hours < v_prescribed, false),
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
      confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status = 'present'
                                 AND public.dtr_entries.time_in  IS NOT DISTINCT FROM EXCLUDED.time_in
                                 AND public.dtr_entries.time_out IS NOT DISTINCT FROM EXCLUDED.time_out
                                 AND public.dtr_entries.shift    IS NOT DISTINCT FROM EXCLUDED.shift
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.hours_worked  IS NOT DISTINCT FROM EXCLUDED.hours_worked
                                 AND public.dtr_entries.hours_rendered IS NOT DISTINCT FROM EXCLUDED.hours_rendered
                            THEN public.dtr_entries.confirmed_by ELSE NULL END,
      confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status = 'present'
                                 AND public.dtr_entries.time_in  IS NOT DISTINCT FROM EXCLUDED.time_in
                                 AND public.dtr_entries.time_out IS NOT DISTINCT FROM EXCLUDED.time_out
                                 AND public.dtr_entries.shift    IS NOT DISTINCT FROM EXCLUDED.shift
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.hours_worked  IS NOT DISTINCT FROM EXCLUDED.hours_worked
                                 AND public.dtr_entries.hours_rendered IS NOT DISTINCT FROM EXCLUDED.hours_rendered
                            THEN public.dtr_entries.confirmed_at ELSE NULL END,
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
    -- At a DAR-owned date the DAR asserts the guard is present. At a non-owned
    -- date keep the live behaviour: this branch never touched status (a leave or
    -- day_off cell stays so — Decision 20).
    status             = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN 'present' ELSE public.dtr_entries.status END,
    -- At a DAR-owned date the DAR is the whole truth for the cell: a start-only
    -- DAR clears the earlier out/hours. At a non-owned date the old merge stays
    -- on every submission (a mid-shift DAR keeps a sound-off out-time). Not keyed
    -- on source: after the first merge the cell is source='dar' too.
    time_out           = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.time_out END,
    hours_worked       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.hours_worked END,
    hours_rendered     = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.hours_rendered END,
    is_extension       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN false ELSE public.dtr_entries.is_extension END,
    is_undertime       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN false ELSE public.dtr_entries.is_undertime END,
    source             = 'dar',
    time_from_schedule = EXCLUDED.time_from_schedule,
    -- Unchanged = same start/shift/site AND nothing this write clears: at an
    -- owned date the out-time is cleared, so the old one must already be NULL;
    -- at a non-owned date the merged out/hours are kept, so they cannot change.
    confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                               AND public.dtr_entries.status = 'present'
                               AND public.dtr_entries.time_in IS NOT DISTINCT FROM EXCLUDED.time_in
                               AND (public.dtr_entries.time_out IS NULL
                                    OR NOT public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date))
                               AND public.dtr_entries.shift IS NOT DISTINCT FROM EXCLUDED.shift
                               AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                          THEN public.dtr_entries.confirmed_by ELSE NULL END,
    confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                               AND public.dtr_entries.status = 'present'
                               AND public.dtr_entries.time_in IS NOT DISTINCT FROM EXCLUDED.time_in
                               AND (public.dtr_entries.time_out IS NULL
                                    OR NOT public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date))
                               AND public.dtr_entries.shift IS NOT DISTINCT FROM EXCLUDED.shift
                               AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                          THEN public.dtr_entries.confirmed_at ELSE NULL END,
    updated_at         = now();
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) TO service_role;
