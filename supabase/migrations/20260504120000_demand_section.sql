-- supabase/migrations/20260504120000_demand_section.sql
-- Demand section: rename detachments.region→area / area→city, normalize values,
-- create demand_snapshots, SA-uniqueness trigger, compute function, daily cron,
-- and fix Avida Northdale Porac reliever_ratio.

BEGIN;

-- =========================================================================
-- 1. Rename + tighten detachments columns
-- =========================================================================

-- Free the 'area' name
ALTER TABLE public.detachments RENAME COLUMN area TO city;

-- Promote 'region' to 'area' (now the Metro/Province field)
ALTER TABLE public.detachments RENAME COLUMN region TO area;

-- Normalize values
UPDATE public.detachments
  SET area = 'Metro Manila'
  WHERE upper(area) IN ('METRO MANILA','METRO MNL','NCR');

UPDATE public.detachments
  SET area = 'Province'
  WHERE upper(area) = 'PROVINCE';

-- Bucket known NCR cities to 'Metro Manila'
UPDATE public.detachments
  SET area = 'Metro Manila'
  WHERE area IN ('QC','Makati','Manila','Taguig','Pasay','Alabang','Libis / Ortigas');

-- Anything still non-canonical (Region 3, Cebu, Tacloban, etc.) → 'Province'
UPDATE public.detachments
  SET area = 'Province'
  WHERE area IS NOT NULL
    AND area NOT IN ('Metro Manila','Province');

-- Backfill nulls to Province (admin can fix any that should be Metro)
UPDATE public.detachments SET area = 'Province' WHERE area IS NULL;

ALTER TABLE public.detachments
  ALTER COLUMN area SET NOT NULL,
  ADD CONSTRAINT detachments_area_check CHECK (area IN ('Metro Manila','Province'));

-- =========================================================================
-- 2. Avida Northdale Porac reliever ratio fix
-- =========================================================================
UPDATE public.detachments
  SET reliever_ratio = '4:1'
  WHERE name = 'Avida Northdale Settings Alviera';

-- =========================================================================
-- 3. SA-uniqueness trigger (≤1 SA per detachment)
-- =========================================================================
CREATE OR REPLACE FUNCTION public.detachment_supervisors_sa_uniqueness()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_emp_type text;
  v_existing int;
BEGIN
  SELECT employee_type INTO v_emp_type
    FROM public.employees WHERE id = NEW.employee_id;

  IF v_emp_type = 'sa' THEN
    SELECT count(*) INTO v_existing
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = NEW.detachment_id
        AND e.employee_type = 'sa'
        AND ds.id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);
    IF v_existing > 0 THEN
      RAISE EXCEPTION 'A detachment may have at most one Security Assistant assigned';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_detachment_supervisors_sa_uniqueness ON public.detachment_supervisors;
CREATE TRIGGER trg_detachment_supervisors_sa_uniqueness
  BEFORE INSERT OR UPDATE ON public.detachment_supervisors
  FOR EACH ROW EXECUTE FUNCTION public.detachment_supervisors_sa_uniqueness();

-- =========================================================================
-- 4. demand_snapshots table
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.demand_snapshots (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id   uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  snapshot_date   date NOT NULL,

  actual_gds          int     NOT NULL DEFAULT 0,
  augment_count       int     NOT NULL DEFAULT 0,
  excess_resign       int     NOT NULL DEFAULT 0,
  req_reg_gds         int     NOT NULL DEFAULT 0,
  req_reliever_4_1    numeric NOT NULL DEFAULT 0,
  req_reliever_6_1    numeric NOT NULL DEFAULT 0,
  gd_weekly_reduction int     NOT NULL DEFAULT 0,
  actual_reliever     int     NOT NULL DEFAULT 0,
  actual_mddbdo       numeric,
  top_streak_guard_id uuid    REFERENCES public.employees(id),
  top_streak_days     numeric,
  status_int          int     NOT NULL DEFAULT 0,
  status_ojt          int     NOT NULL DEFAULT 0,
  status_trg          int     NOT NULL DEFAULT 0,
  status_201          int     NOT NULL DEFAULT 0,
  status_sus_rtb      int     NOT NULL DEFAULT 0,
  status_sl           int     NOT NULL DEFAULT 0,
  status_el           int     NOT NULL DEFAULT 0,
  status_vl           int     NOT NULL DEFAULT 0,

  remarks             text,
  computed_at         timestamptz NOT NULL DEFAULT now(),

  UNIQUE (detachment_id, snapshot_date)
);

