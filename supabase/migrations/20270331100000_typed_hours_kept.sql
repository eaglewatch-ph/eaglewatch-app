-- supabase/migrations/20270331100000_typed_hours_kept.sql
-- #676: typed hours always stay. A Start or End sound-off that arrives after staff typed the hours of a DTR cell replaced those hours and cleared the confirmation.
--
-- OWNER DECISION 2026-12-30: typed hours always stay, also on a day with a Start and no End, and the confirmation stays. The late Start or End is still saved as a sound-off and is
-- logged as a disagreement (kept_prior). An End still completes a hand-edited cell that has no hours. A hand-set day off, absence or leave counts as typed (it holds 0 worked hours).
-- The rule: manually_edited_at IS NOT NULL AND COALESCE(hours_rendered, hours_worked) IS NOT NULL.
--
-- WHAT CHANGES: (1) apply_soundoff_to_dtr(): the Start and End upserts refuse such a cell (judged on the locked row); completing a hand-edited cell is logged `overwritten` whatever its
-- source; a Day-Off refused by a hand-edited cell is logged. The Start and End branches read the prior record under the guard-day and row locks, so a hand edit committing at the same moment is logged.
-- (2) dtr_log_soundoff_refusal(): for a hand-edited, non-DAR cell the log's prior hours are the typed ones. A hand edit does not move updated_at, so the log's prior_updated_at is the LATER
-- of updated_at and manually_edited_at, and a refusal is a repeat (not logged again) only if that time and the kept hours and status match.
-- Both are otherwise the bodies of 20270117100700 and 20261008190000, with the same SECURITY DEFINER, search_path and service_role-only grant.
--
-- PRE-CHECK on production before applying:
--   select proname, md5(prosrc) from pg_proc where pronamespace = 'public'::regnamespace and proname in ('apply_soundoff_to_dtr', 'dtr_log_soundoff_refusal');
--   -- apply_soundoff_to_dtr    b98cec60c53c08af357f8fc78f881329
--   -- dtr_log_soundoff_refusal 53d3d34a3809d079e384072c513b4d11
--   -- A mismatch = STOP.
--   select count(*) from public.dtr_source_conflicts c where c.to_source = 'soundoff' and c.resolution = 'kept_prior' and (c.was_manually_edited
--     or exists (select 1 from public.dtr_entries d where d.guard_id = c.guard_id and d.work_date = c.work_date and d.manually_edited_at is not null));
--   -- expected 0. Otherwise the check at the end of this file stops the migration: look at those rows first.
-- NEXT FILE: 20270331100100 looks once more, after every refusal that was running while this file was applied has ended. Apply it right after this one.
-- NO BACKFILL: no data is changed at all; only sound-offs written from now on follow the rule.
-- ROLLBACK: re-create apply_soundoff_to_dtr() from 20270117100700 and dtr_log_soundoff_refusal() from 20261008190000 and re-issue the revokes / grants below. There is no data to undo.

