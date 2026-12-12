-- replay-ok: disposable sql-arms fixture — function bodies dumped (pg_get_functiondef) from the private stack of PR D (every migration through 20270115100000 applied, 2026-12-02), not a migration.
-- Used by scripts/sql-arms/20270116210000-dar-payroll-claims.mjs: the REAL DAR -> DTR write path, so the race arms exercise the true lock graph.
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

CREATE OR REPLACE FUNCTION public.dar_owns_hours(p_detachment_id uuid, p_work_date date)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT p_detachment_id IS NOT NULL AND p_work_date IS NOT NULL AND (
    EXISTS (SELECT 1 FROM public.detachments d
             WHERE d.id = p_detachment_id
               AND d.is_dar_enabled IS TRUE
               AND d.dar_owns_hours_from IS NOT NULL
               AND p_work_date >= d.dar_owns_hours_from)
    OR EXISTS (SELECT 1 FROM public.detachment_dar_hours_history h
                WHERE h.detachment_id = p_detachment_id
                  AND p_work_date BETWEEN h.owned_from AND h.owned_until))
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

CREATE OR REPLACE FUNCTION public.doc201_admin_can_view_section(p_user_id uuid, p_section_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = p_user_id AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = p_section_key AND r.restricted_action IN ('all', 'read'))
         )
       )
  )
$function$
;

CREATE OR REPLACE FUNCTION public.dtr_entries_move_lock()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform 1 from public.detachments d
   where d.id in (old.detachment_id, new.detachment_id)
   order by d.id
   for key share;
  return new;
end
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

CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[])
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO ''
AS $function$
  SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false)
$function$
;

CREATE OR REPLACE FUNCTION public.is_admin_tier()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT coalesce(
    (SELECT public.has_admin_tier_role(p.roles)
       FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.status = 'active'),
    false)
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
     AND source = 'soundoff' AND manually_edited_at IS NULL
     AND NOT public.dar_owns_hours(detachment_id, work_date);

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

CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(p_guard_id uuid, p_work_date date, p_detachment_id uuid, p_dar_entry_id uuid, p_choice text, p_actor uuid, p_expected jsonb, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_n       integer;
  v_dar     public.dar_entries%ROWTYPE;
  v_cell    public.dtr_entries%ROWTYPE;
  v_s       record;
  v_present boolean;
  v_id      uuid;
BEGIN
  IF p_choice IS NULL OR p_choice NOT IN ('keep_dar', 'use_soundoff') THEN
    RAISE EXCEPTION 'Unknown choice: %', p_choice USING ERRCODE = '22023';
  END IF;
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'An actor is required.' USING ERRCODE = '22023';
  END IF;
  IF p_guard_id IS NULL OR p_work_date IS NULL OR p_detachment_id IS NULL THEN
    RAISE EXCEPTION 'A guard, a date and a site are required.' USING ERRCODE = '22023';
  END IF;

  -- Serialise every resolve at this (site, date) BEFORE taking any row lock.
  -- trg_dtr_recompute_flags re-flags EVERY cell at (site, date), so two resolves
  -- for different guards would otherwise lock-cycle (Decision 16). A forged site
  -- only takes a lock it then fails on (42501 below).
  PERFORM pg_advisory_xact_lock(
    hashtextextended('dtr_resolve:' || p_detachment_id::text || ':' || p_work_date::text, 0));

  PERFORM 1 FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code)
   FOR UPDATE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'There is no submitted DAR entry for this guard on this date.' USING ERRCODE = 'P0001';
  ELSIF v_n > 1 THEN
    RAISE EXCEPTION 'This guard is on % DAR entries for this date. Fix it in the DAR first.', v_n USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_dar FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code);

  IF v_dar.detachment_id IS DISTINCT FROM p_detachment_id THEN
    RAISE EXCEPTION 'This DAR entry belongs to another site.' USING ERRCODE = '42501';
  END IF;
  IF v_dar.id IS DISTINCT FROM p_dar_entry_id THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;
  IF NOT public.dar_owns_hours(v_dar.detachment_id, p_work_date) THEN
    RAISE EXCEPTION 'This site does not take hours from the DAR on this date.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_cell FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
   FOR UPDATE;
  -- A DAR claim at an owned date always has a cell; none means it moved under us.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  SELECT * INTO v_s
    FROM public.soundoff_sessions_for(ARRAY[v_dar.detachment_id], p_work_date, p_work_date) x
   WHERE x.guard_id = p_guard_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'There is no sound-off for this guard on this date.' USING ERRCODE = 'P0001';
  END IF;

  IF (p_expected->>'cell_updated_at')::timestamptz IS DISTINCT FROM v_cell.updated_at
     OR (p_expected->>'start_at')::timestamptz IS DISTINCT FROM v_s.start_at
     OR (p_expected->>'end_at')::timestamptz   IS DISTINCT FROM v_s.end_at
     OR COALESCE((p_expected->>'is_day_off')::boolean, false) IS DISTINCT FROM v_s.is_day_off
     OR (p_expected->>'hours')::numeric IS DISTINCT FROM v_s.hours_rendered THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  IF p_choice = 'use_soundoff' THEN
    IF NOT v_s.is_day_off AND (v_s.start_at IS NULL OR v_s.end_at IS NULL) THEN
      RAISE EXCEPTION 'The sound-off is incomplete (it needs both a start and an end).' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_s.is_day_off AND v_s.end_at <= v_s.start_at THEN
      RAISE EXCEPTION 'These sound-offs don''t make a valid shift (the end is not after the start). Keep the DAR or edit it in the DAR.' USING ERRCODE = 'P0001';
    END IF;
    -- Hand-corrected cells keep their hours (owner decision 2026-10-07); the DMC
    -- never offers a conflict on them, this is the backstop (Decision 23).
    IF v_cell.manually_edited_at IS NOT NULL THEN
      RAISE EXCEPTION 'This cell was corrected by hand and keeps its hours.' USING ERRCODE = 'P0001';
    END IF;
    SELECT c.counts_as_present INTO v_present FROM public.dar_status_codes c WHERE c.code = v_dar.status_code;
    UPDATE public.dar_entries SET
      status_code = CASE WHEN v_s.is_day_off THEN 'day_off'
                         WHEN v_present IS TRUE THEN dar_entries.status_code
                         ELSE 'present' END,
      time_in            = CASE WHEN v_s.is_day_off THEN NULL ELSE v_s.start_at END,
      time_out           = CASE WHEN v_s.is_day_off THEN NULL ELSE v_s.end_at END,
      time_from_schedule = false,
      updated_by_user_id = p_actor,
      draft_or_submitted = CASE WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended')
                                THEN 'amended' ELSE dar_entries.draft_or_submitted END
    WHERE dar_entries.id = v_dar.id;
  END IF;

  -- Detector, not a lock: a second claim that COMMITTED before this statement
  -- (the duplicate-guard rule is app-side, not a DB constraint) is refused
  -- here rather than resolving half a picture. A claim that commits after
  -- this recount is not prevented; the next page load shows the cell as the
  -- blocked "on 2 DAR entries" view, and resolve refuses it from then on.
  SELECT count(*) INTO v_n FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code);
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'This guard is now on % DAR entries for this date. Fix it in the DAR first.', v_n USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.dtr_conflict_resolutions
    (guard_id, work_date, detachment_id, dar_entry_id, choice, note,
     dar_snapshot, soundoff_snapshot, resolved_by)
  VALUES
    (p_guard_id, p_work_date, v_dar.detachment_id, v_dar.id, p_choice, NULLIF(btrim(p_note), ''),
     jsonb_build_object('status', v_cell.status, 'time_in', v_cell.time_in, 'time_out', v_cell.time_out,
                        'hours', COALESCE(v_cell.hours_rendered, v_cell.hours_worked)),
     jsonb_build_object('kind', CASE WHEN v_s.is_day_off THEN 'day_off' ELSE 'session' END,
                        'start_at', v_s.start_at, 'end_at', v_s.end_at, 'hours', v_s.hours_rendered),
     p_actor)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('resolution_id', v_id, 'dar_entry_id', v_dar.id);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.soundoff_sessions_for(p_detachment_ids uuid[], p_from date, p_to date)
 RETURNS TABLE(guard_id uuid, guard_name text, work_date date, detachment_id uuid, start_at timestamp with time zone, end_at timestamp with time zone, hours_rendered numeric, is_day_off boolean, dar_claims integer, dar_entry_id uuid, dar_detachment_id uuid, dar_drafts integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- MATERIALIZED: soundoff_work_date() pairs against the guard's other sound-offs, so it
  -- must run once per row, not once per reference (filter, group key, sort key).
  WITH s AS MATERIALIZED (
    SELECT g.id, g.guard_id, g.detachment_id, g.type, g.submitted_at, g.hours_rendered,
           public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) AS wd
      FROM public.guard_soundoffs g
     WHERE g.detachment_id = ANY (p_detachment_ids)
       AND g.deleted_at IS NULL
       AND g.submitted_at >= (p_from::timestamp AT TIME ZONE 'Asia/Manila')
       AND g.submitted_at <  ((p_to + 2)::timestamp AT TIME ZONE 'Asia/Manila')
  ), b AS (
    SELECT s.guard_id, s.detachment_id, s.wd,
           max(s.submitted_at) FILTER (WHERE s.type = 'start') AS start_at,
           max(s.submitted_at) FILTER (WHERE s.type = 'end')   AS end_at,
           -- declared hours of the LATEST end, in the same single pass (id breaks a
           -- submitted_at tie so the pick is deterministic)
           (array_agg(s.hours_rendered ORDER BY s.submitted_at DESC, s.id DESC)
              FILTER (WHERE s.type = 'end'))[1]                AS hours,
           bool_or(s.type = 'day_off')                         AS any_day_off
      FROM s
     WHERE s.wd BETWEEN p_from AND p_to
     GROUP BY s.guard_id, s.detachment_id, s.wd
  )
  SELECT b.guard_id, e.full_name, b.wd, b.detachment_id, b.start_at, b.end_at,
         b.hours,
         (b.any_day_off AND b.start_at IS NULL AND b.end_at IS NULL),
         c.claims,
         CASE WHEN c.claims = 1 THEN c.claim_ids[1] END,
         CASE WHEN c.claims = 1 THEN c.claim_dets[1] END,
         c.drafts
    FROM b
    LEFT JOIN public.employees e ON e.id = b.guard_id
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE x.draft_or_submitted <> 'draft'
                                AND public.dar_code_propagates_to_dtr(x.status_code))::int AS claims,
             array_agg(x.id) FILTER (WHERE x.draft_or_submitted <> 'draft'
                                       AND public.dar_code_propagates_to_dtr(x.status_code)) AS claim_ids,
             array_agg(x.detachment_id) FILTER (WHERE x.draft_or_submitted <> 'draft'
                                                  AND public.dar_code_propagates_to_dtr(x.status_code)) AS claim_dets,
             count(*) FILTER (WHERE x.draft_or_submitted = 'draft')::int AS drafts
        FROM public.dar_entries x
       WHERE x.guard_id = b.guard_id AND x.work_date = b.wd) c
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
