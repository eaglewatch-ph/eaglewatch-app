-- 20261012120100_sub_detachments_snapshot.sql
-- Main + sub-detachments, spec §4/§5.4/§5.5. compute_demand_snapshot gains per-POOL columns (a main + its live
-- subs pooled from RAW member rows; the main's ratio; D3 on-duty; IAO = incoming) written on the pool main's row
-- and on every unlinked detachment's row; NULL on subs. Every row is stamped with pool_detachment_id.
--
-- LEGACY COLUMNS KEEP THEIR EXACT LEGACY FORMULA on purpose (Codex v3 #4/#6): on_duty_count (every employee type,
-- on_duty|borrowed), gd_weekly_reduction (static detachments.red_*), req_reg_gds, actual_reliever, theoretical_mddbdo.
-- Code deployed during the apply→merge window (lib/demand/totals.ts:121-126, decision-support.ts:58-66) and the
-- IDOF KPI's deployed backfill (lib/detachments/idof-kpi-snapshot.ts:98-110) read them; switching their meaning in
-- place would move those figures mid-deploy. New code reads ONLY pool_* (D7's D3 rule lives in pool_on_duty).
--
-- POOL K: pool_k and pool_reliever_demand_frac parse the main's ratio exactly like lib/demand/relievers.ts parseRelieverRatio (a leading
-- positive integer before ':'; '0:1', '4.5:1', '-4:1' and '' give NULL and zero demand), NOT like the legacy split_part expression, which
-- keeps feeding the legacy columns unchanged. The parity test asserts both.
--
-- HISTORY GUARD: p_date before today PHT is refused. Every caller computes today — the demand-daily-snapshot
-- pg_cron job (23:55 PHT, 20260611120000:17-20) and the Recompute button (demand/actions.ts:24-26) — so no past
-- row, yesterday included, is rewritten with today's staff, links or ratios.
--
-- STALE POOL ROWS: the upsert only touches active_dets and never deletes, so a same-day UNLINK (or link) or a mid-day
-- termination would leave a stamped row that still reads as a pool, and the detachment that now counts those guards on its own
-- would count them a second time. Only today's STAMPED rows (pool_detachment_id set, i.e. written by this function) are ever
-- changed; a legacy row (pool_detachment_id NULL) is left exactly as the old writer left it. Two cases, two CTEs:
--   * stale_pool_rows DELETES the stamped row of a detachment that is still LIVE but fell out of active_dets (an empty main whose
--     sub was unlinked, an empty sub that was linked): a row for a live detachment that is not active is exactly what the old
--     writer would not have written, and no reader needs it (a missing row means "no data for that detachment").
--   * unpooled_rows UN-POOLS the stamped row of a detachment that is NOT live (terminated, or past its end_date) and that belonged
--     to a pool of more than one member (a former main, or a sub pooled into a main): every pool_* column is set back to NULL, so
--     the row reads as a legacy row. The old writer always left a terminated detachment's same-day row (the Demand chart and
--     compute_deployment_stats read it), and its legacy columns stay untouched; only the pool figures, which no longer describe a
--     pool, go. A single-member stamped row of a non-live detachment is its own pool and stays exactly as it is.
-- The upsert below only writes active_dets, which are all live, so the three sets of rows never overlap.
--
-- Parity: lib/demand/__fixtures__/pool-fixtures.json runs through lib/demand/pool-inputs.ts (Vitest) and
-- through this function (supabase/tests/sub_detachments_parity.test.sql, generated). Change both together.
CREATE OR REPLACE FUNCTION public.compute_demand_snapshot(p_date date)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_count int := 0;
  v_dow   int := EXTRACT(DOW FROM p_date)::int;
  v_today       date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_main_office uuid := (SELECT id FROM public.detachments WHERE is_main_office LIMIT 1);