CREATE INDEX IF NOT EXISTS idx_demand_snapshots_date
  ON public.demand_snapshots(snapshot_date);

ALTER TABLE public.demand_snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY "demand_snapshots: admin/supervisor read"
  ON public.demand_snapshots FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]);

CREATE POLICY "demand_snapshots: admin/supervisor write"
  ON public.demand_snapshots FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]);

-- =========================================================================
-- 5. compute_demand_snapshot(p_date) — populates one row per detachment
-- =========================================================================
CREATE OR REPLACE FUNCTION public.compute_demand_snapshot(p_date date)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count int := 0;
  v_dow   int := EXTRACT(DOW FROM p_date)::int;  -- 0=Sun … 6=Sat
BEGIN
  WITH active_dets AS (
    SELECT DISTINCT d.id, d.reliever_ratio
    FROM public.detachments d
    WHERE EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = d.id)
       OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = d.id)
  ),
  req_reg AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow
           WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
           WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
           WHEN 6 THEN e.sat_count END)
      ), 0)::int AS req_reg_gds
    FROM active_dets d
    LEFT JOIN public.idof_entries e
      ON e.detachment_id = d.id
     AND e.post_type = 'permanent'
     AND (e.start_date IS NULL OR e.start_date <= p_date)
     AND (e.end_date   IS NULL OR e.end_date   >= p_date)
    GROUP BY d.id
  ),
  augments AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow
           WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
           WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
           WHEN 6 THEN e.sat_count END)
      ), 0)::int AS augment_count
    FROM active_dets d
    LEFT JOIN public.idof_entries e
      ON e.detachment_id = d.id
     AND e.post_type = 'augmentation'
     AND (e.start_date IS NULL OR e.start_date <= p_date)
     AND (e.end_date   IS NULL OR e.end_date   >= p_date)
    GROUP BY d.id
  ),
  reductions AS (
    SELECT d.id AS detachment_id,
      COALESCE((
        SELECT
          CASE v_dow
            WHEN 0 THEN dx.red_ds_sun + dx.red_ns_sun
            WHEN 1 THEN dx.red_ds_mon + dx.red_ns_mon
            WHEN 2 THEN dx.red_ds_tue + dx.red_ns_tue
            WHEN 3 THEN dx.red_ds_wed + dx.red_ns_wed
            WHEN 4 THEN dx.red_ds_thu + dx.red_ns_thu
            WHEN 5 THEN dx.red_ds_fri + dx.red_ns_fri
            WHEN 6 THEN dx.red_ds_sat + dx.red_ns_sat
          END
        FROM public.detachments dx WHERE dx.id = d.id
      ), 0) AS gd_weekly_reduction
    FROM active_dets d
  ),
  actual AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(CASE
        WHEN e.status NOT IN ('resigned','awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent','dismissed','deceased','backout')
          THEN 1 ELSE 0 END), 0)::int AS actual_gds,
      COALESCE(SUM(CASE WHEN e.employment_type = 'reliever' THEN 1 ELSE 0 END), 0)::int AS actual_reliever,
      COALESCE(SUM(CASE WHEN e.status = 'for_interview'              THEN 1 ELSE 0 END), 0)::int AS status_int,
      COALESCE(SUM(CASE WHEN e.status = 'for_ojt'                    THEN 1 ELSE 0 END), 0)::int AS status_ojt,
      COALESCE(SUM(CASE WHEN e.status = 'on_training_leave'          THEN 1 ELSE 0 END), 0)::int AS status_trg,
      COALESCE(SUM(CASE WHEN e.status = 'on_201_completion_leave'    THEN 1 ELSE 0 END), 0)::int AS status_201,
      COALESCE(SUM(CASE WHEN e.status IN ('suspended','reserve')     THEN 1 ELSE 0 END), 0)::int AS status_sus_rtb,
      COALESCE(SUM(CASE WHEN e.status = 'on_sick_leave'              THEN 1 ELSE 0 END), 0)::int AS status_sl,
      COALESCE(SUM(CASE WHEN e.status = 'on_emergency_leave'         THEN 1 ELSE 0 END), 0)::int AS status_el,
      COALESCE(SUM(CASE WHEN e.status = 'on_vacation_leave'          THEN 1 ELSE 0 END), 0)::int AS status_vl
    FROM active_dets d
    LEFT JOIN public.employees e ON e.detachment_id = d.id
    GROUP BY d.id
  ),
  mddbdo AS (
    SELECT detachment_id,
           MAX(streak_days)::numeric AS actual_mddbdo,
           (ARRAY_AGG(guard_id ORDER BY streak_days DESC))[1] AS top_streak_guard_id,
           MAX(streak_days)::numeric AS top_streak_days
    FROM (
      SELECT t.detachment_id, t.guard_id,
             COUNT(*) AS streak_days
      FROM (
        SELECT detachment_id, guard_id, work_date,
               work_date - (ROW_NUMBER() OVER (PARTITION BY detachment_id, guard_id ORDER BY work_date))::int AS grp
        FROM public.dtr_entries
        WHERE work_date <= p_date
          AND status = 'present'
      ) t
      GROUP BY t.detachment_id, t.guard_id, t.grp
    ) s
    GROUP BY detachment_id
  )
  INSERT INTO public.demand_snapshots (
    detachment_id, snapshot_date,
    actual_gds, augment_count, excess_resign,
    req_reg_gds, req_reliever_4_1, req_reliever_6_1,
    gd_weekly_reduction, actual_reliever,
    actual_mddbdo, top_streak_guard_id, top_streak_days,
    status_int, status_ojt, status_trg, status_201,
    status_sus_rtb, status_sl, status_el, status_vl,
    computed_at
  )
  SELECT
    d.id, p_date,
    COALESCE(a.actual_gds, 0),
    COALESCE(au.augment_count, 0),
    COALESCE(a.actual_gds, 0) - COALESCE(rr.req_reg_gds, 0),
    COALESCE(rr.req_reg_gds, 0),
    COALESCE(rr.req_reg_gds, 0) / 4.0,
    COALESCE(rr.req_reg_gds, 0) / 6.0,
    COALESCE(rd.gd_weekly_reduction, 0),
    COALESCE(a.actual_reliever, 0),
    md.actual_mddbdo, md.top_streak_guard_id, md.top_streak_days,
    COALESCE(a.status_int, 0),
    COALESCE(a.status_ojt, 0),
    COALESCE(a.status_trg, 0),
    COALESCE(a.status_201, 0),
    COALESCE(a.status_sus_rtb, 0),
    COALESCE(a.status_sl, 0),
    COALESCE(a.status_el, 0),
    COALESCE(a.status_vl, 0),
    now()
  FROM active_dets d
  LEFT JOIN req_reg     rr ON rr.detachment_id = d.id
  LEFT JOIN augments    au ON au.detachment_id = d.id
  LEFT JOIN reductions  rd ON rd.detachment_id = d.id
  LEFT JOIN actual      a  ON a.detachment_id  = d.id
  LEFT JOIN mddbdo      md ON md.detachment_id = d.id
  ON CONFLICT (detachment_id, snapshot_date) DO UPDATE SET
    actual_gds          = EXCLUDED.actual_gds,
    augment_count       = EXCLUDED.augment_count,
    excess_resign       = EXCLUDED.excess_resign,
    req_reg_gds         = EXCLUDED.req_reg_gds,
    req_reliever_4_1    = EXCLUDED.req_reliever_4_1,
    req_reliever_6_1    = EXCLUDED.req_reliever_6_1,
    gd_weekly_reduction = EXCLUDED.gd_weekly_reduction,
    actual_reliever     = EXCLUDED.actual_reliever,
    actual_mddbdo       = EXCLUDED.actual_mddbdo,
    top_streak_guard_id = EXCLUDED.top_streak_guard_id,
    top_streak_days     = EXCLUDED.top_streak_days,
    status_int          = EXCLUDED.status_int,
    status_ojt          = EXCLUDED.status_ojt,
    status_trg          = EXCLUDED.status_trg,
    status_201          = EXCLUDED.status_201,
    status_sus_rtb      = EXCLUDED.status_sus_rtb,
    status_sl           = EXCLUDED.status_sl,
    status_el           = EXCLUDED.status_el,
    status_vl           = EXCLUDED.status_vl,
    computed_at         = now()
    -- remarks NOT updated — preserved across re-snapshots
    ;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO authenticated;

-- =========================================================================
-- 6. pg_cron schedule — daily at 23:55 PHT (15:55 UTC)
-- =========================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('demand-daily-snapshot') WHERE EXISTS (
      SELECT 1 FROM cron.job WHERE jobname = 'demand-daily-snapshot'
    );
    PERFORM cron.schedule(
      'demand-daily-snapshot',
      '55 15 * * *',
      $cmd$ SELECT public.compute_demand_snapshot((now() AT TIME ZONE 'Asia/Manila')::date) $cmd$
    );
  END IF;
END $$;

COMMIT;
