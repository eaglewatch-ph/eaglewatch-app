-- supabase/migrations/20270117100700_dayoff_replaces_cell_scope.sql
-- #2763: a Day-Off that lands on a DTR cell that already exists replaces the cell's scope with the Day-Off's own (store_id AND detachment_id), the values the insert branch would have written.
--
-- WHY. The day_off conflict branch of apply_soundoff_to_dtr kept the old cell's detachment when the Day-Off had none (COALESCE) and, since 20270112100400 (R3-B1 / R4-B1), kept its store too. A
-- no-post Day-Off for a guard homed at store A over an unedited, non-DAR-owned worked cell of store B therefore left a day_off cell scoped to B: A's supervisors could not read it (20261201100100
-- read arm: detachment_id is null and store_id = any (viewer_scope_store_ids())), B's still could. Owner decision 2026-11-28 (#2669): a no-post Day-Off carries the guard's HOME store
-- (stamped on the sound-off by 20270112100400); the cell it replaces must carry it too.
--
-- OWNER DECISION 2026-12-02 (#2763): this REVERSES #2760 R4-B1 (20270112100400) for the Day-Off branch: that branch kept the old cell's post and store when the Day-Off had no post (and took the Day-Off's post and
-- store when it had one); the replaced cell now takes the Day-Off's own scope, whether or not that Day-Off has a post (exception below).
--
-- OWNER DECISION 2026-12-02 (#2763 R1-B2): EXCEPT a cell that already has old-site history (any dtr_confirmation_audit row or an sa_coverup_reviews row for its dtr_entry_id) KEEPS its old
-- store_id and detachment_id. This holds for EVERY Day-Off over such a cell, with a post or without: a Day-Off filed AT post 2 over a post-1 cell with history now also leaves the cell at post 1 + its
-- store (before this PR the cell moved to post 2). Both side tables authorize through the parent cell's CURRENT scope (20261201100100), so moving such a cell would hand the new site's readers the
-- old site's confirmation actor / timestamps and pay-review notes. Every history-free replaced cell takes the Day-Off's scope as described above (a post: that post + its store; no post: the guard's
-- home store); the other resets (status, times, hours, shift, flag, confirmed_*) apply in both cases.
--
-- WHAT CHANGED (three objects): (1) apply_soundoff_to_dtr(), the `day_off` branch: store_id / detachment_id = the Day-Off's own unless the cell has the history above (both were conditional on the
-- old cell's detachment before); shift = NULL and flag_type = NULL (R1-B3 / R1-F1: what the insert branch writes: a no-post cell is never recomputed, so it would keep the old site's shift and flag);
-- and when the cell MOVED off a post, that old post's flags are recomputed after the update (R1-F1: the flag trigger only recomputes the new post, so the old site's 'duplicate_soundoff' would stay on its
-- remaining cells). The WHERE guard (not leave / absent, not hand-edited, not DAR-owned), every hours / pay field, the Start and End branches, SECURITY DEFINER, the pinned search_path and the
-- service_role-only grant are the 20270112100400 body verbatim. R2-B1 / R3-B3: the branch is no longer one INSERT ... ON CONFLICT DO UPDATE but INSERT ... ON CONFLICT DO NOTHING, then the existing cell
-- locked (SELECT ... FOR UPDATE), then an UPDATE of it by id: the history check (a supervisor confirmation in flight inserts its audit row inside its own UPDATE transaction; a cell, a confirmation or a
-- review that commits while the statement waits) must run on a snapshot taken AFTER the lock was granted, and a single upsert statement judges it on the snapshot it started with (and its preceding
-- FOR UPDATE locked nothing while the cell's first insert was still uncommitted). (2) R2-B2 / R3-B1: BEFORE INSERT OR UPDATE trigger on sa_coverup_reviews that, after taking FOR SHARE on the cell,
-- refuses (P0001) a review that would CREATE a review on a DTR cell that is no longer a worked ('present') cell (an edit of an existing review is allowed: its cell kept its old site) and a review
-- whose carried scope (new column reviewed_scope) is not the cell's current detachment + store. It shares the cell's row lock with the Day-Off's FOR UPDATE, so a review saved across a Day-Off is
-- either refused (the move came first) or seen by the move's history check (the review came first, the cell then keeps its site). The writer (setCoverupReview) otherwise upserted by dtr_entry_id with no
-- check that the cell is still the cover-up the admin was looking at. (3) the column sa_coverup_reviews.reviewed_scope (write-only: the trigger NULLs it, nothing is stored).
--
-- PRE-CHECK on production before applying (dry run first inside begin; ... rollback;): the live body must be the 20270112100400 body:
--   select md5(prosrc) from pg_proc where oid = 'public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)'::regprocedure;
--   -- must equal the md5 of the 20270112100400 body (take it from a local stack that has that file applied and nothing newer). A mismatch = STOP.
-- NO BACKFILL: only cells written from now on take the new scope.
-- ROLLBACK: re-create apply_soundoff_to_dtr() from 20270112100400 and re-issue the revokes / grants below; drop trigger sa_coverup_reviews_guard_worked_cell and its function, drop column sa_coverup_reviews.reviewed_scope.

set local lock_timeout = '5s';

-- apply_soundoff_to_dtr: 20270112100400 verbatim except the Day-Off conflict branch (#2763: store_id / detachment_id / shift / flag_type, the old post's flag recompute).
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
    SELECT * INTO v_prior FROM public.dtr_entries
     WHERE guard_id = p_guard_id AND work_date = v_work_date;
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

-- R3-B1: the scope of the cover-up the admin REVIEWED travels with the write. The review trigger below compares it, under its FOR SHARE lock on the cell, with the cell's CURRENT scope and refuses a stale
-- save; it then NULLs the column, so nothing is stored (the value only exists to be checked). Why a column: setCoverupReview upserts through PostgREST, so a row value is the only thing the write can
-- carry into the trigger. The format is '<detachment_id>|<store_id>' (an empty side = NULL); NULL = the writer sent no scope = not checked (only the app's own writer sends one).
ALTER TABLE public.sa_coverup_reviews ADD COLUMN IF NOT EXISTS reviewed_scope text;

-- R2-B2 / R3-B1: a cover-up review may only be written against the cell the admin reviewed: a NEW review needs a cell that is still a worked cell (editing an existing review is always allowed on
-- status: its cell kept its old site), and a review that carries the scope it was opened at needs the cell to still be at that scope (a Day-Off moved a history-free cell to site B and a Start then made
-- it 'present' again: the status alone cannot tell the two worked duties apart). SECURITY DEFINER (the writer is an admin on RLS; FOR SHARE needs UPDATE rights on dtr_entries), pinned search_path.
-- A missing cell is left to the foreign key.
CREATE OR REPLACE FUNCTION public.sa_coverup_reviews_guard_worked_cell()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_status text;
  v_det    uuid;
  v_store  uuid;
BEGIN
  SELECT d.status, d.detachment_id, d.store_id INTO v_status, v_det, v_store FROM public.dtr_entries d WHERE d.id = NEW.dtr_entry_id FOR SHARE;
  IF FOUND THEN
    -- R3-B1: the cell moved (or moved and came back to a worked status) since the admin opened it
    IF NEW.reviewed_scope IS NOT NULL
       AND NEW.reviewed_scope IS DISTINCT FROM COALESCE(v_det::text, '') || '|' || COALESCE(v_store::text, '') THEN
      RAISE EXCEPTION 'sa_coverup_review_cell_changed' USING ERRCODE = 'P0001',
        DETAIL = 'The duty this review belongs to is no longer at the site it was opened at.';
    END IF;
    -- An EXISTING review stays editable (setCoverupReview upserts, so this trigger runs on an edit too): its cell is history-bearing, so the Day-Off kept its old site and the edit leaks nothing.
    -- Only a NEW review on a cell that is no longer worked is refused.
    IF v_status IS DISTINCT FROM 'present'
       AND NOT EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = NEW.dtr_entry_id) THEN
      RAISE EXCEPTION 'sa_coverup_review_cell_changed' USING ERRCODE = 'P0001',
        DETAIL = 'The duty this review belongs to is no longer a worked cover-up.';
    END IF;
  END IF;
  NEW.reviewed_scope := NULL;
  RETURN NEW;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.sa_coverup_reviews_guard_worked_cell() FROM PUBLIC, anon, authenticated;

-- R3-F2: DO-wrapped, so the file can be applied verbatim after the merge (the apply tool refuses a top-level DROP)
DO $do$ BEGIN
  DROP TRIGGER IF EXISTS sa_coverup_reviews_guard_worked_cell ON public.sa_coverup_reviews;
END $do$;
CREATE TRIGGER sa_coverup_reviews_guard_worked_cell
  BEFORE INSERT OR UPDATE ON public.sa_coverup_reviews
  FOR EACH ROW EXECUTE FUNCTION public.sa_coverup_reviews_guard_worked_cell();
