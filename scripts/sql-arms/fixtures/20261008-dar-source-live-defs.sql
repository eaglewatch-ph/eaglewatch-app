-- replay-ok: disposable sql-arms fixture — live prod function bodies dumped from the e2e-ci stack (md5-identical to prod 2026-10-08), not a migration.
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
$function$
;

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
$function$
;

CREATE OR REPLACE FUNCTION public.dar_code_propagates_to_dtr(p_code text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT coalesce(
    (SELECT c.propagates_to_dtr FROM public.dar_status_codes c WHERE c.code = p_code),
    false)
$function$
;

CREATE OR REPLACE FUNCTION public.dar_reconcile_orphan_dtr(p_guard_id uuid, p_work_date date, p_exclude_entry_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_other public.dar_entries%ROWTYPE;
BEGIN
  IF p_guard_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  -- 1. Another signed DAR row still names this guard on this date AND claims a
  --    payroll row for them. The cell is still DAR-owned — re-derive it from
  --    that row rather than removing it. (Two posts / two shifts for one guard
  --    is the §5.3 collapse the application refuses; this branch is what keeps
  --    legacy rows honest.)
  SELECT * INTO v_other
    FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id
     AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code)
     AND (p_exclude_entry_id IS NULL OR e.id <> p_exclude_entry_id)
   ORDER BY e.updated_at DESC
   LIMIT 1;

  IF FOUND THEN
    PERFORM public.dar_apply_entry_to_dtr(v_other);
    RETURN;
  END IF;

  -- 2. Nothing in the DAR claims this guard on this date any more. Remove the
  --    row the DAR wrote — but never one a human has hand-edited — and let the
  --    canonical re-derive rebuild it from sound-off evidence if any exists.
  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id
     AND work_date = p_work_date
     AND source = 'dar'
     AND manually_edited_at IS NULL;

  PERFORM public.rederive_dtr_cell(p_guard_id, p_work_date);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.dtr_note_incoming_source(p_guard_id uuid, p_work_date date, p_to_source text, p_resolution text, p_new_time_in timestamp with time zone, p_new_time_out timestamp with time zone, p_new_hours numeric, p_new_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.dtr_record_source_conflict(p_prior dtr_entries, p_to_source text, p_resolution text, p_new_time_in timestamp with time zone, p_new_time_out timestamp with time zone, p_new_hours numeric, p_new_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  INSERT INTO public.dtr_source_conflicts (
    guard_id, work_date, detachment_id,
    from_source, to_source, resolution, was_manually_edited,
    prior_time_in, prior_time_out, prior_hours_worked, prior_status, prior_updated_at,
    new_time_in, new_time_out, new_hours_worked, new_status
  ) VALUES (
    p_prior.guard_id, p_prior.work_date, p_prior.detachment_id,
    p_prior.source, p_to_source, p_resolution, p_prior.manually_edited_at IS NOT NULL,
    p_prior.time_in, p_prior.time_out, p_prior.hours_worked, p_prior.status, p_prior.updated_at,
    p_new_time_in, p_new_time_out, p_new_hours, p_new_status
  );

  -- Mark the cell. Only source_conflict_at is touched, which is deliberately
  -- NOT in trg_dtr_recompute_flags' UPDATE OF column list, so this cannot
  -- re-enter the flag recomputation.
  UPDATE public.dtr_entries
     SET source_conflict_at = now()
   WHERE guard_id = p_prior.guard_id
     AND work_date = p_prior.work_date;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_authorized int;
  v_present_count int;
  v_is_duplicate boolean;
BEGIN
  IF p_detachment_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  -- NULL = nothing authorized that day (don't judge); 0 = a real requirement of
  -- zero (a temporary reduction took it there) — see 20260924150000.
  v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);

  SELECT COUNT(*) INTO v_present_count
  FROM public.dtr_entries
  WHERE detachment_id = p_detachment_id
    AND work_date = p_work_date
    AND status = 'present';

  v_is_duplicate := v_authorized IS NOT NULL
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
$function$
;

CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_manual timestamptz;
  v_status text;
  r RECORD;
BEGIN
  IF p_work_date IS NULL THEN RETURN; END IF;

  SELECT manually_edited_at, status INTO v_manual, v_status
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL OR v_status IN ('leave', 'absent') THEN RETURN; END IF;

  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
     AND source = 'soundoff' AND manually_edited_at IS NULL;

  FOR r IN
    SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type,
           g.submitted_at, g.hours_rendered
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND g.deleted_at IS NULL
       AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
     ORDER BY g.submitted_at ASC
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type,
      r.submitted_at, r.hours_rendered);
  END LOOP;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.soundoff_work_date(p_guard_id uuid, p_type text, p_submitted_at timestamp with time zone)
 RETURNS date
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_type = 'end' THEN COALESCE(
      -- PHT date of the most recent live Start before this End with no live End
      -- already closing it (the matching open Start).
      (SELECT (s.submitted_at AT TIME ZONE 'Asia/Manila')::date
         FROM public.guard_soundoffs s
        WHERE s.guard_id = p_guard_id
          AND s.type = 'start'
          AND s.deleted_at IS NULL
          AND s.submitted_at < p_submitted_at
          AND NOT EXISTS (
            SELECT 1 FROM public.guard_soundoffs e
             WHERE e.guard_id = p_guard_id AND e.type = 'end'
               AND e.deleted_at IS NULL
               AND e.submitted_at > s.submitted_at
               AND e.submitted_at < p_submitted_at)
        ORDER BY s.submitted_at DESC
        LIMIT 1),
      -- Orphan end: fall back to its own PHT date.
      (p_submitted_at AT TIME ZONE 'Asia/Manila')::date)
    ELSE (p_submitted_at AT TIME ZONE 'Asia/Manila')::date
  END
$function$
;

CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
  RETURN NEW;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.upsert_dtr_from_dar()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_old_guard uuid;
  v_new_guard uuid;
BEGIN
  -- The guard this row ASSERTS to payroll, before and after the write. A draft
  -- asserts nothing (the propagation has always early-returned on one); neither
  -- does an unmanned row, nor one whose status writes no dtr row at all
  -- (BORROWED). All three collapse to NULL here.
  --
  -- Written as explicit branches rather than one `TG_OP <> 'INSERT' AND OLD…`
  -- expression on purpose: Postgres does not promise to short-circuit AND, and
  -- touching OLD on an INSERT (or NEW on a DELETE) is "record is not assigned
  -- yet" at runtime — a failure no test outside a real INSERT would show.
  IF TG_OP = 'INSERT' THEN
    v_old_guard := NULL;
  ELSIF OLD.draft_or_submitted <> 'draft'
        AND public.dar_code_propagates_to_dtr(OLD.status_code) THEN
    v_old_guard := OLD.guard_id;
  ELSE
    v_old_guard := NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_new_guard := NULL;
  ELSIF NEW.draft_or_submitted <> 'draft'
        AND public.dar_code_propagates_to_dtr(NEW.status_code) THEN
    v_new_guard := NEW.guard_id;
  ELSE
    v_new_guard := NULL;
  END IF;

  -- A guard this row used to assert and no longer does. One condition, five
  -- shapes: swapped to another guard, set to NULL, demoted to draft, deleted,
  -- or re-statused to one that claims no payroll.
  IF v_old_guard IS NOT NULL AND v_old_guard IS DISTINCT FROM v_new_guard THEN
    PERFORM public.dar_reconcile_orphan_dtr(v_old_guard, OLD.work_date, OLD.id);
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  PERFORM public.dar_apply_entry_to_dtr(NEW);
  RETURN NEW;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  PERFORM public.apply_soundoff_to_dtr(
    NEW.guard_id, NEW.store_id, NEW.detachment_id, NEW.shift, NEW.type,
    NEW.submitted_at, NEW.hours_rendered);
  RETURN NEW;
END;
$function$
;

-- ACLs as printed on the stack: postgres + service_role only (PUBLIC/anon/authenticated revoked).
REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(p_guard_id uuid, p_store_id uuid, p_detachment_id uuid, p_shift text, p_type text, p_submitted_at timestamp with time zone, p_hours_rendered numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(p_guard_id uuid, p_store_id uuid, p_detachment_id uuid, p_shift text, p_type text, p_submitted_at timestamp with time zone, p_hours_rendered numeric) TO service_role;
REVOKE EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) TO service_role;
REVOKE EXECUTE ON FUNCTION public.dar_code_propagates_to_dtr(p_code text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_code_propagates_to_dtr(p_code text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.dar_reconcile_orphan_dtr(p_guard_id uuid, p_work_date date, p_exclude_entry_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_reconcile_orphan_dtr(p_guard_id uuid, p_work_date date, p_exclude_entry_id uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.dtr_note_incoming_source(p_guard_id uuid, p_work_date date, p_to_source text, p_resolution text, p_new_time_in timestamp with time zone, p_new_time_out timestamp with time zone, p_new_hours numeric, p_new_status text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dtr_note_incoming_source(p_guard_id uuid, p_work_date date, p_to_source text, p_resolution text, p_new_time_in timestamp with time zone, p_new_time_out timestamp with time zone, p_new_hours numeric, p_new_status text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.dtr_record_source_conflict(p_prior dtr_entries, p_to_source text, p_resolution text, p_new_time_in timestamp with time zone, p_new_time_out timestamp with time zone, p_new_hours numeric, p_new_status text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dtr_record_source_conflict(p_prior dtr_entries, p_to_source text, p_resolution text, p_new_time_in timestamp with time zone, p_new_time_out timestamp with time zone, p_new_hours numeric, p_new_status text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.soundoff_work_date(p_guard_id uuid, p_type text, p_submitted_at timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.soundoff_work_date(p_guard_id uuid, p_type text, p_submitted_at timestamp with time zone) TO service_role;
REVOKE EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() TO service_role;
REVOKE EXECUTE ON FUNCTION public.upsert_dtr_from_dar() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_dtr_from_dar() TO service_role;
REVOKE EXECUTE ON FUNCTION public.upsert_dtr_from_soundoff() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_dtr_from_soundoff() TO service_role;
