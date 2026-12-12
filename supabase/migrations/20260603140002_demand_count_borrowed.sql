-- 20260603_140000_demand_count_borrowed.sql
-- Spec B (Borrowed) · PR B1 — on-duty counting harmonization.
--
-- Count borrowed guards (employees.status = 'borrowed' — the movement_type is
-- 'on_duty_borrowed', but statusForMovement bridges it to the 'borrowed'
-- employee status, mirroring assignment_order -> 'on_duty') as on-duty in
-- compute_demand_snapshot so a borrowed guard is no longer invisible to demand / KPI / reliever / MDDBDO
-- math at the detachment where they're working. The ONLY change vs the live
-- definition is the `on_duty_count` tally:
--   SUM(CASE WHEN e.status = 'on_duty' ...)  ->  IN ('on_duty','borrowed')
-- which flows through to actual_reliever (surplus) + theoretical_mddbdo.
--
-- Body reproduced VERBATIM from the live def (advisor-hardened by
-- 20260601_150000_advisor_lockdown_recompute_rpcs.sql) so SECURITY DEFINER +
-- SET search_path + the locked-down EXECUTE grants are preserved. CREATE OR
-- REPLACE keeps existing privileges; the revoke/grant block at the end
-- reproduces the hardened ACL on a fresh apply.

CREATE OR REPLACE FUNCTION public.compute_demand_snapshot(p_date date)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_count int := 0;
  v_dow   int := EXTRACT(DOW FROM p_date)::int;
