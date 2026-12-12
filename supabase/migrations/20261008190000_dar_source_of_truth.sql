-- 20261008190000_dar_source_of_truth.sql
--
-- DAR is the source of truth at DAR sites.
-- Spec: docs/superpowers/specs/2026-10-07-dar-source-of-truth-design.md
-- Plan: docs/superpowers/plans/2026-10-08-dar-source-of-truth.md
--
-- From a per-site date, only the DAR writes dtr_entries at that site. Ownership
-- has history: stopping closes [from, today] into detachment_dar_hours_history
-- and those days stay DAR-owned. Safe under the old app: it never reads the new
-- objects; sound-offs at switched-over sites simply stop writing, and the new
-- dtr_entries guard refuses direct session writes there.

-- ── 1a. Ownership: current start + closed periods ────────────────────────────
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS dar_owns_hours_from date;
COMMENT ON COLUMN public.detachments.dar_owns_hours_from IS
  'Start of the current (or next) period in which only the DAR writes dtr_entries here. NULL = no current period. Closed periods live in detachment_dar_hours_history. Set only by the stamp trigger or the service role (DAR settings action).';

CREATE TABLE IF NOT EXISTS public.detachment_dar_hours_history (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  owned_from    date NOT NULL,
  owned_until   date NOT NULL,
  closed_at     timestamptz NOT NULL DEFAULT now(),
  closed_by     uuid,
  CHECK (owned_until >= owned_from)
);
CREATE INDEX IF NOT EXISTS idx_detachment_dar_hours_history_det
  ON public.detachment_dar_hours_history (detachment_id, owned_from);
ALTER TABLE public.detachment_dar_hours_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS detachment_dar_hours_history_admin_read ON public.detachment_dar_hours_history;
CREATE POLICY detachment_dar_hours_history_admin_read
  ON public.detachment_dar_hours_history FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user())
         AND EXISTS (SELECT 1 FROM public.profiles
                      WHERE profiles.id = (SELECT auth.uid())
                        AND profiles.roles @> ARRAY['admin'::text]));
-- Written only by the SECURITY DEFINER guard trigger below.
GRANT SELECT ON public.detachment_dar_hours_history TO authenticated;
GRANT ALL    ON public.detachment_dar_hours_history TO service_role;

CREATE OR REPLACE FUNCTION public.dar_owns_hours(p_detachment_id uuid, p_work_date date)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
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
$function$;
REVOKE EXECUTE ON FUNCTION public.dar_owns_hours(uuid, date) FROM PUBLIC, anon;
-- Any signed-in session can call this (the invoker guard trigger on dtr_entries needs
-- it); it reveals only a boolean about one (site, date).
-- authenticated: the invoker guard trigger on dtr_entries evaluates it for session writes.
GRANT  EXECUTE ON FUNCTION public.dar_owns_hours(uuid, date) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.dar_owned_dates(p_detachment_ids uuid[], p_from date, p_to date)
RETURNS TABLE (detachment_id uuid, work_date date)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  SELECT d.id, g.day::date
    FROM unnest(p_detachment_ids) AS d(id)
   CROSS JOIN generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') AS g(day)
   WHERE public.dar_owns_hours(d.id, g.day::date)
