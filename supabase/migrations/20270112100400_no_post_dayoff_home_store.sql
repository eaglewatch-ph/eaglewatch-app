-- supabase/migrations/20270112100400_no_post_dayoff_home_store.sql
-- #2669: a guard Day-Off filed with NO post (detachment_id null; lib/soundoff/resolve-detachment.ts lets only a Day-Off be null) carries the guard's HOME store.
--
-- WHY. 20270105110400 made guard_soundoffs_store_from_post() set store_id NULL whenever detachment_id is null. The site SA / supervisor read arm of 20261201100100 on guard_soundoffs and
-- dtr_entries is `detachment_id is null and store_id = any (viewer_scope_store_ids())`, so a no-post Day-Off with a NULL store (and the day_off DTR cell derived from it, which copies the
-- sound-off's store_id) could never match: nobody below the admin tier could read it. Owner decision 2026-11-28: a no-post Day-Off takes employees.store_id of its guard (what the app
-- stamped before PR #2667): null when the guard has none, no active-status filter.
--
-- WHAT CHANGED (two functions and the column list of the two store_from_post triggers, nothing else):
--   1. guard_soundoffs_store_from_post(): only the `new.detachment_id is null` branch. A Day-Off gets the guard's employees.store_id, read FOR SHARE (R1-B4: it waits for an uncommitted
--      reassignment of the guard instead of stamping the old store; the same lock the stores lookup below it takes, and a wait past the statement timeout is the 57014 the app already maps
--      to its retryable busy message). Any other type with no post keeps null (R1-B1). The rest is the 20270105110400 body verbatim (SECURITY DEFINER, pinned search_path, the merge_detachment
--      relabel keep-mark, the IS DISTINCT FROM guard on UPDATE, the lock-and-count loop for a row WITH a post); the merge relabel exception is untouched. A row WITH a post still gets
--      the post's one active store and an UPDATE that clears the post re-stamps the home store (the AFTER UPDATE DTR re-derive follows the changed store_id). R2-B1: an UPDATE that keeps the
--      post NULL but moves the type into or out of day_off (the admin edit) re-stamps too (Day-Off -> home store, Start/End -> null); a row WITH a post is untouched by a type change. For that,
--      guard_soundoffs_store_from_post_0_trg and _trg are re-created (create or replace, same names) with `update of detachment_id, type`, so an UPDATE naming only type fires them.
--      LOCK ORDER: a sound-off write takes the guard advisory lock first, then this employee row FOR SHARE. No writer takes the employee row FOR UPDATE and then writes a sound-off or the
--      advisory lock (the movement / posting / account-link paths lock employees and touch no guard_soundoffs row), so no cycle.
--   2. apply_soundoff_to_dtr(): restated from 20270101140000; ONE rule, "the store follows the detachment the cell keeps": in the Start (R1-B3), End (R2-B2) and Day-Off (R4-B1) conflict
--      branches an unedited day_off cell (Day-Off branch: any updatable cell) takes EXCLUDED.store_id, unless the incoming row has no detachment and the cell has one (R3-B1): then the cell keeps
--      its store. Other cells keep their store as before (Start: COALESCE, End / Day-Off: untouched). SECURITY DEFINER, SET search_path = public, extensions, pg_temp and the service_role-only grant are carried.
--
-- PRE-CHECK on production before applying (dry run first inside begin; ... rollback;): the live body must be the 20270101140000 body:
--   select md5(prosrc) from pg_proc where oid = 'public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)'::regprocedure;
--   -- must equal 53c1f1d90a5b06458d13a24ca62a2600 (local stack 2026-11-28). A mismatch = STOP.
-- NO BACKFILL: live held 0 no-post sound-offs in the 20 days before this file (read-only check 2026-11-28).
-- ROLLBACK: re-create guard_soundoffs_store_from_post() from 20270105110400 (section 2; its null branch sets new.store_id := null) and apply_soundoff_to_dtr() from 20270101140000, re-create the two triggers with `before insert or update of detachment_id` only, then re-issue the revokes / grants below.

