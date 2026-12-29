-- A DAR shift counts its scheduled hours; extra time counts only when it is approved (owner decision 2026-12-29).
--
-- BEFORE: dar_apply_entry_to_dtr wrote the clock hours (time_out - time_in) to BOTH hours_worked and hours_rendered, and every payroll / DMC / deviation reader counts hours_rendered.
-- NOW: hours_worked keeps the clock hours. Where the DAR owns the hours (dar_owns_hours), hours_rendered = least(clock, scheduled + approved extra); elsewhere nothing is capped or re-counted:
--   * scheduled = prescribed_hours_for_shift (the IDOF). None on file = the clock hours, as before.
--   * approved extra = a supervisor's FINAL Beyond 12 report for that guard, site, date and shift, acknowledged by both departments (review_status 'acknowledged'): time_out_at - regular_end_at.
--   * a short shift keeps its clock hours (undertime unchanged); is_extension is still judged from the clock hours, so a capped cell is an extension, not a mismatch.
-- WHEN IT IS RE-COUNTED: a DAR save (an unchanged line of a closed pay period keeps its hours); an acknowledgement or a reopen of the report for the cell's own site and shift (never in a closed pay period, never a
--   hand-edited cell); the admin "Recalculate" after an IDOF fix (same limits).
-- ALSO: the closed-pay hold's confirmation token holds the previewed hours, a Count that would write other hours is refused, and a DMC conflict resolution snapshots a DAR cell's time on duty.
-- The past cells are re-counted by 20270315110100.
SET LOCAL lock_timeout = '5s';

-- 1. The counted hours of a DAR shift.
CREATE OR REPLACE FUNCTION public.dar__credited_hours(p_guard uuid, p_detachment uuid, p_date date, p_shift text, p_clock numeric) RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_prescribed numeric;
  v_extra      numeric;
BEGIN
  IF p_clock IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT public.dar_owns_hours(p_detachment, p_date) THEN
    RETURN p_clock;
  END IF;
  v_prescribed := public.prescribed_hours_for_shift(p_detachment, p_date, p_shift);
  IF v_prescribed IS NULL THEN
    RETURN p_clock;
  END IF;
  SELECT greatest(0, coalesce(max(extract(epoch FROM (b.time_out_at - b.regular_end_at)) / 3600.0), 0))
    INTO v_extra
    FROM public.beyond_12_hours b
   WHERE b.report_type = 'beyond_12_hours' AND b.filed_via = 'supervisor' AND b.stage = 'final' AND b.review_status = 'acknowledged'
     AND b.guard_id = p_guard AND b.detachment_id = p_detachment AND b.incident_date = p_date
     AND (b.shift IS NULL OR p_shift IS NULL OR b.shift = CASE p_shift WHEN 'DS' THEN 'day' WHEN 'NS' THEN 'night' END)
     AND b.time_out_at IS NOT NULL AND b.regular_end_at IS NOT NULL;
  RETURN round(least(p_clock, v_prescribed + v_extra), 2);
END
$fn$;

