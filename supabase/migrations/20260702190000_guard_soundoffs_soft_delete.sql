-- Sound-off soft-delete (PR C of the 2026-07-02 soundoff-dayoff-followups program).
--
-- guard_soundoffs joins the canonical Trash pattern (deleted_at + deleted_by +
-- central Trash tab + restore + super-admin purge), matching sa_soundoffs / UIR /
-- Critical Incident (lib/reports/soft-delete.ts, app/dashboard/admin/reports-trash/).
--
-- The wrinkle guard_soundoffs has and sa_soundoffs does NOT: it is the SOURCE OF
-- TRUTH for dtr_entries (CLAUDE.md invariant #2). A soft-delete must therefore be
-- EQUIVALENT TO A HARD DELETE from the DTR derivation's perspective — the row must
-- vanish from every derivation read, the re-derivation trigger (PR A.5,
-- 20260702160000/170000) must fire on the deleted_at flip, and a restore must bring
-- the row (and its derived cell) back.
--
-- This migration:
--   1. adds deleted_at / deleted_by (+ active/trash partial indexes);
--   2. adds `deleted_at IS NULL` to every derivation read of guard_soundoffs
--      (soundoff_work_date, apply_soundoff_to_dtr day_off no-op, rederive_dtr_cell,
--       rederive_dtr_neighborhood);
--   3. teaches the re-derivation trigger to fire on the deleted_at flip and to
--      skip work that can't change derivation (editing/purging an already-trashed
--      row) so a purge never disturbs a confirmed cell;
--   4. filters the soundoff-compliance KPI count;
--   5. re-applies the SECURITY DEFINER REVOKE/GRANT hardening.
--
-- get_orphan_storage_paths is deliberately LEFT UNCHANGED: a soft-deleted row still
-- carries its photo_url, so it stays in the "referenced" set and the Trash photo is
-- protected from the orphan-storage sweep until the row is purged.

-- ---------------------------------------------------------------------------
-- 1. Columns + indexes (mirrors sa_soundoffs).
-- ---------------------------------------------------------------------------
ALTER TABLE public.guard_soundoffs
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES public.profiles(id);

CREATE INDEX IF NOT EXISTS guard_soundoffs_not_deleted_idx
  ON public.guard_soundoffs (submitted_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS guard_soundoffs_trash_idx
  ON public.guard_soundoffs (deleted_at DESC) WHERE deleted_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2a. soundoff_work_date — a soft-deleted Start can no longer anchor an End, and
--     a soft-deleted End no longer "closes" a Start.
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
$function$;

-- ---------------------------------------------------------------------------
-- 2b. apply_soundoff_to_dtr — the day_off no-op guard reasons from LIVE (non-
--     deleted) worked sound-offs. A soft-deleted Start/End no longer keeps a
--     Day-Off from landing.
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

    -- Reason from the LIVE sound-offs, not the DTR columns. A day_off is a no-op
    -- when ANY live worked sound-off (start/end) still anchors to this work_date.
    IF NOT EXISTS (
      SELECT 1 FROM public.guard_soundoffs g
       WHERE g.guard_id = p_guard_id
         AND g.type IN ('start', 'end')
         AND g.deleted_at IS NULL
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
      WHERE public.dtr_entries.status NOT IN ('leave', 'holiday', 'absent')
        AND public.dtr_entries.manually_edited_at IS NULL;
    END IF;
  END IF;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 2c. rederive_dtr_cell — replay only LIVE sound-offs.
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

  -- Manual cells AND DAR-authoritative leave/holiday/absent cells win over
  -- sound-offs in both directions — never rebuild them.
  SELECT manually_edited_at, status INTO v_manual, v_status
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL OR v_status IN ('leave', 'holiday', 'absent') THEN RETURN; END IF;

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
$function$;

-- ---------------------------------------------------------------------------
-- 2d. rederive_dtr_neighborhood — only LIVE start/end rows define the anchor days.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rederive_dtr_neighborhood(p_guard_id uuid, p_ref timestamptz)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  d date;
BEGIN
  IF p_ref IS NULL THEN RETURN; END IF;
  FOR d IN
    SELECT DISTINCT public.soundoff_work_date(g.guard_id, g.type, g.submitted_at)
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND g.type IN ('start', 'end')
       AND g.deleted_at IS NULL
       AND g.submitted_at BETWEEN p_ref - interval '2 days' AND p_ref + interval '2 days'
  LOOP
    PERFORM public.rederive_dtr_cell(p_guard_id, d);
  END LOOP;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 3. Re-derivation trigger function — fire on the deleted_at flip; skip work that
--    can't change derivation.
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
  v_deleted_flip boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Purging an already-trashed row changes no derivation (it was excluded the
    -- moment it was soft-deleted). Skip so a purge never disturbs a confirmed cell.
    IF OLD.deleted_at IS NOT NULL THEN RETURN OLD; END IF;
    PERFORM public.rederive_dtr_cell(OLD.guard_id,
      public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at));
    PERFORM public.rederive_dtr_neighborhood(OLD.guard_id, OLD.submitted_at);
    RETURN OLD;
  ELSE  -- UPDATE
    -- Editing a row that stays trashed (deleted_at NOT NULL on both sides — e.g.
    -- a detachment merge touching a trashed row) can't change derivation. Skip.
    IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;

    -- A soft-delete (NULL->ts) or restore (ts->NULL) is anchor-moving: it can
    -- add/remove a Start that re-anchors other End rows.
    v_deleted_flip := OLD.deleted_at IS DISTINCT FROM NEW.deleted_at;

    v_new_date := public.soundoff_work_date(NEW.guard_id, NEW.type, NEW.submitted_at);
    PERFORM public.rederive_dtr_cell(NEW.guard_id, v_new_date);
    v_old_date := public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at);
    IF OLD.guard_id IS DISTINCT FROM NEW.guard_id
       OR v_old_date IS DISTINCT FROM v_new_date THEN
      PERFORM public.rederive_dtr_cell(OLD.guard_id, v_old_date);
    END IF;

    -- Only a type/timestamp/guard change or a deleted_at flip can re-anchor OTHER
    -- end rows; skip the neighborhood sweep for cheap hours/shift/detachment edits.
    IF OLD.type IS DISTINCT FROM NEW.type
       OR OLD.submitted_at IS DISTINCT FROM NEW.submitted_at
       OR OLD.guard_id IS DISTINCT FROM NEW.guard_id
       OR v_deleted_flip THEN
      PERFORM public.rederive_dtr_neighborhood(NEW.guard_id, NEW.submitted_at);
      IF OLD.guard_id IS DISTINCT FROM NEW.guard_id
         OR OLD.submitted_at IS DISTINCT FROM NEW.submitted_at THEN
        PERFORM public.rederive_dtr_neighborhood(OLD.guard_id, OLD.submitted_at);
      END IF;
    END IF;
    RETURN NEW;
  END IF;
