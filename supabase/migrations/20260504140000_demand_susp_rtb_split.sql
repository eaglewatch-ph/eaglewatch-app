-- Split status_sus_rtb (suspended + reserve) into:
--   status_susp = status='suspended' only
--   status_rtb  = status='under_investigation' only
-- Drops 'reserve' from this bucket entirely (it wasn't really RTB).
ALTER TABLE public.demand_snapshots
  ADD COLUMN IF NOT EXISTS status_susp int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS status_rtb  int NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.compute_demand_snapshot(p_date date)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count int := 0;
  v_dow   int := EXTRACT(DOW FROM p_date)::int;
BEGIN
  WITH active_dets AS (
    SELECT DISTINCT d.id, d.reliever_ratio
    FROM public.detachments d
    WHERE (d.end_date IS NULL OR d.end_date >= p_date)
      AND d.status != 'terminated'
      AND (
        EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = d.id)
        OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = d.id)
      )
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
      COALESCE(SUM(COALESCE(a.ds_count, 0) + COALESCE(a.ns_count, 0)), 0)::int AS augment_count
    FROM active_dets d
    LEFT JOIN public.detachment_augmentation_counts a
      ON a.detachment_id = d.id AND a.report_date = p_date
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
      COALESCE(SUM(CASE WHEN e.status = 'on_duty' THEN 1 ELSE 0 END), 0)::int AS on_duty_count,
      COALESCE(SUM(CASE WHEN e.status = 'for_interview'              THEN 1 ELSE 0 END), 0)::int AS status_int,
      COALESCE(SUM(CASE WHEN e.status = 'for_ojt'                    THEN 1 ELSE 0 END), 0)::int AS status_ojt,
      COALESCE(SUM(CASE WHEN e.status = 'on_training_leave'          THEN 1 ELSE 0 END), 0)::int AS status_trg,
      COALESCE(SUM(CASE WHEN e.status = 'on_201_completion_leave'    THEN 1 ELSE 0 END), 0)::int AS status_201,
      COALESCE(SUM(CASE WHEN e.status = 'suspended'                  THEN 1 ELSE 0 END), 0)::int AS status_susp,
      COALESCE(SUM(CASE WHEN e.status = 'under_investigation'        THEN 1 ELSE 0 END), 0)::int AS status_rtb,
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
    actual_gds, on_duty_count, augment_count, excess_resign,
    req_reg_gds, req_reliever_4_1, req_reliever_6_1,
    gd_weekly_reduction, actual_reliever,
    actual_mddbdo, top_streak_guard_id, top_streak_days,
    status_int, status_ojt, status_trg, status_201,
    status_susp, status_rtb, status_sus_rtb,
    status_sl, status_el, status_vl,
    computed_at
  )
  SELECT
    d.id, p_date,
    COALESCE(a.actual_gds, 0),
    COALESCE(a.on_duty_count, 0),
    COALESCE(au.augment_count, 0),
    COALESCE(a.actual_gds, 0) - COALESCE(rr.req_reg_gds, 0),
    COALESCE(rr.req_reg_gds, 0),
    COALESCE(rr.req_reg_gds, 0) / 4.0,
    COALESCE(rr.req_reg_gds, 0) / 6.0,
    COALESCE(rd.gd_weekly_reduction, 0),
    (COALESCE(a.on_duty_count, 0) - COALESCE(rr.req_reg_gds, 0) - COALESCE(au.augment_count, 0))::int,
    md.actual_mddbdo, md.top_streak_guard_id, md.top_streak_days,
    COALESCE(a.status_int, 0),
    COALESCE(a.status_ojt, 0),
    COALESCE(a.status_trg, 0),
    COALESCE(a.status_201, 0),
    COALESCE(a.status_susp, 0),
    COALESCE(a.status_rtb,  0),
    COALESCE(a.status_susp, 0) + COALESCE(a.status_rtb, 0),  -- legacy column kept in sync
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
    on_duty_count       = EXCLUDED.on_duty_count,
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
    status_susp         = EXCLUDED.status_susp,
    status_rtb          = EXCLUDED.status_rtb,
    status_sus_rtb      = EXCLUDED.status_sus_rtb,
    status_sl           = EXCLUDED.status_sl,
    status_el           = EXCLUDED.status_el,
    status_vl           = EXCLUDED.status_vl,
    computed_at         = now()
    ;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