BEGIN
  WITH active_dets AS (
    SELECT DISTINCT
      d.id,
      d.reliever_ratio,
      -- Parse "4:1" / "5:1" / "6:1" into the numerator. NULL if missing/empty.
      NULLIF(split_part(COALESCE(d.reliever_ratio,''), ':', 1), '')::numeric AS k_ratio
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
      -- Regular DS: permanent IDOF entries with shift='day'
      COALESCE(SUM(
        CASE WHEN e.shift = 'day' THEN
          (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
          (CASE v_dow
             WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
             WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
             WHEN 6 THEN e.sat_count END)
          ELSE 0 END
      ), 0)::int AS regular_ds_count,
      -- Regular NS: permanent IDOF entries with shift='night'
      COALESCE(SUM(
        CASE WHEN e.shift = 'night' THEN
          (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
          (CASE v_dow
             WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
             WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
             WHEN 6 THEN e.sat_count END)
          ELSE 0 END
      ), 0)::int AS regular_ns_count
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
        CASE WHEN e.shift = 'day' THEN
          (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
          (CASE v_dow
             WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
             WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
             WHEN 6 THEN e.sat_count END)
          ELSE 0 END
      ), 0)::int AS augment_ds_count,
      COALESCE(SUM(
        CASE WHEN e.shift = 'night' THEN
          (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
          (CASE v_dow
             WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
             WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
             WHEN 6 THEN e.sat_count END)
          ELSE 0 END
      ), 0)::int AS augment_ns_count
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
      -- Active total (excludes permanent terminations + outstanding AWOL — same filter as before).
      COALESCE(SUM(CASE
        WHEN e.status NOT IN ('resigned','awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent','dismissed','deceased','backout')
          THEN 1 ELSE 0 END), 0)::int AS actual_gds,
      COALESCE(SUM(CASE WHEN e.status IN ('on_duty','borrowed') THEN 1 ELSE 0 END), 0)::int AS on_duty_count,
      -- Pending Out > New
      COALESCE(SUM(CASE WHEN e.status = 'for_interview' THEN 1 ELSE 0 END), 0)::int AS status_int,
      COALESCE(SUM(CASE WHEN e.status = 'for_ojt'       THEN 1 ELSE 0 END), 0)::int AS status_ojt,
      -- Pending Out > On Leave
      COALESCE(SUM(CASE WHEN e.status = 'on_sick_leave'           THEN 1 ELSE 0 END), 0)::int AS status_sl,
      COALESCE(SUM(CASE WHEN e.status = 'on_emergency_leave'      THEN 1 ELSE 0 END), 0)::int AS status_el,
      COALESCE(SUM(CASE WHEN e.status = 'on_vacation_leave'       THEN 1 ELSE 0 END), 0)::int AS status_vl,
      COALESCE(SUM(CASE WHEN e.status = 'on_201_completion_leave' THEN 1 ELSE 0 END), 0)::int AS status_201,
      COALESCE(SUM(CASE WHEN e.status = 'on_training_leave'       THEN 1 ELSE 0 END), 0)::int AS status_trg,
      COALESCE(SUM(CASE WHEN e.status IN ('on_paternity_leave','on_maternity_leave') THEN 1 ELSE 0 END), 0)::int AS status_ptry_mtry,
      -- New semantics: RTB = under_investigation (was 'reserve' in the legacy chart)
      COALESCE(SUM(CASE WHEN e.status = 'under_investigation' THEN 1 ELSE 0 END), 0)::int AS status_rtb,
      -- Pending Out > Discipline
      COALESCE(SUM(CASE WHEN e.status = 'suspended' THEN 1 ELSE 0 END), 0)::int AS status_susp,
      COALESCE(SUM(CASE WHEN e.status IN ('awol_unverified','awol_confirmed','awol_notice_sent') THEN 1 ELSE 0 END), 0)::int AS status_awol,
      -- Pending Out > Other (catch-all)
      COALESCE(SUM(CASE WHEN e.status IN ('new_guard','reserve','floating','quarantine','on_lockdown','no_transportation','on_educational_leave') THEN 1 ELSE 0 END), 0)::int AS status_other
    FROM active_dets d
    LEFT JOIN public.employees e ON e.detachment_id = d.id
    GROUP BY d.id
  ),
  -- Streak-based MDDBDO. Kept populated even though the new chart UI hides
  -- it — user plans to re-add a separate "longest streak" column later.
  mddbdo_streak AS (
    SELECT detachment_id,
           MAX(streak_days)::numeric AS actual_mddbdo,
           (ARRAY_AGG(guard_id ORDER BY streak_days DESC))[1] AS top_streak_guard_id,
           MAX(streak_days)::numeric AS top_streak_days
    FROM (
      SELECT t.detachment_id, t.guard_id, COUNT(*) AS streak_days
      FROM (
        SELECT detachment_id, guard_id, work_date,
               work_date - (ROW_NUMBER() OVER (PARTITION BY detachment_id, guard_id ORDER BY work_date))::int AS grp
        FROM public.dtr_entries
        WHERE work_date <= p_date AND status = 'present'
      ) t
      GROUP BY t.detachment_id, t.guard_id, t.grp
    ) s
    GROUP BY detachment_id
  ),
  tags AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(CASE WHEN l.label = 'Pending Resignation' THEN 1 ELSE 0 END), 0)::int AS tag_pending_resignation,
      COALESCE(SUM(CASE WHEN l.label = 'Transfer Request'    THEN 1 ELSE 0 END), 0)::int AS tag_transfer_request,
      COALESCE(SUM(CASE WHEN l.label = 'Incomplete'          THEN 1 ELSE 0 END), 0)::int AS tag_incomplete,
      COALESCE(SUM(CASE WHEN l.label = 'Expired 201 Files (NBI)'             THEN 1 ELSE 0 END), 0)::int AS tag_expired_201_nbi,
      COALESCE(SUM(CASE WHEN l.label = 'Expired 201 Files (Police Clearance)' THEN 1 ELSE 0 END), 0)::int AS tag_expired_201_police,
      COALESCE(SUM(CASE WHEN l.label = 'Expired 201 Files (Brgy. Clearance)'  THEN 1 ELSE 0 END), 0)::int AS tag_expired_201_brgy,
      COALESCE(SUM(CASE WHEN l.label = 'Expired 201 (NBI, Police & Brgy)'     THEN 1 ELSE 0 END), 0)::int AS tag_expired_201_combined
    FROM active_dets d
    LEFT JOIN public.employees emp
           ON emp.detachment_id = d.id
          AND emp.status NOT IN ('resigned','awol_permanent','dismissed','deceased','backout')
    LEFT JOIN public.non_conforming_tags t
           ON t.employee_id = emp.id
          AND t.resolved_at IS NULL
    LEFT JOIN public.non_conforming_tag_labels l
           ON l.id = t.label_id
          AND l.active
    GROUP BY d.id
  )
  INSERT INTO public.demand_snapshots (
    detachment_id, snapshot_date,
    actual_gds, augment_count, excess_resign,
    req_reg_gds, req_reliever_4_1, req_reliever_6_1,
    gd_weekly_reduction, actual_reliever,
    actual_mddbdo, top_streak_guard_id, top_streak_days,
    status_int, status_ojt, status_trg, status_201,
    status_sus_rtb, status_sl, status_el, status_vl,
    on_duty_count, status_susp, status_rtb,
    -- New columns
    regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count,
    required_relievers_count, theoretical_mddbdo,
    status_ptry_mtry, status_awol, status_other,
    tag_pending_resignation, tag_transfer_request, tag_incomplete,
    tag_expired_201_nbi, tag_expired_201_police, tag_expired_201_brgy, tag_expired_201_combined,
    computed_at
  )
  SELECT
    d.id, p_date,
    COALESCE(a.actual_gds, 0),
    COALESCE(au.augment_ds_count, 0) + COALESCE(au.augment_ns_count, 0),
    COALESCE(a.actual_gds, 0) - (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)),
    COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0),
    (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)) / 4.0,
    (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)) / 6.0,
    COALESCE(rd.gd_weekly_reduction, 0),
    GREATEST(0,
      COALESCE(a.on_duty_count, 0)
      - (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0))
      - (COALESCE(au.augment_ds_count, 0) + COALESCE(au.augment_ns_count, 0))
    )::int,
    ms.actual_mddbdo, ms.top_streak_guard_id, ms.top_streak_days,
    COALESCE(a.status_int, 0), COALESCE(a.status_ojt, 0),
    COALESCE(a.status_trg, 0), COALESCE(a.status_201, 0),
    -- legacy status_sus_rtb keeps the OLD (suspended OR reserve) semantics for any code still reading it.
    COALESCE(a.status_susp, 0)
      + COALESCE((SELECT COUNT(*) FROM public.employees e WHERE e.detachment_id = d.id AND e.status = 'reserve'), 0)::int,
    COALESCE(a.status_sl, 0), COALESCE(a.status_el, 0), COALESCE(a.status_vl, 0),
    COALESCE(a.on_duty_count, 0),
    COALESCE(a.status_susp, 0),
    COALESCE(a.status_rtb, 0),
    -- New columns
    COALESCE(rr.regular_ds_count, 0),
    COALESCE(rr.regular_ns_count, 0),
    COALESCE(au.augment_ds_count, 0),
    COALESCE(au.augment_ns_count, 0),
    CASE WHEN d.k_ratio IS NULL OR d.k_ratio = 0 THEN NULL
         ELSE (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0))::numeric / d.k_ratio END,
    CASE WHEN d.k_ratio IS NULL OR d.k_ratio = 0 THEN NULL
         ELSE (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0))::numeric
              / NULLIF(
                  GREATEST(0,
                    COALESCE(a.on_duty_count, 0)
                    - (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0))
                    - (COALESCE(au.augment_ds_count, 0) + COALESCE(au.augment_ns_count, 0))
                  )::numeric
                  + COALESCE(rd.gd_weekly_reduction, 0)::numeric / d.k_ratio,
                  0)
    END,
    COALESCE(a.status_ptry_mtry, 0),
    COALESCE(a.status_awol, 0),
    COALESCE(a.status_other, 0),
    COALESCE(t.tag_pending_resignation, 0),
    COALESCE(t.tag_transfer_request, 0),
    COALESCE(t.tag_incomplete, 0),
    COALESCE(t.tag_expired_201_nbi, 0),
    COALESCE(t.tag_expired_201_police, 0),
    COALESCE(t.tag_expired_201_brgy, 0),
    COALESCE(t.tag_expired_201_combined, 0),
    now()
  FROM active_dets d
  LEFT JOIN req_reg       rr ON rr.detachment_id = d.id
  LEFT JOIN augments      au ON au.detachment_id = d.id
  LEFT JOIN reductions    rd ON rd.detachment_id = d.id
  LEFT JOIN actual        a  ON a.detachment_id  = d.id
  LEFT JOIN mddbdo_streak ms ON ms.detachment_id = d.id
  LEFT JOIN tags          t  ON t.detachment_id  = d.id
  ON CONFLICT (detachment_id, snapshot_date) DO UPDATE SET
    actual_gds                 = EXCLUDED.actual_gds,
    augment_count              = EXCLUDED.augment_count,
    excess_resign              = EXCLUDED.excess_resign,
    req_reg_gds                = EXCLUDED.req_reg_gds,
    req_reliever_4_1           = EXCLUDED.req_reliever_4_1,
    req_reliever_6_1           = EXCLUDED.req_reliever_6_1,
    gd_weekly_reduction        = EXCLUDED.gd_weekly_reduction,
    actual_reliever            = EXCLUDED.actual_reliever,
    actual_mddbdo              = EXCLUDED.actual_mddbdo,
    top_streak_guard_id        = EXCLUDED.top_streak_guard_id,
    top_streak_days            = EXCLUDED.top_streak_days,
    status_int                 = EXCLUDED.status_int,
    status_ojt                 = EXCLUDED.status_ojt,
    status_trg                 = EXCLUDED.status_trg,
    status_201                 = EXCLUDED.status_201,
    status_sus_rtb             = EXCLUDED.status_sus_rtb,
    status_sl                  = EXCLUDED.status_sl,
    status_el                  = EXCLUDED.status_el,
    status_vl                  = EXCLUDED.status_vl,
    on_duty_count              = EXCLUDED.on_duty_count,
    status_susp                = EXCLUDED.status_susp,
    status_rtb                 = EXCLUDED.status_rtb,
    regular_ds_count           = EXCLUDED.regular_ds_count,
    regular_ns_count           = EXCLUDED.regular_ns_count,
    augment_ds_count           = EXCLUDED.augment_ds_count,
    augment_ns_count           = EXCLUDED.augment_ns_count,
    required_relievers_count   = EXCLUDED.required_relievers_count,
    theoretical_mddbdo         = EXCLUDED.theoretical_mddbdo,
    status_ptry_mtry           = EXCLUDED.status_ptry_mtry,
    status_awol                = EXCLUDED.status_awol,
    status_other               = EXCLUDED.status_other,
    tag_pending_resignation    = EXCLUDED.tag_pending_resignation,
    tag_transfer_request       = EXCLUDED.tag_transfer_request,
    tag_incomplete             = EXCLUDED.tag_incomplete,
    tag_expired_201_nbi        = EXCLUDED.tag_expired_201_nbi,
    tag_expired_201_police     = EXCLUDED.tag_expired_201_police,
    tag_expired_201_brgy       = EXCLUDED.tag_expired_201_brgy,
    tag_expired_201_combined   = EXCLUDED.tag_expired_201_combined,
    computed_at                = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

-- Preserve advisor lockdown (mirrors 20260601_150000): callers reach this RPC
-- only through SECURITY DEFINER server paths, never directly as anon/authenticated.
revoke execute on function public.compute_demand_snapshot(p_date date) from public, anon, authenticated;
grant  execute on function public.compute_demand_snapshot(p_date date) to service_role;