$function$;
REVOKE EXECUTE ON FUNCTION public.dar_owned_dates(uuid[], date, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.dar_owned_dates(uuid[], date, date) TO service_role;

-- ── 1b. Guard on detachments: who may switch DAR / move the date ─────────────
CREATE OR REPLACE FUNCTION public.detachments_dar_hours_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_role     text := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
  v_today    date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_old_on   boolean := CASE WHEN TG_OP = 'UPDATE' THEN OLD.is_dar_enabled IS TRUE ELSE false END;
  v_old_from date := CASE WHEN TG_OP = 'UPDATE' THEN OLD.dar_owns_hours_from END;
  v_admin    boolean;
BEGIN
  -- PostgREST user sessions (the SA sa_update policy would otherwise allow both).
  IF v_role IN ('authenticated', 'anon') THEN
    IF TG_OP = 'UPDATE' AND NEW.dar_owns_hours_from IS DISTINCT FROM OLD.dar_owns_hours_from THEN
      RAISE EXCEPTION 'Only the DAR settings on the detachment page can change when the DAR owns payroll hours.'
        USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.dar_owns_hours_from := NULL;
    END IF;
    IF (NEW.is_dar_enabled IS TRUE) IS DISTINCT FROM v_old_on THEN
      SELECT p.roles @> ARRAY['admin'::text] INTO v_admin FROM public.profiles p WHERE p.id = auth.uid();
      IF v_admin IS NOT TRUE THEN
        RAISE EXCEPTION 'Only an admin can switch DAR on or off.' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- Closing an in-effect period (Stop, or DAR switched off). Days up to today stay owned.
  IF TG_OP = 'UPDATE' AND v_old_on AND v_old_from IS NOT NULL AND v_old_from <= v_today
     AND (NEW.is_dar_enabled IS NOT TRUE OR NEW.dar_owns_hours_from IS DISTINCT FROM v_old_from) THEN
    IF NEW.is_dar_enabled IS TRUE AND NEW.dar_owns_hours_from IS NOT NULL THEN
      RAISE EXCEPTION 'The DAR already owns payroll hours here. Stop it first, then set a new date.'
        USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.detachment_dar_hours_history (detachment_id, owned_from, owned_until, closed_by)
    VALUES (OLD.id, v_old_from, v_today, auth.uid());
    NEW.dar_owns_hours_from := NULL;
  END IF;

  -- Stamp: switching DAR on starts ownership today unless a date was already set.
  IF NEW.is_dar_enabled IS TRUE THEN
    IF (TG_OP = 'INSERT' OR NOT v_old_on) AND NEW.dar_owns_hours_from IS NULL THEN
      NEW.dar_owns_hours_from := v_today;
    END IF;
  ELSE
    NEW.dar_owns_hours_from := NULL;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.detachments_dar_hours_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS detachments_dar_hours_guard_trg ON public.detachments;
CREATE TRIGGER detachments_dar_hours_guard_trg
  BEFORE INSERT OR UPDATE ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public.detachments_dar_hours_guard();

-- Owner decision 2026-10-08: switch over only sites that actually file DARs
-- (prod: Inoza). Plain UPDATE (no JWT claims → guard allows), idempotent,
-- matches nothing off-prod.
UPDATE public.detachments d
   SET dar_owns_hours_from = (now() AT TIME ZONE 'Asia/Manila')::date
 WHERE d.is_dar_enabled IS TRUE
   AND d.dar_owns_hours_from IS NULL
   AND EXISTS (
     SELECT 1 FROM public.dar_entries e
      WHERE e.detachment_id = d.id
        AND e.draft_or_submitted IN ('submitted', 'amended')
        AND e.work_date >= (now() AT TIME ZONE 'Asia/Manila')::date - 30);

-- ── 1c. Guard on dtr_entries: no direct session writes of hours at owned dates ─
-- SECURITY INVOKER on purpose: current_user is 'authenticated' for a PostgREST
-- user call, but the function owner for writes made inside the SECURITY DEFINER
-- writers (DAR, sound-off, flag recompute), which must pass.
CREATE OR REPLACE FUNCTION public.dtr_entries_dar_owned_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND public.dar_owns_hours(OLD.detachment_id, OLD.work_date) THEN
    -- Fail-closed: ANY column change is refused except the ones a confirm / flag
    -- recompute legitimately touches. A new dtr_entries column is guarded by default.
    IF TG_OP = 'DELETE' OR
       (to_jsonb(NEW) - ARRAY['confirmed_by', 'confirmed_at', 'flag_type', 'updated_at', 'source_conflict_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['confirmed_by', 'confirmed_at', 'flag_type', 'updated_at', 'source_conflict_at']) THEN
      RAISE EXCEPTION 'This site records hours in the DAR. Change them in the DAR.' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- Moving a row INTO an owned (site, date): the OLD key was not owned, the NEW one is.
  IF TG_OP = 'UPDATE' AND public.dar_owns_hours(NEW.detachment_id, NEW.work_date)
     AND (NEW.detachment_id, NEW.work_date, NEW.guard_id)
         IS DISTINCT FROM (OLD.detachment_id, OLD.work_date, OLD.guard_id) THEN
    RAISE EXCEPTION 'This site records hours in the DAR. Change them in the DAR.' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' AND public.dar_owns_hours(NEW.detachment_id, NEW.work_date) THEN
    RAISE EXCEPTION 'This site records hours in the DAR. Change them in the DAR.' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.dtr_entries_dar_owned_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS dtr_entries_dar_owned_guard_trg ON public.dtr_entries;
CREATE TRIGGER dtr_entries_dar_owned_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.dtr_entries
  FOR EACH ROW EXECUTE FUNCTION public.dtr_entries_dar_owned_guard();

-- ── 2. Sound-offs never write onto a DAR-owned cell ──────────────────────────
-- One kept_prior row per (cell version, refused sound-off value): rederive
-- replays and repeated saves of the same sound-off do not pile up duplicates;
-- a changed DAR (new updated_at) or changed sound-off value logs anew.
-- Atomic: the cell is locked FOR UPDATE and re-read BEFORE the dedupe check.
-- A concurrent identical refusal waits on that lock; once it proceeds, its
-- EXISTS runs as a new statement (fresh READ COMMITTED snapshot) and sees the
-- first refusal's committed row. (The upsert branches already hold the row
-- lock from ON CONFLICT; the owned-site early return holds none — this lock is
-- what serialises it.) dtr_record_source_conflict only stamps
-- source_conflict_at, which no trigger turns into a new updated_at.
CREATE OR REPLACE FUNCTION public.dtr_log_soundoff_refusal(
  p_guard_id uuid, p_work_date date, p_new_time_in timestamptz, p_new_time_out timestamptz,
  p_new_hours numeric, p_new_status text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $function$
DECLARE
  v_cur public.dtr_entries;
BEGIN
  IF p_guard_id IS NULL OR p_work_date IS NULL THEN RETURN; END IF;
  SELECT * INTO v_cur FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM public.dtr_source_conflicts c
     WHERE c.guard_id = v_cur.guard_id AND c.work_date = v_cur.work_date
       AND c.to_source = 'soundoff' AND c.resolution = 'kept_prior'
       AND c.prior_updated_at IS NOT DISTINCT FROM v_cur.updated_at
       AND c.new_time_in      IS NOT DISTINCT FROM p_new_time_in
       AND c.new_time_out     IS NOT DISTINCT FROM p_new_time_out
       AND c.new_hours_worked IS NOT DISTINCT FROM p_new_hours
       AND c.new_status       IS NOT DISTINCT FROM p_new_status) THEN
    RETURN;
  END IF;
  PERFORM public.dtr_record_source_conflict(
    v_cur, 'soundoff', 'kept_prior', p_new_time_in, p_new_time_out, p_new_hours, p_new_status);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.dtr_log_soundoff_refusal(uuid, date, timestamptz, timestamptz, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.dtr_log_soundoff_refusal(uuid, date, timestamptz, timestamptz, numeric, text) TO service_role;

-- Restated from the LIVE body (md5 fc115f3905d3f3a256b25cac1124ef6f, 6171 chars).
-- Changes, nothing else:
--  (a) work date first; at a DAR-owned (incoming site, date) nothing is written
--      (an owned prior cell gets one deduped kept_prior);
--  (b) every ON CONFLICT DO UPDATE refuses a cell whose (site, date) is DAR-owned,
--      whatever its stored source (legacy hand-corrected cells keep source
--      'soundoff'). Evaluated against the locked latest row, so a concurrent DAR
--      commit cannot be overwritten;
--  (c) logging is outcome-based in all three branches: kept_prior (deduped
--      under the cell lock, dtr_log_soundoff_refusal) when the write was
--      refused, overwritten when it replaced another source.
--      The pre-write dtr_note_incoming_source calls are gone.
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

-- ---------------------------------------------------------------------------
-- Task 3: dar_apply_entry_to_dtr.
-- Restated from the LIVE body (md5 67b3318073b745f4cac96a5ff9aa4edd). Changes: (1) the confirmed_* pair keeps the tick when the row was already DAR-sourced and nothing payroll-relevant changed; (2) at a DAR-owned date the time-in-only branch restates the whole cell; elsewhere it keeps the old merge.
-- ---------------------------------------------------------------------------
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

-- ── 3. Human resolutions of DAR ↔ sound-off disagreements (append-only) ─────
CREATE TABLE IF NOT EXISTS public.dtr_conflict_resolutions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id          uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date         date NOT NULL,
  detachment_id     uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  dar_entry_id      uuid REFERENCES public.dar_entries(id) ON DELETE SET NULL,
  choice            text NOT NULL CHECK (choice IN ('keep_dar', 'use_soundoff')),
  note              text,
  dar_snapshot      jsonb NOT NULL,
  soundoff_snapshot jsonb NOT NULL,
  resolved_by       uuid NOT NULL REFERENCES auth.users(id),
  resolved_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_dtr_conflict_resolutions_guard_date
  ON public.dtr_conflict_resolutions (guard_id, work_date, resolved_at DESC);
CREATE INDEX IF NOT EXISTS idx_dtr_conflict_resolutions_det_date
  ON public.dtr_conflict_resolutions (detachment_id, work_date);
ALTER TABLE public.dtr_conflict_resolutions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dtr_conflict_resolutions_admin_read ON public.dtr_conflict_resolutions;
CREATE POLICY dtr_conflict_resolutions_admin_read
  ON public.dtr_conflict_resolutions FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user())
         AND EXISTS (SELECT 1 FROM public.profiles
                      WHERE profiles.id = (SELECT auth.uid())
                        AND profiles.roles @> ARRAY['admin'::text]));
-- Writes only through resolve_dtr_conflict (service role); an INSERT policy
-- would only be a way to forge an audit record (same as dtr_source_conflicts).
GRANT SELECT ON public.dtr_conflict_resolutions TO authenticated;
GRANT ALL    ON public.dtr_conflict_resolutions TO service_role;

-- ── 4. Sound-off sessions per (guard, work date, site) + their DAR claims ───
-- Callers that can exceed 1,000 rows page this with fetchAllRows and the unique
-- tiebreak (guard_id, detachment_id, work_date) — one row per that key.
CREATE OR REPLACE FUNCTION public.soundoff_sessions_for(
  p_detachment_ids uuid[], p_from date, p_to date)
RETURNS TABLE (guard_id uuid, guard_name text, work_date date, detachment_id uuid,
               start_at timestamptz, end_at timestamptz, hours_rendered numeric, is_day_off boolean,
               dar_claims integer, dar_entry_id uuid, dar_detachment_id uuid, dar_drafts integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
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
$function$;
REVOKE EXECUTE ON FUNCTION public.soundoff_sessions_for(uuid[], date, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.soundoff_sessions_for(uuid[], date, date) TO service_role;

-- ── 5. Resolve one disagreement (service role; the app gates the caller and
--      passes the site + DAR row it authorised; both are verified here) ──────
CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(
  p_guard_id uuid, p_work_date date, p_detachment_id uuid, p_dar_entry_id uuid,
  p_choice text, p_actor uuid, p_expected jsonb, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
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
$function$;
REVOKE EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) TO service_role;

-- ---------------------------------------------------------------------------
-- Task 3b: rederive_dtr_cell.
-- Restated from the LIVE body (md5 a6095facbecb9346c5eb12c184b4dd22). Change: the sound-off cell is not deleted at a DAR-owned (site, date) — Decision 3.
-- ---------------------------------------------------------------------------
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
$function$;
REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) TO service_role;

-- ── 6. Postconditions: one complete worklist, raised once ────────────────────
DO $post$
DECLARE
  problems text[] := '{}';
  v_src    text;
  v_needle text := 'NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date)';
  v_n      integer;
  r        record;
BEGIN
  IF to_regprocedure('public.dar_owns_hours(uuid,date)') IS NULL THEN
    problems := problems || 'dar_owns_hours(uuid,date) is missing'::text;
  ELSIF public.dar_owns_hours(NULL, CURRENT_DATE) IS NOT FALSE THEN
    problems := problems || 'dar_owns_hours(NULL, today) must be false'::text;
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc
   WHERE oid = 'public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)'::regprocedure;
  v_n := (length(v_src) - length(replace(v_src, v_needle, ''))) / length(v_needle);
  IF v_n <> 3 THEN
    problems := problems || format('apply_soundoff_to_dtr: expected the DAR-owned refusal in 3 upserts, found %s', v_n);
  END IF;
  IF position('public.dar_owns_hours(p_detachment_id, v_work_date)' IN v_src) = 0 THEN
    problems := problems || 'apply_soundoff_to_dtr: owned-site early return missing'::text;
  END IF;
  IF position('dtr_note_incoming_source' IN v_src) > 0 THEN
    problems := problems || 'apply_soundoff_to_dtr: pre-write flip logging still present'::text;
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc
   WHERE oid = 'public.dtr_log_soundoff_refusal(uuid,date,timestamptz,timestamptz,numeric,text)'::regprocedure;
  IF position('FOR UPDATE' IN v_src) = 0 THEN
    problems := problems || 'dtr_log_soundoff_refusal: the cell lock before the dedupe is missing'::text;
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc
   WHERE oid = 'public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)'::regprocedure;
  IF position('pg_advisory_xact_lock(' IN v_src) = 0
     OR position('pg_advisory_xact_lock(' IN v_src) > position('FOR UPDATE' IN v_src) THEN
    problems := problems || 'resolve_dtr_conflict: the per-(site, date) advisory lock must come before any row lock'::text;
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.rederive_dtr_cell(uuid,date)'::regprocedure;
  IF position('NOT public.dar_owns_hours(detachment_id, work_date)' IN v_src) = 0 THEN
    problems := problems || 'rederive_dtr_cell: the DAR-owned keep of the sound-off cell is missing'::text;
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.dar_apply_entry_to_dtr(public.dar_entries)'::regprocedure;
  v_n := (length(v_src) - length(replace(v_src, 'THEN public.dtr_entries.confirmed_by ELSE NULL END', '')))
         / length('THEN public.dtr_entries.confirmed_by ELSE NULL END');
  IF v_n <> 3 THEN
    problems := problems || format('dar_apply_entry_to_dtr: expected the confirm-keep CASE in 3 upserts, found %s', v_n);
  END IF;

  FOR r IN
    SELECT p.oid::regprocedure AS fn, p.proconfig,
           p.oid = 'public.dar_owns_hours(uuid,date)'::regprocedure AS session_ok
      FROM pg_proc p
     WHERE p.oid IN ('public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)'::regprocedure,
                     'public.dar_apply_entry_to_dtr(public.dar_entries)'::regprocedure,
                     'public.dar_owns_hours(uuid,date)'::regprocedure,
                     'public.dar_owned_dates(uuid[],date,date)'::regprocedure,
                     'public.dtr_log_soundoff_refusal(uuid,date,timestamptz,timestamptz,numeric,text)'::regprocedure,
                     'public.soundoff_sessions_for(uuid[],date,date)'::regprocedure,
                     'public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)'::regprocedure,
                     'public.rederive_dtr_cell(uuid,date)'::regprocedure)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN
      problems := problems || format('%s lost its search_path pin', r.fn);
    END IF;
    IF has_function_privilege('anon', r.fn, 'EXECUTE') THEN
      problems := problems || format('%s is executable by anon', r.fn);
    END IF;
    IF has_function_privilege('authenticated', r.fn, 'EXECUTE') IS DISTINCT FROM r.session_ok THEN
      problems := problems || format('%s has the wrong authenticated EXECUTE grant', r.fn);
    END IF;
    IF NOT has_function_privilege('service_role', r.fn, 'EXECUTE') THEN
      problems := problems || format('%s is not executable by service_role', r.fn);
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'detachments_dar_hours_guard_trg' AND NOT tgisinternal) THEN
    problems := problems || 'detachments_dar_hours_guard_trg is missing'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'dtr_entries_dar_owned_guard_trg' AND NOT tgisinternal) THEN
    problems := problems || 'dtr_entries_dar_owned_guard_trg is missing'::text;
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.dtr_conflict_resolutions'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.detachment_dar_hours_history'::regclass) THEN
    problems := problems || 'a new table has RLS off'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'dar_source_of_truth: % postcondition(s) failed:%', array_length(problems, 1),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