END;
$function$;

-- The UPDATE trigger must now also fire on the deleted_at flip (soft-delete /
-- restore). Recreated with deleted_at added to the WHEN guard.
DROP TRIGGER IF EXISTS trg_rederive_dtr_after_update ON public.guard_soundoffs;
CREATE TRIGGER trg_rederive_dtr_after_update
  AFTER UPDATE ON public.guard_soundoffs
  FOR EACH ROW
  WHEN (OLD.type IS DISTINCT FROM NEW.type
     OR OLD.shift IS DISTINCT FROM NEW.shift
     OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id
     OR OLD.hours_rendered IS DISTINCT FROM NEW.hours_rendered
     OR OLD.submitted_at IS DISTINCT FROM NEW.submitted_at
     OR OLD.store_id IS DISTINCT FROM NEW.store_id
     OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION public.rederive_dtr_from_soundoff_change();

-- ---------------------------------------------------------------------------
-- 4. KPI accuracy — the soundoff-compliance count excludes trashed rows.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.snapshot_kpis_for_date(d date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_week_start date;
  v_week_end   date;
  v_idof_pct numeric;
  v_sound_pct numeric;
  v_open_gr int;
  v_sa_overdue int;
  v_manhour_dev numeric;
  v_workforce int;
  v_dar_pct numeric;
begin
  -- Week bounds: Monday–Sunday of the week containing d.
  v_week_start := d - ((extract(dow from d)::int + 6) % 7);
  v_week_end   := v_week_start + 6;

  -- 1. idof_coverage_pct — keyed on d. NULL for any d with no demand_snapshots row.
  select case when sum(regular_ds_count + regular_ns_count) > 0
              then 100.0 * sum(on_duty_count) / sum(regular_ds_count + regular_ns_count)
              else null end
    into v_idof_pct
    from demand_snapshots
   where snapshot_date = d;

  -- 2. soundoff_compliance_pct_mcdo_ps — fully keyed on d. REAL. Trashed sound-offs
  --    are excluded so the actual count matches the live derivation.
  with mcdo_ps_dets as (
    select dd.id from detachments dd
      join clients c on c.id = dd.client_id
     where c.name in ('McDonalds', 'Planet Sports')
  ),
  expected as (
    select count(*)::numeric as n from dtr_entries
     where work_date = d and detachment_id in (select id from mcdo_ps_dets)
  ),
  actual as (
    select count(*)::numeric as n from guard_soundoffs
     where (submitted_at at time zone 'Asia/Manila')::date = d
       and deleted_at is null
       and detachment_id in (select id from mcdo_ps_dets)
  )
  select case when (select n from expected) > 0
              then 100.0 * (select n from actual) / (select n from expected)
              else null end
    into v_sound_pct;

  -- 3. open_guard_requests_count — STRUCTURALLY FLAT (live count, current value for every d).
  select count(*)::int into v_open_gr
    from guard_requests where status in ('pending','flagged');

  -- 4. sa_stores_overdue_count (McDonald's only) — DATE-RELATIVE to d.
  with mcdo_dets as (
    select dd.id from detachments dd
      join clients c on c.id = dd.client_id
     where c.name = 'McDonalds'
       and dd.status = 'single_post'
  ),
  last_insp_raw as (
    select store_id, submitted_at from sa_inspections_sp
     where deleted_at is null
    union all
    select store_id, submitted_at from sa_inspections_planet_sports_sp
     where deleted_at is null
  ),
  last_insp as (
    select store_id, max(submitted_at) as last_at
      from last_insp_raw
     where (submitted_at at time zone 'Asia/Manila')::date <= d
     group by store_id
  )
  select count(*)::int into v_sa_overdue
    from mcdo_dets dd
    left join last_insp li on li.store_id = dd.id
   where li.last_at is null
      or (li.last_at at time zone 'Asia/Manila')::date < (d - 14);

  -- 5. manhour_deviation_wk_hrs — week derived from d. REAL.
  with actuals as (
    select de.detachment_id,
      coalesce(sum(de.hours_rendered) filter (where lower(de.shift) in ('day','ds')),0)   as ds_actual_hrs,
      coalesce(sum(de.hours_rendered) filter (where lower(de.shift) in ('night','ns')),0) as ns_actual_hrs
    from dtr_entries de
    where de.work_date >= v_week_start and de.work_date <= v_week_end
      and de.hours_rendered is not null
    group by de.detachment_id
  ),
  authorized as (
    select dd.id as detachment_id,
           7 * coalesce(dd.ds_count,0) * 12.0 as ds_auth_hrs,
           7 * coalesce(dd.ns_count,0) * 12.0 as ns_auth_hrs
      from detachments dd where dd.status in ('operational','single_post')
  )
  select coalesce(sum(
    abs(coalesce(actuals.ds_actual_hrs,0) - authorized.ds_auth_hrs) +
    abs(coalesce(actuals.ns_actual_hrs,0) - authorized.ns_auth_hrs)),0)
    into v_manhour_dev
    from authorized left join actuals on actuals.detachment_id = authorized.detachment_id;

  -- 6. active_workforce_count — FLAT by design (spec D13).
  select count(*)::int into v_workforce
    from employees where status in (
      'issued_assignment_order','on_duty','borrowed',
      'on_sick_leave','on_emergency_leave','on_vacation_leave',
      'on_maternity_leave','on_paternity_leave','on_201_completion_leave',
      'on_training_leave','on_educational_leave',
      'under_investigation','suspended',
      'awol_unverified','awol_confirmed','awol_notice_sent',
      'reserve','floating','quarantine','on_lockdown','no_transportation');

  -- KPI 7: DAR compliance %.
  with enrolled as (
    select id from detachments
     where is_dar_enabled = true
       and status in ('operational','single_post')
  ),
  submitted as (
    select count(distinct detachment_id)::numeric as n
      from dar_entries
     where work_date = d
       and draft_or_submitted in ('submitted','amended')
       and detachment_id in (select id from enrolled)
  )
  select case when (select count(*) from enrolled) > 0
              then 100.0 * (select n from submitted) / (select count(*) from enrolled)
              else null end
    into v_dar_pct;

  insert into kpi_daily_snapshots (kpi_key, day, value) values
    ('idof_coverage_pct',               d, v_idof_pct),
    ('soundoff_compliance_pct_mcdo_ps', d, v_sound_pct),
    ('open_guard_requests_count',       d, v_open_gr),
    ('sa_stores_overdue_count',         d, v_sa_overdue),
    ('manhour_deviation_wk_hrs',        d, v_manhour_dev),
    ('active_workforce_count',          d, v_workforce),
    ('dar_compliance_pct',              d, v_dar_pct)
  on conflict (kpi_key, day) do update
    set value = excluded.value, created_at = now();
end;
$function$;

-- ---------------------------------------------------------------------------
-- 5. Re-harden the touched SECURITY DEFINER derivation routines (mirrors
--    20260702160000/170000 — CREATE OR REPLACE can reset the ACL).
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.soundoff_work_date(uuid,text,timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.soundoff_work_date(uuid,text,timestamptz)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid,date)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.rederive_dtr_neighborhood(uuid,timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_neighborhood(uuid,timestamptz)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.rederive_dtr_from_soundoff_change()
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_from_soundoff_change()
  TO service_role;