set local lock_timeout = '5s';

create or replace function public.guard_soundoffs_store_from_post()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_store uuid;
  v_n     integer := 0;
  v_row   record;
  v_locked uuid[] := '{}';
  v_try   integer := 0;
  v_keep  text := coalesce(current_setting('ew.store_post_keep', true), '');
begin
  perform set_config('ew.store_post_keep', '', true);
  -- an UPDATE acts when the post changed, or (R2-B1) when the post stays NULL and the type moved into or out of day_off (the admin edit corrects the type of a no-post row)
  if tg_op = 'UPDATE' and new.detachment_id is not distinct from old.detachment_id
     and not (new.detachment_id is null and (new.type = 'day_off') is distinct from (old.type = 'day_off')) then
    return new;
  end if;
  -- merge_detachment's own relabel (see the header): each moved sound-off keeps the store it has
  if v_keep = '1' then
    return new;
  end if;
  if new.detachment_id is null then
    -- no post: a Day-Off takes the guard's HOME store (null when the guard has none, #2669); any other type keeps null (R1-B1: a guard's own INSERT policy does not require a post).
    -- FOR SHARE (R1-B4): a reassignment of the guard that is still uncommitted holds the employee row, so the lookup waits for it and reads the CURRENT store, not the old version.
    if new.type = 'day_off' then
      select e.store_id into new.store_id from public.employees e where e.id = new.guard_id for share;
    else
      new.store_id := null;
    end if;
    return new;
  end if;
  -- every store at the post is locked (no status filter in the lock's predicate): the rows returned after a lock wait are the CURRENT versions, so the active ones are counted here.
  -- The pass repeats (max 3) until a fresh look finds no store at the post outside the set already locked: a store moved INTO the post while a lock wait was in progress is then
  -- locked and counted too (R3-B2); the count is that of the last pass.
  loop
    v_try := v_try + 1;
    v_n := 0;
    v_store := null;
    for v_row in
      select s.id, s.status from public.stores s
       where s.detachment_id = new.detachment_id
       order by s.id
         for share
    loop
      v_locked := v_locked || v_row.id;
      if v_row.status = 'active' then
        v_n := v_n + 1;
        v_store := v_row.id;
      end if;
    end loop;
    exit when v_try >= 3
      or not exists (select 1 from public.stores s where s.detachment_id = new.detachment_id and s.id <> all (v_locked));
  end loop;
  new.store_id := case when v_n = 1 then v_store else null end;
  return new;
end
$$;
revoke all on function public.guard_soundoffs_store_from_post() from public, anon, authenticated;

-- R2-B1: both triggers also fire for an UPDATE that names only type (same names, same order; the mark function is unchanged and yields '' for it: the merge relabel needs old.post > new.post, never true for a type-only update).
create or replace trigger guard_soundoffs_store_from_post_0_trg before insert or update of detachment_id, type on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_store_from_post_mark();
create or replace trigger guard_soundoffs_store_from_post_trg before insert or update of detachment_id, type on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_store_from_post();

-- apply_soundoff_to_dtr: 20270101140000 verbatim except the store_id of the Start (R1-B3) and End (R2-B2) conflict branches.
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
      SELECT * INTO v_prior FROM public.dtr_entries
       WHERE guard_id = p_guard_id AND work_date = v_work_date;
      v_had_prior := FOUND;

      INSERT INTO public.dtr_entries
        (guard_id, store_id, detachment_id, work_date, status, hours_worked, source)
      VALUES
        (p_guard_id, p_store_id, p_detachment_id, v_work_date, 'day_off', 0, 'soundoff')
      ON CONFLICT (guard_id, work_date) DO UPDATE SET
        status         = 'day_off',
        store_id       = CASE WHEN EXCLUDED.detachment_id IS NULL AND public.dtr_entries.detachment_id IS NOT NULL
                              THEN public.dtr_entries.store_id ELSE EXCLUDED.store_id END,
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