-- 2. Re-count one DAR cell, only if it is still on the site and shift the caller means (p_shift as the cell writes it, DS / NS; a missing shift on either side matches).
-- Lock order of the apply: guard-day lock, then the cell, then the site's pay period.
CREATE OR REPLACE FUNCTION public.dar__recredit_cell(p_guard uuid, p_date date, p_site uuid, p_shift text, p_include_closed boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_cell     public.dtr_entries;
  v_closed   uuid[];
  v_credited numeric;
BEGIN
  PERFORM public.dar_claim_lock(p_guard, p_date);
  SELECT * INTO v_cell FROM public.dtr_entries c WHERE c.guard_id = p_guard AND c.work_date = p_date FOR UPDATE;
  IF NOT FOUND OR v_cell.source IS DISTINCT FROM 'dar' OR v_cell.status IS DISTINCT FROM 'present' OR v_cell.manually_edited_at IS NOT NULL
     OR v_cell.time_in IS NULL OR v_cell.time_out IS NULL OR v_cell.hours_worked IS NULL
     OR v_cell.detachment_id IS DISTINCT FROM p_site OR coalesce(v_cell.shift <> p_shift, false)
     OR NOT public.dar_owns_hours(v_cell.detachment_id, p_date) THEN
    RETURN 'skipped';
  END IF;
  v_closed := public.dar__closed_sites(ARRAY[v_cell.detachment_id], p_date, true);
  v_credited := public.dar__credited_hours(p_guard, v_cell.detachment_id, p_date, v_cell.shift, v_cell.hours_worked);
  IF v_credited IS NOT DISTINCT FROM v_cell.hours_rendered THEN
    RETURN 'same';
  END IF;
  IF cardinality(v_closed) > 0 AND NOT p_include_closed THEN
    RETURN 'closed';
  END IF;
  UPDATE public.dtr_entries c
     SET hours_rendered = v_credited,
         -- a cell saved under another (or no) schedule may not carry the flag: capped without it, it would read as a mismatch
         is_extension = c.is_extension
           OR coalesce(c.hours_worked > public.prescribed_hours_for_shift(c.detachment_id, c.work_date, c.shift), false),
         confirmed_by = NULL, confirmed_at = NULL, updated_at = now()
   WHERE c.id = v_cell.id;
  RETURN 'changed';
END
$fn$;

-- 3. The second acknowledgement adds the approved extra; a reopen takes it off.
CREATE OR REPLACE FUNCTION public.dar__beyond12_recredit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  PERFORM public.dar__recredit_cell(NEW.guard_id, NEW.incident_date, NEW.detachment_id, CASE NEW.shift WHEN 'day' THEN 'DS' WHEN 'night' THEN 'NS' END);
  RETURN NULL;
END
$fn$;

-- definer-grant-ok: the three functions above are internal (called only by definer code and the trigger below), so no role may execute them.
REVOKE ALL ON FUNCTION public.dar__credited_hours(uuid, uuid, date, text, numeric) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__recredit_cell(uuid, date, uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__beyond12_recredit() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER dar_beyond12_recredit_trg
  AFTER UPDATE OF review_status ON public.beyond_12_hours
  FOR EACH ROW
  WHEN (NEW.report_type = 'beyond_12_hours' AND NEW.filed_via = 'supervisor'
        AND (OLD.review_status = 'acknowledged') IS DISTINCT FROM (NEW.review_status = 'acknowledged'))
  EXECUTE FUNCTION public.dar__beyond12_recredit();

-- 4. The DAR apply, its preview, the closed-pay hold token and resolver, the admin recalculate and the DMC resolver: anchored edits of the installed bodies (pg_get_functiondef carries every SET and SECURITY mode; CREATE OR REPLACE keeps grants).
-- replay-ok: edits bodies this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $edit_bodies$
DECLARE
  f        record;
  v_oid    oid;
  v_def    text;
  v_before text;
  v_after  text;
  i        int;
BEGIN
  FOR f IN
    SELECT * FROM (VALUES
      -- the apply: counted hours go to hours_rendered only. hours_worked, is_extension, undertime, the conflict records and the closed-pay hold keep the clock hours.
      ('public.dar_apply_entry_to_dtr(public.dar_entries)', 'dar__credited_hours',
       ARRAY[
         $a$  v_hours             numeric;
$a$,
         $a$    v_duty_end   := public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift);
$a$,
         $a$      'present', d.shift, v_hours, v_hours,
$a$],
       ARRAY[
         $r$  v_hours             numeric;
  v_credited          numeric;
$r$,
         $r$    v_duty_end   := public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift);
    -- What pay counts: capped at the scheduled hours plus the approved extra. Read after the guard-day lock, so an acknowledgement committing alongside is not missed.
    v_credited   := public.dar__credited_hours(d.guard_id, d.detachment_id, d.work_date, d.shift, v_hours);
    -- An unchanged line of a closed pay period keeps the hours its cell already counts (v_prior is the locked cell).
    IF v_prior.source = 'dar' AND v_prior.status = 'present' AND v_prior.manually_edited_at IS NULL
       AND v_prior.detachment_id IS NOT DISTINCT FROM d.detachment_id AND v_prior.shift IS NOT DISTINCT FROM d.shift
       AND v_prior.time_in IS NOT DISTINCT FROM d.time_in AND v_prior.time_out IS NOT DISTINCT FROM d.time_out THEN
      IF cardinality(public.dar__closed_sites(ARRAY[d.detachment_id], d.work_date, true)) > 0 THEN
        v_credited := v_prior.hours_rendered;
      END IF;
    END IF;
$r$,
         $r$      'present', d.shift, v_hours, v_credited,
$r$]),
      -- the preview shows what pay would count
      ('public.dar__apply_preview(public.dar_entries)', 'dar__credited_hours',
       ARRAY[
         $a$    RETURN jsonb_build_object('status', 'present', 'hours', v_hours, 'time_in', d.time_in, 'time_out', d.time_out);
$a$],
       ARRAY[
         $r$    RETURN jsonb_build_object('status', 'present', 'hours', public.dar__credited_hours(d.guard_id, d.detachment_id, d.work_date, d.shift, v_hours), 'time_in', d.time_in, 'time_out', d.time_out);
$r$]),
      -- the closed-pay hold's token covers what the preview shows: an approval or an IDOF fix after the list was read refuses the old confirmation (a missing line previews NULL)
      ('public.dar__closed_hold_token(public.dtr_source_conflicts,public.dtr_entries,public.dar_entries)', 'dar__apply_preview',
       ARRAY[
         $a$(SELECT ROW(s.counts_as_present, s.dtr_status, s.propagates_to_dtr)::text FROM public.dar_status_codes s WHERE s.code = l.status_code))::text)$a$],
       ARRAY[
         $r$(SELECT ROW(s.counts_as_present, s.dtr_status, s.propagates_to_dtr)::text FROM public.dar_status_codes s WHERE s.code = l.status_code), public.dar__apply_preview(l))::text)$r$]),
      -- Count at B: the confirmed preview is read in the same statement (one snapshot) as the token; an IDOF change after that must not write other closed pay
      ('public.dar_resolve_closed_cell_hold(uuid,text,text,uuid[])', 'v_confirmed',
       ARRAY[
         $a$  v_preview  jsonb;
$a$,
         $a$  IF public.dar__closed_hold_token(h, c, l) IS DISTINCT FROM p_expected_token THEN
$a$,
         $a$    v_preview := public.dar__apply_preview(l);
$a$,
         $a$      RAISE EXCEPTION 'dar_resolve_closed_cell_hold: Count at B left the time record elsewhere' USING ERRCODE = 'XX000';
    END IF;
$a$],
       ARRAY[
         $r$  v_preview  jsonb;
  v_token    text;
  v_confirmed jsonb;
$r$,
         $r$  SELECT public.dar__closed_hold_token(h, c, l), public.dar__apply_preview(l) INTO v_token, v_confirmed;
  IF v_token IS DISTINCT FROM p_expected_token THEN
$r$,
         $r$    v_preview := v_confirmed;
$r$,
         $r$      RAISE EXCEPTION 'dar_resolve_closed_cell_hold: Count at B left the time record elsewhere' USING ERRCODE = 'XX000';
    END IF;
    -- only a present line previews a time in
    IF v_confirmed ->> 'time_in' IS NOT NULL AND v_confirmed ->> 'hours' IS NOT NULL AND c2.hours_rendered IS DISTINCT FROM (v_confirmed ->> 'hours')::numeric THEN
      RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01';
    END IF;
$r$]),
      -- recalculate: re-count the site's DAR cells first (closed days stay), then judge a DAR cell's extension from its clock hours
      ('public.recalc_deviations_for_detachment(uuid,date,date)', 'dar__recredit_cell',
       ARRAY[
         $a$  v_und int;
$a$,
         -- code, not the comment above it: the installed body may carry no comments
         $a$  WITH updated AS (
    UPDATE public.dtr_entries d
$a$,
         $a$        THEN d.hours_rendered > public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift)
$a$],
       ARRAY[
         $r$  v_und int;
  v_cell record;
  v_days jsonb;
$r$,
         $r$  -- 0. A DAR cell's counted hours are capped at the scheduled hours, so a corrected IDOF re-counts them.
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.work_date, x.guard_id), '[]') INTO v_days FROM (
    SELECT d.guard_id, d.work_date, d.shift FROM public.dtr_entries d
     WHERE d.detachment_id = p_detachment_id AND d.work_date BETWEEN p_from_date AND p_to_date
       AND d.source = 'dar' AND d.status = 'present' AND d.hours_worked IS NOT NULL AND public.dar_owns_hours(d.detachment_id, d.work_date)
       AND d.hours_rendered IS DISTINCT FROM public.dar__credited_hours(d.guard_id, d.detachment_id, d.work_date, d.shift, d.hours_worked)) x;
  -- Every guard-day lock first, in (work_date, guard_id) order, then the cells: a cell update re-flags, and row-locks, every cell of its site-date until commit,
  -- so asking for the next guard's lock after it would reverse the order of an acknowledgement or a DAR save (guard-day lock, then cell).
  FOR v_cell IN SELECT * FROM jsonb_to_recordset(v_days) AS t(guard_id uuid, work_date date) LOOP
    PERFORM public.dar_claim_lock(v_cell.guard_id, v_cell.work_date);
  END LOOP;
  FOR v_cell IN SELECT * FROM jsonb_to_recordset(v_days) AS t(guard_id uuid, work_date date, shift text) LOOP
    PERFORM public.dar__recredit_cell(v_cell.guard_id, v_cell.work_date, p_detachment_id, v_cell.shift);
  END LOOP;

  WITH updated AS (
    UPDATE public.dtr_entries d
$r$,
         $r$        THEN (CASE WHEN d.source = 'dar' AND d.manually_edited_at IS NULL AND public.dar_owns_hours(d.detachment_id, d.work_date) THEN coalesce(d.hours_worked, d.hours_rendered) ELSE d.hours_rendered END) > public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift)