set local lock_timeout = '5s';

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
  v_new_det    uuid;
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
    -- #676: read the prior record under the guard-day lock, then the row lock (rederive_dtr_cell's order), so a hand insert or edit still uncommitted is seen and logged
    PERFORM public.dar_claim_lock(p_guard_id, v_work_date);
    SELECT * INTO v_prior FROM public.dtr_entries
     WHERE guard_id = p_guard_id AND work_date = v_work_date
       FOR UPDATE;
    v_had_prior := FOUND;

    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      -- #2669 R1-B3 / R3-B1: a Start that replaces an unedited Day-Off cell takes the Start's own store (a no-post Day-Off's home store must not outlive the Day-Off), unless the cell KEEPS its
      -- detachment (the Start has none): then the cell's store stays with it. Every other cell keeps the COALESCE
      store_id      = CASE WHEN public.dtr_entries.status = 'day_off' AND public.dtr_entries.manually_edited_at IS NULL
                           THEN CASE WHEN EXCLUDED.detachment_id IS NULL AND public.dtr_entries.detachment_id IS NOT NULL
                                THEN public.dtr_entries.store_id ELSE EXCLUDED.store_id END
                           ELSE COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id) END,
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
    WHERE NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date)
      -- #676: typed hours always stay (a hand-set day off, absence or leave holds 0 worked hours, so it counts)
      AND NOT (public.dtr_entries.manually_edited_at IS NOT NULL
               AND COALESCE(public.dtr_entries.hours_rendered, public.dtr_entries.hours_worked) IS NOT NULL);
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    IF v_rows = 0 THEN
      PERFORM public.dtr_log_soundoff_refusal(p_guard_id, v_work_date, p_submitted_at, NULL, NULL, 'present');
    ELSIF v_had_prior AND (v_prior.source IS DISTINCT FROM 'soundoff' OR v_prior.manually_edited_at IS NOT NULL) THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'soundoff', 'overwritten', p_submitted_at, NULL, NULL, 'present');
    END IF;

  ELSIF p_type = 'end' THEN
    v_prescribed := public.prescribed_hours_for_shift(p_detachment_id, v_work_date, p_shift);
    v_end_ts     := public.duty_end_for_shift(p_detachment_id, v_work_date, p_shift);

    -- #676: the Start branch's locked read
    PERFORM public.dar_claim_lock(p_guard_id, v_work_date);
    SELECT * INTO v_prior FROM public.dtr_entries
     WHERE guard_id = p_guard_id AND work_date = v_work_date
       FOR UPDATE;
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
      -- #2669 R2-B2 / R3-B1: the same rule as the Start branch (the detachment below is the same COALESCE): an End that replaces an unedited Day-Off cell takes the End's own store unless the cell
      -- keeps its detachment; any other cell keeps its store as before
      store_id      = CASE WHEN public.dtr_entries.status = 'day_off' AND public.dtr_entries.manually_edited_at IS NULL
                           THEN CASE WHEN EXCLUDED.detachment_id IS NULL AND public.dtr_entries.detachment_id IS NOT NULL
                                THEN public.dtr_entries.store_id ELSE EXCLUDED.store_id END
                           ELSE public.dtr_entries.store_id END,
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
    WHERE NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date)
      -- #676: typed hours always stay (a hand-set day off, absence or leave holds 0 worked hours, so it counts)
      AND NOT (public.dtr_entries.manually_edited_at IS NOT NULL
               AND COALESCE(public.dtr_entries.hours_rendered, public.dtr_entries.hours_worked) IS NOT NULL);
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    IF v_rows = 0 THEN
      PERFORM public.dtr_log_soundoff_refusal(p_guard_id, v_work_date, NULL, p_submitted_at, p_hours_rendered, 'present');
    ELSIF v_had_prior AND (v_prior.source IS DISTINCT FROM 'soundoff' OR v_prior.manually_edited_at IS NOT NULL) THEN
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
      -- R3-B3: INSERT ... ON CONFLICT DO NOTHING first (it waits for an uncommitted insert of the same cell), then lock the existing cell in its OWN statement and judge / write it in a THIRD one. A single
      -- INSERT ... ON CONFLICT DO UPDATE evaluated its history subqueries on the statement's snapshot, which predates a cell (or a confirmation / review of it) that committed while the statement waited, and
      -- the SELECT ... FOR UPDATE it followed locked nothing when the cell was still uncommitted. R2-B1: the lock also waits for an in-flight confirmation (its audit row is inserted inside its own UPDATE)
      -- and, through the review trigger's FOR SHARE, an in-flight review; the UPDATE below is a fresh statement, so its history check sees every row committed before the lock was granted.
      LOOP
        INSERT INTO public.dtr_entries
          (guard_id, store_id, detachment_id, work_date, status, hours_worked, source)
        VALUES
          (p_guard_id, p_store_id, p_detachment_id, v_work_date, 'day_off', 0, 'soundoff')
        ON CONFLICT (guard_id, work_date) DO NOTHING;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXIT WHEN v_rows = 1;   -- a new day_off cell: nothing to replace, nothing to report

        SELECT * INTO v_prior FROM public.dtr_entries
         WHERE guard_id = p_guard_id AND work_date = v_work_date
           FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;   -- the cell was deleted between the two statements: insert again

        UPDATE public.dtr_entries SET
          status         = 'day_off',
          -- #2763: the replaced cell takes the Day-Off's OWN scope, the values the insert branch writes (a no-post Day-Off: no post + the guard's home store). It used to keep the old cell's post
          -- (and its store) when the Day-Off had none, so the home store's readers never saw the cell. Only cells this WHERE lets through get here (unedited, not leave / absent, not DAR-owned).
          -- R1-B2 (owner 2026-12-02): a cell with old-site history (a confirmation audit row or a cover-up review) keeps its old store and post: those rows read through the cell's current scope.
          store_id       = CASE WHEN EXISTS (SELECT 1 FROM public.dtr_confirmation_audit a WHERE a.dtr_entry_id = public.dtr_entries.id)
                                  OR EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = public.dtr_entries.id)
                                THEN public.dtr_entries.store_id ELSE p_store_id END,
          detachment_id  = CASE WHEN EXISTS (SELECT 1 FROM public.dtr_confirmation_audit a WHERE a.dtr_entry_id = public.dtr_entries.id)
                                  OR EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = public.dtr_entries.id)
                                THEN public.dtr_entries.detachment_id ELSE p_detachment_id END,
          -- R1-B3 / R1-F1: what the insert branch writes (no shift, no flag); a day_off cell with no times and no post is never recomputed, so the old worked cell's values would stay
          shift          = NULL,
          flag_type      = NULL,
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
        WHERE public.dtr_entries.id = v_prior.id
          AND public.dtr_entries.status NOT IN ('leave', 'absent')
          AND public.dtr_entries.manually_edited_at IS NULL
          AND NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date)
        RETURNING detachment_id INTO v_new_det;
        GET DIAGNOSTICS v_rows = ROW_COUNT;

        IF v_rows = 0 THEN
          -- v_prior is the cell as locked above (nothing can change it since). Same reporting as before for refused non-sound-off cells (leave,
          -- absent, hand-edited), plus any DAR-owned cell.
          IF v_prior.source IS DISTINCT FROM 'soundoff'
             OR v_prior.manually_edited_at IS NOT NULL
             OR public.dar_owns_hours(v_prior.detachment_id, v_prior.work_date) THEN
            PERFORM public.dtr_log_soundoff_refusal(p_guard_id, v_work_date, NULL, NULL, 0, 'day_off');
          END IF;
        ELSE
          IF v_prior.source IS DISTINCT FROM 'soundoff' THEN
            PERFORM public.dtr_record_source_conflict(
              v_prior, 'soundoff', 'overwritten', NULL, NULL, 0, 'day_off');
          END IF;
          -- R1-F1: the flag trigger recomputes only the cell's NEW post; the post it moved off (its present count dropped) is recomputed here
          IF v_prior.detachment_id IS NOT NULL AND v_new_det IS DISTINCT FROM v_prior.detachment_id THEN
            PERFORM public.recompute_dtr_flags(v_prior.detachment_id, v_work_date);
          END IF;
        END IF;
        EXIT;
      END LOOP;
    END IF;
  END IF;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid, uuid, uuid, text, text, timestamptz, numeric) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid, uuid, uuid, text, text, timestamptz, numeric) TO service_role;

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
  -- #676: on a hand-edited record the log's prior hours are the TYPED ones (local copy only, the record is not written)
  IF v_cur.manually_edited_at IS NOT NULL AND v_cur.source IS DISTINCT FROM 'dar' THEN
    v_cur.hours_worked := COALESCE(v_cur.hours_rendered, v_cur.hours_worked);
  END IF;
  -- #676: a hand edit moves manually_edited_at but not updated_at, so the record's version is the later of the two (GREATEST skips a NULL), stored as the log's prior_updated_at (local copy
  -- only). A new hand edit (8 -> 10 -> 8) and a later write of the record (an accepted Start) each make a new version
  v_cur.updated_at := GREATEST(v_cur.updated_at, v_cur.manually_edited_at);
  -- A repeat only if the record's version and what was kept are both the same. A row of the logger before this migration (raw updated_at and hours) on a hand-edited record cannot exist when this
  -- logger starts: the check at the end of this file stops the migration if there is one. (A refusal already running while this file applies can still add one: 20270331100100 waits for those and looks again.)
  IF EXISTS (
    SELECT 1 FROM public.dtr_source_conflicts c
     WHERE c.guard_id = v_cur.guard_id AND c.work_date = v_cur.work_date
       AND c.to_source = 'soundoff' AND c.resolution = 'kept_prior'
       AND c.prior_updated_at IS NOT DISTINCT FROM v_cur.updated_at
       AND c.prior_hours_worked IS NOT DISTINCT FROM v_cur.hours_worked
       AND c.prior_status     IS NOT DISTINCT FROM v_cur.status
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

-- #676: stop, changing nothing, if the logger before this migration wrote a refusal about a hand-edited record (DAR ones included): what was kept then cannot be told for sure now
DO $guard$
DECLARE
  v_count bigint;
BEGIN
  LOCK TABLE public.dtr_source_conflicts IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*) INTO v_count FROM public.dtr_source_conflicts c
   WHERE c.to_source = 'soundoff' AND c.resolution = 'kept_prior'
     AND (c.was_manually_edited
          OR EXISTS (SELECT 1 FROM public.dtr_entries d
                      WHERE d.guard_id = c.guard_id AND d.work_date = c.work_date AND d.manually_edited_at IS NOT NULL));
  IF v_count > 0 THEN
    RAISE EXCEPTION '#676 stopped, nothing changed: % refused sound-off line(s) in dtr_source_conflicts are about hand-edited DTR records. Look at those rows before retrying.', v_count;
  END IF;
END $guard$;