BEGIN
  -- 2. history guard
  IF p_date < v_today THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = format('compute_demand_snapshot(%s): past snapshots are never rewritten (today PHT is %s).', p_date, v_today);
  END IF;
  WITH live_dets AS (
    SELECT d.id, d.parent_detachment_id, d.reliever_ratio
    FROM public.detachments d
    WHERE (d.end_date IS NULL OR d.end_date >= p_date)
      AND d.status != 'terminated'
  ),
  pool_map AS (
    SELECT l.id AS detachment_id,
           CASE WHEN l.parent_detachment_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM live_dets m WHERE m.id = l.parent_detachment_id)
                THEN l.parent_detachment_id ELSE l.id END AS pool_id
    FROM live_dets l
  ),
  active_dets AS (
    SELECT DISTINCT
      d.id,
      d.reliever_ratio,
      NULLIF(split_part(COALESCE(d.reliever_ratio,''), ':', 1), '')::numeric AS k_ratio
    FROM live_dets d
    WHERE EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = d.id)
       OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = d.id)
       OR EXISTS (
            SELECT 1 FROM pool_map pm
             WHERE pm.pool_id = d.id
               AND (EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = pm.detachment_id)
                 OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = pm.detachment_id)))
  ),
  overdue AS (
    SELECT DISTINCT o.guard_id FROM public.v_overdue_movements o WHERE o.guard_id IS NOT NULL
  ),
  req_reg AS (
    SELECT d.id AS detachment_id,
      GREATEST(0, COALESCE(SUM(
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow
           WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
           WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
           WHEN 6 THEN e.sat_ds_count END)
      ), 0))::int AS regular_ds_count,
      GREATEST(0, COALESCE(SUM(
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow
           WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
           WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
           WHEN 6 THEN e.sat_ns_count END)
      ), 0))::int AS regular_ns_count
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
           WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
           WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
           WHEN 6 THEN e.sat_ds_count END)
      ), 0)::int AS augment_ds_count,
      COALESCE(SUM(
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow
           WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
           WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
           WHEN 6 THEN e.sat_ns_count END)
      ), 0)::int AS augment_ns_count
    FROM active_dets d
    LEFT JOIN public.idof_entries e
      ON e.detachment_id = d.id
     AND e.post_type = 'temporary'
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
      COALESCE(SUM(CASE WHEN e.status IN ('on_duty','borrowed') THEN 1 ELSE 0 END), 0)::int AS on_duty_count,
      COALESCE(SUM(CASE WHEN e.status = 'for_interview' THEN 1 ELSE 0 END), 0)::int AS status_int,
      COALESCE(SUM(CASE WHEN e.status = 'for_ojt'       THEN 1 ELSE 0 END), 0)::int AS status_ojt,
      COALESCE(SUM(CASE WHEN e.status = 'on_sick_leave'           THEN 1 ELSE 0 END), 0)::int AS status_sl,
      COALESCE(SUM(CASE WHEN e.status = 'on_emergency_leave'      THEN 1 ELSE 0 END), 0)::int AS status_el,
      COALESCE(SUM(CASE WHEN e.status = 'on_vacation_leave'       THEN 1 ELSE 0 END), 0)::int AS status_vl,
      COALESCE(SUM(CASE WHEN e.status = 'on_201_completion_leave' THEN 1 ELSE 0 END), 0)::int AS status_201,
      COALESCE(SUM(CASE WHEN e.status = 'on_training_leave'       THEN 1 ELSE 0 END), 0)::int AS status_trg,
      COALESCE(SUM(CASE WHEN e.status IN ('on_paternity_leave','on_maternity_leave') THEN 1 ELSE 0 END), 0)::int AS status_ptry_mtry,
      COALESCE(SUM(CASE WHEN e.status = 'under_investigation' THEN 1 ELSE 0 END), 0)::int AS status_rtb,
      COALESCE(SUM(CASE WHEN e.status = 'suspended' THEN 1 ELSE 0 END), 0)::int AS status_susp,
      COALESCE(SUM(CASE WHEN e.status IN ('awol_unverified','awol_confirmed','awol_notice_sent') THEN 1 ELSE 0 END), 0)::int AS status_awol,
      COALESCE(SUM(CASE WHEN e.status IN ('new_guard','reserve','floating','quarantine','on_lockdown','no_transportation','on_educational_leave') THEN 1 ELSE 0 END), 0)::int AS status_other
    FROM active_dets d
    LEFT JOIN public.employees e ON e.detachment_id = d.id
    GROUP BY d.id
  ),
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
  ),
  pool_members AS (
    SELECT pm.pool_id, pm.detachment_id
    FROM pool_map pm
    WHERE pm.pool_id IN (SELECT id FROM active_dets)
  ),
  pool_today AS (
    -- today's DOW, per shift: signed Σ of permanent / temporary lines over ALL members, before any clamp
    SELECT pmb.pool_id,
      COALESCE(SUM(CASE WHEN x.post_type = 'permanent' THEN x.sgn * x.ds END), 0) AS perm_ds,
      COALESCE(SUM(CASE WHEN x.post_type = 'permanent' THEN x.sgn * x.ns END), 0) AS perm_ns,
      COALESCE(SUM(CASE WHEN x.post_type = 'temporary' THEN x.sgn * x.ds END), 0) AS temp_ds,
      COALESCE(SUM(CASE WHEN x.post_type = 'temporary' THEN x.sgn * x.ns END), 0) AS temp_ns
    FROM pool_members pmb
    LEFT JOIN LATERAL (
      SELECT e.post_type,
             (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) AS sgn,
             COALESCE(CASE v_dow
               WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
               WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
               WHEN 6 THEN e.sat_ds_count END, 0) AS ds,
             COALESCE(CASE v_dow
               WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
               WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
               WHEN 6 THEN e.sat_ns_count END, 0) AS ns
      FROM public.idof_entries e
      WHERE e.detachment_id = pmb.detachment_id
        AND (e.start_date IS NULL OR e.start_date <= p_date)
        AND (e.end_date   IS NULL OR e.end_date   >= p_date)
    ) x ON true
    GROUP BY pmb.pool_id
  ),
  pool_week_dow AS (
    -- per pool, per DOW: Σ permanent INCREASES per shift and Σ permanent DECREASES (lines effective on p_date;
    -- all 7 DOW columns read off the survivors — the same scoping as lib/demand/relievers.ts aggregateRelieverWeek)
    SELECT pmb.pool_id, w.n,
      COALESCE(SUM(CASE WHEN e.request_type = 'increase' THEN COALESCE((ARRAY[e.sun_ds_count, e.mon_ds_count, e.tue_ds_count, e.wed_ds_count, e.thu_ds_count, e.fri_ds_count, e.sat_ds_count])[w.n + 1], 0) END), 0) AS inc_ds,
      COALESCE(SUM(CASE WHEN e.request_type = 'increase' THEN COALESCE((ARRAY[e.sun_ns_count, e.mon_ns_count, e.tue_ns_count, e.wed_ns_count, e.thu_ns_count, e.fri_ns_count, e.sat_ns_count])[w.n + 1], 0) END), 0) AS inc_ns,
      COALESCE(SUM(CASE WHEN e.request_type = 'decrease' THEN COALESCE((ARRAY[e.sun_ds_count, e.mon_ds_count, e.tue_ds_count, e.wed_ds_count, e.thu_ds_count, e.fri_ds_count, e.sat_ds_count])[w.n + 1], 0)
                                                           + COALESCE((ARRAY[e.sun_ns_count, e.mon_ns_count, e.tue_ns_count, e.wed_ns_count, e.thu_ns_count, e.fri_ns_count, e.sat_ns_count])[w.n + 1], 0) END), 0) AS dec_total
    FROM pool_members pmb
    CROSS JOIN generate_series(0, 6) AS w(n)
    LEFT JOIN public.idof_entries e
      ON e.detachment_id = pmb.detachment_id
     AND e.post_type = 'permanent'
     AND (e.start_date IS NULL OR e.start_date <= p_date)
     AND (e.end_date   IS NULL OR e.end_date   >= p_date)
    GROUP BY pmb.pool_id, w.n
  ),
  pool_week AS (
    SELECT pool_id,
      MAX(inc_ds)::int AS week_peak_ds,
      MAX(inc_ns)::int AS week_peak_ns,
      SUM(dec_total)::int AS week_red,
      SUM(CASE WHEN n = v_dow THEN dec_total ELSE 0 END)::int AS today_red
    FROM pool_week_dow
    GROUP BY pool_id
  ),
  pool_staff AS (
    -- D3/D4, mirrors lib/staffing/on-duty.ts staffCounts
    SELECT pmb.pool_id,
      COUNT(*) FILTER (WHERE s.counts AND s.eff_status IN ('on_duty', 'borrowed'))::int AS on_duty,
      COUNT(*) FILTER (WHERE s.counts AND s.eff_status = 'issued_assignment_order')::int AS incoming
    FROM pool_members pmb
    LEFT JOIN LATERAL (
      SELECT CASE WHEN od.guard_id IS NOT NULL THEN 'awol_unverified' ELSE emp.status END AS eff_status,
             (emp.employee_type IN ('guard', 'supervisor')
               OR (emp.employee_type = 'sa' AND v_main_office IS NOT NULL AND emp.detachment_id = v_main_office)) AS counts
      FROM public.employees emp
      LEFT JOIN overdue od ON od.guard_id = emp.id
      WHERE emp.detachment_id = pmb.detachment_id
    ) s ON true
    GROUP BY pmb.pool_id
  ),
  pool_rows AS (
    SELECT a.id AS pool_id,
      COALESCE(ps.on_duty, 0) AS on_duty,
      COALESCE(ps.incoming, 0) AS incoming,
      GREATEST(0, COALESCE(pt.perm_ds, 0))::int AS reg_ds,
      GREATEST(0, COALESCE(pt.perm_ns, 0))::int AS reg_ns,
      (GREATEST(0, COALESCE(pt.perm_ds, 0) + COALESCE(pt.temp_ds, 0)) - GREATEST(0, COALESCE(pt.perm_ds, 0)))::int AS aug_ds,
      (GREATEST(0, COALESCE(pt.perm_ns, 0) + COALESCE(pt.temp_ns, 0)) - GREATEST(0, COALESCE(pt.perm_ns, 0)))::int AS aug_ns,
      COALESCE(pw.week_peak_ds, 0) AS week_peak_ds,
      COALESCE(pw.week_peak_ns, 0) AS week_peak_ns,
      COALESCE(pw.week_red, 0) AS week_red,
      COALESCE(pw.today_red, 0) AS today_red,
      -- K mirrors lib/demand/relievers.ts parseRelieverRatio EXACTLY: a leading positive integer before ':' (/^\s*(\d+)\s*:/, n > 0);
      -- anything else ('0:1', '4.5:1', '-4:1', '', 'abc') is NULL and contributes 0 reliever demand. The LEGACY k_ratio (a.k_ratio,
      -- split_part-based) is untouched: it still feeds the legacy columns only.
      pk.k AS k,
      CASE WHEN pk.k IS NULL THEN 0::numeric
           ELSE (COALESCE(pw.week_peak_ds, 0) + COALESCE(pw.week_peak_ns, 0))::numeric / pk.k
                - COALESCE(pw.week_red, 0)::numeric / pk.k END AS demand_frac,
      (SELECT COUNT(*) FROM pool_members x WHERE x.pool_id = a.id)::int AS member_count
    FROM active_dets a
    JOIN pool_map pm ON pm.detachment_id = a.id AND pm.pool_id = a.id
    LEFT JOIN pool_today pt ON pt.pool_id = a.id
    LEFT JOIN pool_week  pw ON pw.pool_id = a.id
    LEFT JOIN pool_staff ps ON ps.pool_id = a.id
    LEFT JOIN LATERAL (
      SELECT NULLIF(substring(COALESCE(a.reliever_ratio, '') from '^\s*(\d+)\s*:')::numeric, 0) AS k
    ) pk ON true
  ),
  stale_pool_rows AS (
    -- A LIVE detachment that is in active_dets only through its pool (an empty main whose sub has since been unlinked, an empty
    -- sub that has since been linked) is no longer active, but the upsert below never deletes: its stamped row for p_date would
    -- keep reading as a pool while its former sub now counts on its own => the same guards twice. Delete it. Only stamped rows
    -- (written by this function) and only p_date (the history guard refuses earlier dates). A detachment that is not live is
    -- left to unpooled_rows.
    DELETE FROM public.demand_snapshots s
    WHERE s.snapshot_date = p_date
      AND s.pool_detachment_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM live_dets l WHERE l.id = s.detachment_id)
      AND NOT EXISTS (SELECT 1 FROM active_dets a WHERE a.id = s.detachment_id)
    RETURNING s.detachment_id
  ),
  unpooled_rows AS (
    -- A detachment terminated (or past its end_date) mid-day also falls out of active_dets, but the old writer always left its
    -- same-day row, so the row stays. If it was stamped as part of a pool of more than one member (a former main: pool_member_count
    -- > 1; a sub pooled into another main: pool_detachment_id is not its own id), that pool is gone, and the row would keep counting
    -- the pool's guards next to the detachment that now counts them on its own. Set every pool_* column back to NULL so the row
    -- reads as a legacy row; the legacy columns are not touched. A single-member stamped row is its own pool and stays as it is.
    -- The upsert below writes only active_dets (all live), so it never touches a row this UPDATE changes.
    UPDATE public.demand_snapshots s
    SET pool_detachment_id        = NULL,
        pool_on_duty              = NULL,
        pool_incoming             = NULL,
        pool_reg_ds               = NULL,
        pool_reg_ns               = NULL,
        pool_aug_ds               = NULL,
        pool_aug_ns               = NULL,
        pool_week_peak_ds         = NULL,
        pool_week_peak_ns         = NULL,
        pool_week_red             = NULL,
        pool_today_red            = NULL,
        pool_k                    = NULL,
        pool_reliever_demand_frac = NULL,
        pool_member_count         = NULL
    WHERE s.snapshot_date = p_date
      AND s.pool_detachment_id IS NOT NULL
      AND (s.pool_detachment_id <> s.detachment_id OR s.pool_member_count > 1)
      AND NOT EXISTS (SELECT 1 FROM live_dets l WHERE l.id = s.detachment_id)
      AND NOT EXISTS (SELECT 1 FROM active_dets a WHERE a.id = s.detachment_id)
    RETURNING s.detachment_id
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
    regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count,
    required_relievers_count, theoretical_mddbdo,
    status_ptry_mtry, status_awol, status_other,
    tag_pending_resignation, tag_transfer_request, tag_incomplete,
    tag_expired_201_nbi, tag_expired_201_police, tag_expired_201_brgy, tag_expired_201_combined,
    pool_detachment_id, pool_on_duty, pool_incoming, pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns,
    pool_week_peak_ds, pool_week_peak_ns, pool_week_red, pool_today_red, pool_k, pool_reliever_demand_frac,
    pool_member_count,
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
    COALESCE(a.status_susp, 0)
      + COALESCE((SELECT COUNT(*) FROM public.employees e WHERE e.detachment_id = d.id AND e.status = 'reserve'), 0)::int,
    COALESCE(a.status_sl, 0), COALESCE(a.status_el, 0), COALESCE(a.status_vl, 0),
    COALESCE(a.on_duty_count, 0),
    COALESCE(a.status_susp, 0),
    COALESCE(a.status_rtb, 0),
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
    pmap.pool_id,
    pr.on_duty, pr.incoming, pr.reg_ds, pr.reg_ns, pr.aug_ds, pr.aug_ns,
    pr.week_peak_ds, pr.week_peak_ns, pr.week_red, pr.today_red, pr.k, pr.demand_frac,
    pr.member_count,
    now()
  FROM active_dets d
  LEFT JOIN req_reg       rr ON rr.detachment_id = d.id
  LEFT JOIN augments      au ON au.detachment_id = d.id
  LEFT JOIN reductions    rd ON rd.detachment_id = d.id
  LEFT JOIN actual        a  ON a.detachment_id  = d.id
  LEFT JOIN mddbdo_streak ms ON ms.detachment_id = d.id
  LEFT JOIN tags          t  ON t.detachment_id  = d.id
  LEFT JOIN pool_map  pmap ON pmap.detachment_id = d.id
  LEFT JOIN pool_rows pr   ON pr.pool_id = d.id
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
    status_other                = EXCLUDED.status_other,
    tag_pending_resignation    = EXCLUDED.tag_pending_resignation,
    tag_transfer_request       = EXCLUDED.tag_transfer_request,
    tag_incomplete              = EXCLUDED.tag_incomplete,
    tag_expired_201_nbi        = EXCLUDED.tag_expired_201_nbi,
    tag_expired_201_police     = EXCLUDED.tag_expired_201_police,
    tag_expired_201_brgy       = EXCLUDED.tag_expired_201_brgy,
    tag_expired_201_combined   = EXCLUDED.tag_expired_201_combined,
    pool_detachment_id         = EXCLUDED.pool_detachment_id,
    pool_on_duty               = EXCLUDED.pool_on_duty,
    pool_incoming              = EXCLUDED.pool_incoming,
    pool_reg_ds                = EXCLUDED.pool_reg_ds,
    pool_reg_ns                = EXCLUDED.pool_reg_ns,
    pool_aug_ds                = EXCLUDED.pool_aug_ds,
    pool_aug_ns                = EXCLUDED.pool_aug_ns,
    pool_week_peak_ds          = EXCLUDED.pool_week_peak_ds,
    pool_week_peak_ns          = EXCLUDED.pool_week_peak_ns,
    pool_week_red              = EXCLUDED.pool_week_red,
    pool_today_red             = EXCLUDED.pool_today_red,
    pool_k                     = EXCLUDED.pool_k,
    pool_reliever_demand_frac  = EXCLUDED.pool_reliever_demand_frac,
    pool_member_count          = EXCLUDED.pool_member_count,
    computed_at                = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.compute_demand_snapshot(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO service_role;

DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.compute_demand_snapshot(date)'::regprocedure;
  IF v_src NOT LIKE '%past snapshots are never rewritten%' THEN problems := problems || 'history guard missing'::text; END IF;
  IF v_src NOT LIKE '%pool_reliever_demand_frac%' THEN problems := problems || 'pool columns not written'::text; END IF;
  IF v_src NOT LIKE '%stale_pool_rows%' OR v_src NOT LIKE '%s.pool_detachment_id IS NOT NULL%' OR v_src NOT LIKE '%FROM live_dets l WHERE l.id = s.detachment_id%' THEN problems := problems || 'stale stamped-row cleanup missing'::text; END IF;
  IF v_src NOT LIKE '%unpooled_rows%' OR v_src NOT LIKE '%s.pool_detachment_id <> s.detachment_id OR s.pool_member_count > 1%' OR v_src NOT LIKE '%pool_reliever_demand_frac = NULL%' THEN problems := problems || 'terminated multi-member row un-pooling missing'::text; END IF;
  IF v_src NOT LIKE '%v_overdue_movements%' THEN problems := problems || 'effective-status flip missing'::text; END IF;
  IF position('substring(COALESCE(a.reliever_ratio' IN v_src) = 0 THEN problems := problems || 'pool K parse (parseRelieverRatio mirror) missing'::text; END IF;
  IF v_src NOT LIKE '%), 0))::int AS regular_ds_count%' THEN problems := problems || 'legacy per-shift regular clamp changed'::text; END IF;
  IF v_src NOT LIKE '%dx.red_ds_sun%' THEN problems := problems || 'legacy static reductions changed'::text; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.compute_demand_snapshot(date)'::regprocedure
              AND has_function_privilege('authenticated', oid, 'EXECUTE')) THEN
    problems := problems || 'authenticated must not execute compute_demand_snapshot'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sub_detachments_snapshot postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify$;

-- =====================================================================================================================
-- compute_deployment_stats — history-aware (spec §5.5, §11 "Deployment stats", §12).
--
-- The body below is the live definition from 20260904110000_deployment_stats_event_day_key.sql (still the newest writer;
-- 20260907100000 only restated its grants) COPIED VERBATIM. ONLY the section-2b lacking-relievers CTE changed: it reads
-- the pool columns on STAMPED rows (pool_detachment_id set) and skips stamped sub rows, so a pool counts once, at its
-- main's reporting dimension; LEGACY rows (pool_detachment_id NULL — every day before this migration) keep the old
-- numerator EXACTLY. The nightly rollup rebuilds 120 trailing days (lib/deployment-stats/rollup.ts) and deletes each
-- day's app rows first, so on its first run after apply it re-derives pre-launch history through this definition: the
-- legacy branch must reproduce it to the digit (supabase/tests/sub_detachments_stats_rollback.test.sql runs the OLD
-- function against the NEW one on a legacy-only day and compares every row it writes).
--
-- This definition is KEPT by the coordinated rollback (docs/runbooks/2026-10-12-sub-detachments-rollback.sql): the old
-- definition would rewrite every pooled day with per-detachment arithmetic (two 6-post members, 12 guards at the main,
-- 4:1: 3 -> 1.5). Section 2a (status counts) stays untouched: those sums are pool-invariant.
--
-- proconfig: the live function carries only search_path = public (no plan_cache_mode pin; lint:plan-cache agrees), so
-- that is the one SET restated — CREATE OR REPLACE replaces the whole array.
-- =====================================================================================================================

CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows integer;
BEGIN
  -- Idempotent recompute: only this day's app rows are replaced. Sheet and
  -- manual rows for the same day survive (source is part of the PK).
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  ---------------------------------------------------------------------------
  -- 1. Movement events — counted on the day they HAPPENED (stat_day of
  --    v_deployment_stat_events: effective_date for applied movements,
  --    expected_return + 1 for awol_unverified, the roster sheet's exit date
  --    for sheet-only exits). Until 2026-09-04 this block read
  --    employees_status_audit by changed_at — the day the status was TYPED —
  --    see the header of 20260904110000_deployment_stats_event_day_key.sql.
  --    Emitted only when the day has at least one event, so a day the app
  --    was not recording movements reads as "no data" rather than a wall of
  --    real zeros (the Jul 27 – Aug 12 2026 filing gap is the known case).
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM v_deployment_stat_events WHERE stat_day = p_date) THEN
    -- 1a. Fixed scalar metrics — one count per event of the type, both event
    --     sources. The backout sub-dims need the status left behind, which
    --     only a filed movement carries: a sheet-only backout counts in
    --     'total' and in none of interview/ojt/other (the split can undercount
    --     the total, exactly like the suspension buckets).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH ev AS (
      SELECT movement_type, prior_status, event_source
      FROM v_deployment_stat_events
      WHERE stat_day = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE movement_type = 'resigned')            AS resigned,
        count(*) FILTER (WHERE movement_type = 'dismissed')           AS dismissed,
        count(*) FILTER (WHERE movement_type = 'awol_notice_sent')    AS awol_1st,
        count(*) FILTER (WHERE movement_type = 'awol_permanent')      AS awol_4th,
        count(*) FILTER (WHERE movement_type = 'suspended')           AS suspension,
        count(*) FILTER (WHERE movement_type = 'under_investigation') AS under_inv,
        count(*) FILTER (WHERE movement_type = 'deceased')            AS deceased,
        count(*) FILTER (WHERE movement_type = 'backout'
                           AND prior_status = 'for_interview')       AS bo_interview,
        count(*) FILTER (WHERE movement_type = 'backout'
                           AND prior_status = 'for_ojt')             AS bo_ojt,
        count(*) FILTER (WHERE movement_type = 'backout'
                           AND event_source = 'movement'
                           AND prior_status IS DISTINCT FROM 'for_interview'
                           AND prior_status IS DISTINCT FROM 'for_ojt') AS bo_other,
        count(*) FILTER (WHERE movement_type = 'backout')             AS bo_total
      FROM ev
    )
    SELECT p_date, v.metric_key, v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('resigned',            'total',     c.resigned::numeric),
      ('dismissed',           'total',     c.dismissed::numeric),
      ('awol_notice',         '1st',       c.awol_1st::numeric),
      ('awol_notice',         '4th',       c.awol_4th::numeric),
      ('suspension',          'total',     c.suspension::numeric),
      ('under_investigation', 'total',     c.under_inv::numeric),
      ('deceased',            'total',     c.deceased::numeric),
      ('backout',             'interview', c.bo_interview::numeric),
      ('backout',             'ojt',       c.bo_ojt::numeric),
      ('backout',             'other',     c.bo_other::numeric),
      ('backout',             'total',     c.bo_total::numeric)
    ) AS v(metric_key, dim, value);

    -- 1b. movement_in — one dim per status left behind by a movement INTO
    --     duty (an assignment order or borrowing from a status that was not
    --     on duty; an AO for a guard already on duty is a transfer, not a
    --     movement in). Filed movements only — a sheet-only exit has no
    --     prior status. 'on duty' = ('on_duty','borrowed'), mirroring
    --     EMPLOYEE_ON_DUTY_COUNTED_STATUSES in lib/employee-statuses.ts.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'movement_in',
           CASE WHEN GROUPING(prior_status) = 1 THEN 'total' ELSE prior_status END,
           count(*), 'app'
    FROM v_deployment_stat_events
    WHERE stat_day = p_date
      AND event_source = 'movement'
      AND target_status IN ('on_duty', 'borrowed')
      AND prior_status NOT IN ('on_duty', 'borrowed')
      AND prior_status IS NOT NULL
    GROUP BY GROUPING SETS ((prior_status), ());

    -- 1c. movement_out — one dim per status a movement OUT of duty moved the
    --     guard to (the movement type itself).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'movement_out',
           CASE WHEN GROUPING(target_status) = 1 THEN 'total' ELSE target_status END,
           count(*), 'app'
    FROM v_deployment_stat_events
    WHERE stat_day = p_date
      AND event_source = 'movement'
      AND prior_status IN ('on_duty', 'borrowed')
      AND target_status NOT IN ('on_duty', 'borrowed')
      AND target_status IS NOT NULL
    GROUP BY GROUPING SETS ((target_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1d. Movement-derived dims (PR3) — the desirable/undesirable, may_reapply/
  --     blacklisted and suspension-duration splits, from the movement's own
  --     checkbox / dates, now on the same stat_day as the totals above. Only
  --     answered checkboxes count (NULL = filed before the checkbox existed;
  --     never retro-labelled). Deliberately OUTSIDE the section-1 guard so the
  --     dims never depend on it. Each split is emitted (zeros included)
  --     whenever the day has >= 1 answered row; a day with none emits nothing
  --     (absent = no data, not zero).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH r AS (
    SELECT
      count(*) FILTER (WHERE desirable)     AS des,
      count(*) FILTER (WHERE NOT desirable) AS undes
    FROM v_deployment_stat_events
    WHERE movement_type = 'resigned'
      AND event_source = 'movement'
      AND desirable IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'resigned', v.dim, v.value, 'app'
  FROM r
  CROSS JOIN LATERAL (VALUES
    ('desirable',   r.des::numeric),
    ('undesirable', r.undes::numeric)
  ) AS v(dim, value)
  WHERE r.des + r.undes > 0;

  -- dismissed may_reapply/blacklisted (unticked = blacklisted).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH d AS (
    SELECT
      count(*) FILTER (WHERE may_reapply)     AS reap,
      count(*) FILTER (WHERE NOT may_reapply) AS blk
    FROM v_deployment_stat_events
    WHERE movement_type = 'dismissed'
      AND event_source = 'movement'
      AND may_reapply IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'dismissed', v.dim, v.value, 'app'
  FROM d
  CROSS JOIN LATERAL (VALUES
    ('may_reapply', d.reap::numeric),
    ('blacklisted', d.blk::numeric)
  ) AS v(dim, value)
  WHERE d.reap + d.blk > 0;

  -- suspension duration buckets (inclusive day count).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH s AS (
    SELECT
      count(*) FILTER (WHERE expected_return - effective_date + 1 <= 5)  AS d5,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 6 AND 10)  AS d10,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 11 AND 15) AS d15,
      count(*) FILTER (WHERE expected_return - effective_date + 1 > 15)  AS d_over
    FROM v_deployment_stat_events
    WHERE movement_type = 'suspended'
      AND event_source = 'movement'
      AND expected_return IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'suspension', v.dim, v.value, 'app'
  FROM s
  CROSS JOIN LATERAL (VALUES
    ('5d',       s.d5::numeric),
    ('10d',      s.d10::numeric),
    ('15d',      s.d15::numeric),
    ('over_15d', s.d_over::numeric)
  ) AS v(dim, value)
  WHERE s.d5 + s.d10 + s.d15 + s.d_over > 0;

  ---------------------------------------------------------------------------
  -- 1e. status_change_unfiled — employees.status changes with NO movement
  --     behind them (no guard_movement_reports row reviewed within two
  --     minutes of the flip): the weekly roster reseed and manual profile
  --     edits. They carry no movement date, so they count on the day they
  --     were RECORDED, as their own metric — never as movement_in/out.
  --     Exits among them ARE dated by the sheet and are counted above (source
  --     (B) of v_deployment_stat_events); returns to duty, suspensions and
  --     notices among them appear nowhere else. Guarded like the old audit
  --     block: emitted only when the day has >= 1 audit row.
  ---------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'status_change_unfiled',
           CASE WHEN GROUPING(a.new_status) = 1 THEN 'total' ELSE a.new_status END,
           count(*), 'app'
    FROM employees_status_audit a
    WHERE (a.changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND a.new_status IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM guard_movement_reports m
        WHERE m.guard_id = a.employee_id
          AND m.reviewed_at BETWEEN a.changed_at - interval '2 minutes'
                                AND a.changed_at + interval '2 minutes'
      )
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 2. demand_snapshots — temporary-out mix and lacking relievers.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM demand_snapshots WHERE snapshot_date = p_date) THEN
    -- 2a. temporary_out by status bucket + total.
    --     status_sus_rtb is LEGACY and excluded from every dim incl. total.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH s AS (
      SELECT
        COALESCE(sum(status_trg), 0)        AS trg,
        COALESCE(sum(status_201), 0)        AS s201,
        COALESCE(sum(status_susp), 0)       AS susp,
        COALESCE(sum(status_int), 0)        AS int_,
        COALESCE(sum(status_ojt), 0)        AS ojt,
        COALESCE(sum(status_sl), 0)         AS sl,
        COALESCE(sum(status_el), 0)         AS el,
        COALESCE(sum(status_vl), 0)         AS vl,
        COALESCE(sum(status_rtb), 0)        AS ui,
        COALESCE(sum(status_ptry_mtry), 0)  AS ptry_mtry,
        COALESCE(sum(status_awol), 0)       AS awol,
        COALESCE(sum(status_other), 0)      AS other
      FROM demand_snapshots
      WHERE snapshot_date = p_date
    )
    SELECT p_date, 'temporary_out', v.dim, v.value, 'app'
    FROM s
    CROSS JOIN LATERAL (VALUES
      ('trg',       s.trg::numeric),
      ('201',       s.s201::numeric),
      ('susp',      s.susp::numeric),
      ('int',       s.int_::numeric),
      ('ojt',       s.ojt::numeric),
      ('sl',        s.sl::numeric),
      ('el',        s.el::numeric),
      ('vl',        s.vl::numeric),
      ('ui',        s.ui::numeric),
      ('ptry_mtry', s.ptry_mtry::numeric),
      ('awol',      s.awol::numeric),
      ('other',     s.other::numeric),
      ('total',     (s.trg + s.s201 + s.susp + s.int_ + s.ojt + s.sl + s.el
                     + s.vl + s.ui + s.ptry_mtry + s.awol + s.other)::numeric)
    ) AS v(dim, value);

    -- 2b. lacking_relievers_4_1 / _6_1 per client group + total (fixed 4:1 / 6:1, fractional, 2 dp — sheet
    --     continuity). Sub-detachments spec §5.5: a STAMPED pool counts once, at its main's row and the main's
    --     reporting dimension, on the D5 weekly basis with today's pooled cushion; stamped sub rows are skipped.
    --     LEGACY rows (pool_detachment_id NULL, i.e. every day before 2026-10-12) keep the old numerator EXACTLY —
    --     the nightly rollup rebuilds 120 trailing days (lib/deployment-stats/rollup.ts:47,206) and must not move
    --     pre-launch history. Clamped per pool, then summed.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH g AS (
      SELECT
        client_group_for_detachment(c.name, d.area, d.city, d.name) AS grp,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_4_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 4
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_4_1,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_6_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 6
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_6_1
      FROM demand_snapshots ds
      JOIN detachments d ON d.id = ds.detachment_id
      LEFT JOIN clients c ON c.id = d.client_id
      WHERE ds.snapshot_date = p_date
        AND (ds.pool_detachment_id IS NULL OR ds.pool_detachment_id = ds.detachment_id)
    ), rolled AS (
      SELECT
        CASE WHEN GROUPING(grp) = 1 THEN 'total' ELSE grp END AS dim,
        sum(short_4_1) AS v41,
        sum(short_6_1) AS v61
      FROM g
      GROUP BY GROUPING SETS ((grp), ())
    )
    -- req_reliever_6_1 is a repeating decimal (headcount / 6), so the sums come
    -- back with a 20-digit tail. Round to the sheet's 2dp so the stored value
    -- and every chart tooltip agree.
    SELECT p_date, m.metric_key, rolled.dim, round(m.value, 2), 'app'
    FROM rolled
    CROSS JOIN LATERAL (VALUES
      ('lacking_relievers_4_1', rolled.v41),
      ('lacking_relievers_6_1', rolled.v61)
    ) AS m(metric_key, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 3. awol_cases — daily STOCK of open cases by notice sequence.
  --    ⚠️ current_notice_sequence is the case's CURRENT sequence, not its
  --    sequence as of p_date (awol_notices, which would carry date_sent, is
  --    empty). Historical days therefore show today's sequence mix; the count
  --    of open cases per day is exact, the by-sequence split is approximate.
  ---------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'awol_cases_open_by_seq',
           CASE WHEN GROUPING(current_notice_sequence) = 1
                THEN 'total'
                ELSE COALESCE(current_notice_sequence, 0)::text END,
           count(*), 'app'
    FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
      AND (closed_at IS NULL
           OR (closed_at AT TIME ZONE 'Asia/Manila')::date > p_date)
    GROUP BY GROUPING SETS ((current_notice_sequence), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 4. guard_balance — straight copies of the existing KPI snapshots so the
  --    Statistics page never has to fan out to a second table.
  --    kpi_daily_snapshots.value is nullable and IS null on some early days
  --    (e.g. idof_deployed on 2026-04-11); a null would violate the stats
  --    table's NOT NULL, so those days are simply absent from the series.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'guard_balance',
         CASE k.kpi_key
           WHEN 'active_workforce_count' THEN 'active_workforce'
           WHEN 'idof_deployed_total'    THEN 'idof_deployed'
           WHEN 'idof_authorized_total'  THEN 'idof_authorized'
         END,
         k.value, 'app'
  FROM kpi_daily_snapshots k
  WHERE k.day = p_date
    AND k.value IS NOT NULL
    AND k.kpi_key IN ('active_workforce_count', 'idof_deployed_total',
                      'idof_authorized_total');

  ---------------------------------------------------------------------------
  -- 5. beyond_12h — TWO independent partitions of the same day's extensions:
  --    relief proxy (client_request | hazard) and hour bucket (le4h | gt4h).
  --    Do not add dims across the two partitions; 'total' is the day's count.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM duty_extensions WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH e AS (
      SELECT relief_arrived, extension_hours
      FROM duty_extensions
      WHERE work_date = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE relief_arrived IS TRUE)      AS client_request,
        count(*) FILTER (WHERE relief_arrived IS NOT TRUE)  AS hazard,
        count(*) FILTER (WHERE extension_hours <= 4)        AS le4h,
        count(*) FILTER (WHERE extension_hours > 4)         AS gt4h,
        count(*)                                            AS total
      FROM e
    )
    SELECT p_date, 'beyond_12h', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('client_request', c.client_request::numeric),
      ('hazard',         c.hazard::numeric),
      ('le4h',           c.le4h::numeric),
      ('gt4h',           c.gt4h::numeric),
      ('total',          c.total::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 6. unmanned_post — ⚠️ unmanned_post_reviews rows are LAZY (they exist only
  --    where a review was filed), so these are FILED REVIEWS, an undercount of
  --    true unmanned posts. Labelled as such on the page.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM unmanned_post_reviews WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH c AS (
      SELECT
        count(*) FILTER (WHERE COALESCE(actual_count, 0) = 0) AS total_post,
        count(*) FILTER (WHERE actual_count > 0
                           AND actual_count < expected_count) AS partial,
        count(*)                                              AS filed
      FROM unmanned_post_reviews
      WHERE work_date = p_date
    )
    SELECT p_date, 'unmanned_post', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('total_post', c.total_post::numeric),
      ('partial',    c.partial::numeric),
      ('filed',      c.filed::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 7. biometric_violation — dims by violation_type. ⚠️ one import only.
  --    Guarded: an empty GROUPING SETS still yields the ()-row, which would
  --    write a phantom total=0 on every day the pipeline never covered.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM biometric_violations WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'biometric_violation',
           CASE WHEN GROUPING(violation_type) = 1
                THEN 'total' ELSE violation_type END,
           count(*), 'app'
    FROM biometric_violations
    WHERE work_date = p_date
      AND violation_type IS NOT NULL
    GROUP BY GROUPING SETS ((violation_type), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 8. warning — employee_offenses kind='warning'. Currently always 0 rows;
  --    kept so the metric starts populating the day warnings get recorded.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'warning', 'total', count(*), 'app'
  FROM employee_offenses
  WHERE date_reported = p_date
    AND kind = 'warning'
  HAVING count(*) > 0;

  ---------------------------------------------------------------------------
  -- 9. accessibility_filed — app-era proxy for the sheet's A–F categories
  --    (no A–F vocabulary exists app-side; travel time is free text).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'accessibility_filed', '', count(*), 'app'
  FROM accessibility_reports
  WHERE (submitted_at AT TIME ZONE 'Asia/Manila')::date = p_date
  HAVING count(*) > 0;

  ---------------------------------------------------------------------------
  -- 10. gds_without_dayoff_4_1 — see compute_gds_without_dayoff (bounded
  --     streaks, deliberate lower bound since 20260817170000).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'gds_without_dayoff_4_1', '',
         compute_gds_without_dayoff(p_date), 'app'
  WHERE EXISTS (
    SELECT 1 FROM v_dtr_consecutive_streaks WHERE work_date = p_date
  );

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.compute_deployment_stats(date) IS
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Movement metrics count events on the day they happened (v_deployment_stat_events.stat_day — effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded. Also emits the movement-derived dims: resigned desirable/undesirable, dismissed may_reapply/blacklisted (answered checkboxes only) and suspension 5d/10d/15d/over_15d. Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';


REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

DO $verify_stats$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_src text;
  v_cfg text[];
BEGIN
  SELECT prosrc, proconfig INTO v_src, v_cfg FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure;
  IF position('ds.pool_detachment_id = ds.detachment_id' IN v_src) = 0 THEN problems := problems || 'pool branch (stamped main rows only) missing'::text; END IF;
  IF position('ds.pool_week_peak_ds' IN v_src) = 0 THEN problems := problems || 'pooled weekly numerator missing'::text; END IF;
  IF position('GREATEST(0, COALESCE(ds.req_reliever_4_1, 0) - COALESCE(ds.actual_reliever, 0))' IN v_src) = 0 THEN problems := problems || 'legacy 4:1 numerator changed'::text; END IF;
  IF position('GREATEST(0, COALESCE(ds.req_reliever_6_1, 0) - COALESCE(ds.actual_reliever, 0))' IN v_src) = 0 THEN problems := problems || 'legacy 6:1 numerator changed'::text; END IF;
  IF position('v_deployment_stat_events' IN v_src) = 0 THEN problems := problems || 'event-day key (section 1) missing'::text; END IF;
  IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public']) THEN problems := problems || 'search_path = public not pinned'::text; END IF;
  IF has_function_privilege('anon', 'public.compute_deployment_stats(date)'::regprocedure, 'EXECUTE') THEN
    problems := problems || 'anon must not execute compute_deployment_stats'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public.compute_deployment_stats(date)'::regprocedure, 'EXECUTE') THEN
    problems := problems || 'authenticated must not execute compute_deployment_stats'::text;
  END IF;
  IF NOT has_function_privilege('service_role', 'public.compute_deployment_stats(date)'::regprocedure, 'EXECUTE') THEN
    problems := problems || 'service_role lost EXECUTE on compute_deployment_stats'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sub_detachments_snapshot (deployment stats) postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_stats$;