$r$]),
      -- the resolution snapshot holds what the DMC compares (darCellFacts): an unedited DAR cell's time on duty, not its capped hours
      ('public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)', 'THEN COALESCE(v_cell.hours_worked',
       ARRAY[
         $a$'hours', COALESCE(v_cell.hours_rendered, v_cell.hours_worked)$a$],
       ARRAY[
         $r$'hours', CASE WHEN v_cell.source = 'dar' AND v_cell.manually_edited_at IS NULL THEN COALESCE(v_cell.hours_worked, v_cell.hours_rendered) ELSE COALESCE(v_cell.hours_rendered, v_cell.hours_worked) END$r$])
    ) AS t(sig, marker, anchors, replacements)
  LOOP
    v_oid := f.sig::regprocedure;
    v_def := pg_get_functiondef(v_oid);
    IF position(f.marker IN v_def) > 0 THEN
      RAISE NOTICE 'dar_scheduled_hours: % already holds the edit, skipping', f.sig;
      CONTINUE;
    END IF;
    SELECT format('%s|%s|%s', p.proacl, p.prosecdef, p.proconfig) INTO v_before FROM pg_proc p WHERE p.oid = v_oid;
    FOR i IN 1 .. cardinality(f.anchors) LOOP
      IF (length(v_def) - length(replace(v_def, f.anchors[i], ''))) IS DISTINCT FROM length(f.anchors[i]) THEN
        RAISE EXCEPTION 'dar_scheduled_hours: anchor % of % is absent or appears more than once (the body was edited since this file was written), nothing was touched', i, f.sig;
      END IF;
      v_def := replace(v_def, f.anchors[i], f.replacements[i]);
    END LOOP;
    EXECUTE v_def;
    SELECT format('%s|%s|%s', p.proacl, p.prosecdef, p.proconfig) INTO v_after FROM pg_proc p WHERE p.oid = v_oid;
    IF v_after IS DISTINCT FROM v_before THEN
      RAISE EXCEPTION 'dar_scheduled_hours: grants, SECURITY mode or SET clauses of % changed', f.sig;
    END IF;
  END LOOP;
END
$edit_bodies$;
