-- 20261222100200_saved_count_standin_sql.sql
-- The per-store guard-count rule (CLAUDE.md invariant #3, #2333) in SQL: a saved-count STAND-IN for the two functions that still read IDOF lines only
-- (closes the SQL half of #2336; the start-date bound is #2386). An ACTIVE store (operational | single_post) that no PERMANENT idof_entries row covers
-- and whose saved ds_count + ns_count > 0 gets one inline permanent `increase` line (14 counts = ds_count / ns_count, no end date, start_date = the
-- store's start_date, NULL = unbounded via the finite sentinel DATE '0001-01-01'), so saved count + live temporary delta, clamped per shift, decides.
-- A covered store (stale saved count ignored), a terminated store and a 0/0 store get no stand-in. SQL mirror of countLedgerForStore
-- (app/dashboard/admin/master-lists/stores/duty-utils.ts); parity: lib/demand/__fixtures__/pool-fixtures.json through lib/demand/pool-inputs.ts and
-- supabase/tests/sub_detachments_parity.test.sql (generated), plus supabase/tests/authorized_guards_saved_count.test.sql.
--
-- NO new helper function (nothing nested to grant): the stand-in is an INLINE CTE, saved_count_standin_rows, in each function. The two copies are
-- kept IDENTICAL (the postcondition compares them): edit both or neither.
--
-- 1. compute_demand_snapshot(date): body copied verbatim from 20261012120100_sub_detachments_snapshot.sql (the latest definition on this branch;
--    no later migration restates it). Changed: active_dets admits a store with a stand-in in BOTH branches (directly, and through the member-derived
--    pool_map branch, so an empty main whose only demand is a saved-count sub is admitted); pool_today and pool_week_dow read idof_entries UNION ALL
--    the stand-in rows. A stand-in is admitted when it starts on or before p_date + 6 (the 7 days the week arrays read); its figures count from its
--    start_date like any line's, so a store starting inside that window gets a row of zeros until then, as a real future-dated line does. Legacy
--    columns keep their legacy formula (req_reg / augments / reductions / actual still read idof_entries and detachments.red_* only).
--    The stand-in is read only through live_dets / pool_map, so a terminated or ended store never counts. (An active store cannot carry an
--    end_date: detachments_active_has_no_end_date.) SECURITY DEFINER and search_path = public carried; REVOKE / GRANT restated.
-- 2. authorized_guards_on_date(uuid, date): body copied from 20260924150000_authorized_guards_effective.sql (the latest definition). SECURITY INVOKER,
--    LANGUAGE sql STABLE, SET search_path = public, extensions, pg_temp, EXECUTE for authenticated + service_role: unchanged. The stand-in reads
--    detachments under the CALLER's RLS: a caller who cannot see the store gets NULL, as with its IDOF rows today. Still NULL when nothing authorizes
--    the day (0/0, before the start date, terminated).
-- 3. Stored DTR flags (flag_type is persisted and only recomputed when a DTR row of that store-date is written) are refreshed for the stand-in stores
--    only, the same way 20260924150000 section 4 did it: work dates since the FIXED date 2026-07-01 (a from-zero replay finds no rows), selected by
--    STORED state against the new verdict, via recompute_dtr_flags. The NOTICE reports how many store-dates changed.
-- Recovery: re-applying the previous function bodies restores the functions only; snapshot rows, unmanned gap rows and the DTR flags the refresh
-- rewrote stay as written (re-running the same refresh after a revert puts the flags back).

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
  saved_count_standin_rows AS (
    -- The per-store guard-count rule (CLAUDE.md invariant #3), SQL mirror of countLedgerForStore: ONE permanent `increase` line per ACTIVE store that no
    -- PERMANENT idof_entries row covers (any of its 14 counts > 0, any dates), carrying the saved ds_count / ns_count on every weekday, no end date.
    -- start_date = the store's own start_date (#2386); NULL = unbounded, as a finite sentinel that every `start_date <= <date>` test accepts.
    -- This block is IDENTICAL in compute_demand_snapshot and authorized_guards_on_date (the postcondition below compares the two).
    SELECT d.id AS detachment_id,
           'permanent'::text AS post_type,
           'increase'::text AS request_type,
           COALESCE(d.start_date, DATE '0001-01-01') AS start_date,
           NULL::date AS end_date,
           COALESCE(d.ds_count, 0) AS sun_ds_count,
           COALESCE(d.ds_count, 0) AS mon_ds_count,
           COALESCE(d.ds_count, 0) AS tue_ds_count,
           COALESCE(d.ds_count, 0) AS wed_ds_count,
           COALESCE(d.ds_count, 0) AS thu_ds_count,
           COALESCE(d.ds_count, 0) AS fri_ds_count,
           COALESCE(d.ds_count, 0) AS sat_ds_count,
           COALESCE(d.ns_count, 0) AS sun_ns_count,
           COALESCE(d.ns_count, 0) AS mon_ns_count,
           COALESCE(d.ns_count, 0) AS tue_ns_count,
           COALESCE(d.ns_count, 0) AS wed_ns_count,
           COALESCE(d.ns_count, 0) AS thu_ns_count,
           COALESCE(d.ns_count, 0) AS fri_ns_count,
           COALESCE(d.ns_count, 0) AS sat_ns_count
    FROM public.detachments d
    WHERE d.status IN ('operational', 'single_post')
      AND COALESCE(d.ds_count, 0) + COALESCE(d.ns_count, 0) > 0
      AND NOT EXISTS (
        SELECT 1 FROM public.idof_entries c
         WHERE c.detachment_id = d.id AND c.post_type = 'permanent'
           AND GREATEST(c.sun_ds_count, c.mon_ds_count, c.tue_ds_count, c.wed_ds_count, c.thu_ds_count, c.fri_ds_count, c.sat_ds_count, c.sun_ns_count, c.mon_ns_count, c.tue_ns_count, c.wed_ns_count, c.thu_ns_count, c.fri_ns_count, c.sat_ns_count) > 0)
    -- /saved_count_standin_rows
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
    -- A saved-count stand-in admits its store in BOTH branches (Codex P1-4), like a real IDOF line would: directly, and through the pool-derived
    -- branch (an empty main whose only demand is a saved-count sub). It is admitted when it starts on or before p_date + 6 (the 7 days of the week
    -- arrays below): a store that starts later has no row yet; one that starts inside the window gets a row like a real permanent line with that start.
    WHERE EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = d.id)
       OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = d.id)
       OR EXISTS (SELECT 1 FROM saved_count_standin_rows sc WHERE sc.detachment_id = d.id AND sc.start_date <= p_date + 6)
       OR EXISTS (
            SELECT 1 FROM pool_map pm
             WHERE pm.pool_id = d.id
               AND (EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = pm.detachment_id)
                 OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = pm.detachment_id)
                 OR EXISTS (SELECT 1 FROM saved_count_standin_rows sc WHERE sc.detachment_id = pm.detachment_id AND sc.start_date <= p_date + 6)))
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
      FROM (
        SELECT i.detachment_id, i.post_type, i.request_type, i.start_date, i.end_date, i.sun_ds_count, i.mon_ds_count, i.tue_ds_count, i.wed_ds_count, i.thu_ds_count, i.fri_ds_count, i.sat_ds_count, i.sun_ns_count, i.mon_ns_count, i.tue_ns_count, i.wed_ns_count, i.thu_ns_count, i.fri_ns_count, i.sat_ns_count FROM public.idof_entries i WHERE i.detachment_id = pmb.detachment_id
        UNION ALL
        SELECT x.detachment_id, x.post_type, x.request_type, x.start_date, x.end_date, x.sun_ds_count, x.mon_ds_count, x.tue_ds_count, x.wed_ds_count, x.thu_ds_count, x.fri_ds_count, x.sat_ds_count, x.sun_ns_count, x.mon_ns_count, x.tue_ns_count, x.wed_ns_count, x.thu_ns_count, x.fri_ns_count, x.sat_ns_count FROM saved_count_standin_rows x WHERE x.detachment_id = pmb.detachment_id
      ) e
      WHERE (e.start_date IS NULL OR e.start_date <= p_date)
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
    LEFT JOIN (
      SELECT i.detachment_id, i.post_type, i.request_type, i.start_date, i.end_date, i.sun_ds_count, i.mon_ds_count, i.tue_ds_count, i.wed_ds_count, i.thu_ds_count, i.fri_ds_count, i.sat_ds_count, i.sun_ns_count, i.mon_ns_count, i.tue_ns_count, i.wed_ns_count, i.thu_ns_count, i.fri_ns_count, i.sat_ns_count FROM public.idof_entries i
      UNION ALL
      SELECT x.detachment_id, x.post_type, x.request_type, x.start_date, x.end_date, x.sun_ds_count, x.mon_ds_count, x.tue_ds_count, x.wed_ds_count, x.thu_ds_count, x.fri_ds_count, x.sat_ds_count, x.sun_ns_count, x.mon_ns_count, x.tue_ns_count, x.wed_ns_count, x.thu_ns_count, x.fri_ns_count, x.sat_ns_count FROM saved_count_standin_rows x
    ) e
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

CREATE OR REPLACE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  WITH saved_count_standin_rows AS (
    -- The per-store guard-count rule (CLAUDE.md invariant #3), SQL mirror of countLedgerForStore: ONE permanent `increase` line per ACTIVE store that no
    -- PERMANENT idof_entries row covers (any of its 14 counts > 0, any dates), carrying the saved ds_count / ns_count on every weekday, no end date.
    -- start_date = the store's own start_date (#2386); NULL = unbounded, as a finite sentinel that every `start_date <= <date>` test accepts.
    -- This block is IDENTICAL in compute_demand_snapshot and authorized_guards_on_date (the postcondition below compares the two).
    SELECT d.id AS detachment_id,
           'permanent'::text AS post_type,
           'increase'::text AS request_type,
           COALESCE(d.start_date, DATE '0001-01-01') AS start_date,
           NULL::date AS end_date,
           COALESCE(d.ds_count, 0) AS sun_ds_count,
           COALESCE(d.ds_count, 0) AS mon_ds_count,
           COALESCE(d.ds_count, 0) AS tue_ds_count,
           COALESCE(d.ds_count, 0) AS wed_ds_count,
           COALESCE(d.ds_count, 0) AS thu_ds_count,
           COALESCE(d.ds_count, 0) AS fri_ds_count,
           COALESCE(d.ds_count, 0) AS sat_ds_count,
           COALESCE(d.ns_count, 0) AS sun_ns_count,
           COALESCE(d.ns_count, 0) AS mon_ns_count,
           COALESCE(d.ns_count, 0) AS tue_ns_count,
           COALESCE(d.ns_count, 0) AS wed_ns_count,
           COALESCE(d.ns_count, 0) AS thu_ns_count,
           COALESCE(d.ns_count, 0) AS fri_ns_count,
           COALESCE(d.ns_count, 0) AS sat_ns_count
    FROM public.detachments d
    WHERE d.status IN ('operational', 'single_post')
      AND COALESCE(d.ds_count, 0) + COALESCE(d.ns_count, 0) > 0
      AND NOT EXISTS (
        SELECT 1 FROM public.idof_entries c
         WHERE c.detachment_id = d.id AND c.post_type = 'permanent'
           AND GREATEST(c.sun_ds_count, c.mon_ds_count, c.tue_ds_count, c.wed_ds_count, c.thu_ds_count, c.fri_ds_count, c.sat_ds_count, c.sun_ns_count, c.mon_ns_count, c.tue_ns_count, c.wed_ns_count, c.thu_ns_count, c.fri_ns_count, c.sat_ns_count) > 0)
    -- /saved_count_standin_rows
  ),
  s AS (
    SELECT
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
         WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
         WHEN 6 THEN e.sat_ds_count END)
    ) FILTER (WHERE e.post_type IN ('permanent')), 0) AS perm_ds,
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
         WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
         WHEN 6 THEN e.sat_ns_count END)
    ) FILTER (WHERE e.post_type IN ('permanent')), 0) AS perm_ns,
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
         WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
         WHEN 6 THEN e.sat_ds_count END)
    ) FILTER (WHERE e.post_type IN ('permanent', 'temporary')), 0) AS eff_ds,
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
         WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
         WHEN 6 THEN e.sat_ns_count END)
    ) FILTER (WHERE e.post_type IN ('permanent', 'temporary')), 0) AS eff_ns
    FROM (
      SELECT i.detachment_id, i.post_type, i.request_type, i.start_date, i.end_date, i.sun_ds_count, i.mon_ds_count, i.tue_ds_count, i.wed_ds_count, i.thu_ds_count, i.fri_ds_count, i.sat_ds_count, i.sun_ns_count, i.mon_ns_count, i.tue_ns_count, i.wed_ns_count, i.thu_ns_count, i.fri_ns_count, i.sat_ns_count FROM public.idof_entries i WHERE i.detachment_id = p_detachment_id
      UNION ALL
      SELECT x.detachment_id, x.post_type, x.request_type, x.start_date, x.end_date, x.sun_ds_count, x.mon_ds_count, x.tue_ds_count, x.wed_ds_count, x.thu_ds_count, x.fri_ds_count, x.sat_ds_count, x.sun_ns_count, x.mon_ns_count, x.tue_ns_count, x.wed_ns_count, x.thu_ns_count, x.fri_ns_count, x.sat_ns_count FROM saved_count_standin_rows x WHERE x.detachment_id = p_detachment_id
    ) e
    WHERE e.post_type IN ('permanent', 'temporary')
      AND (e.start_date IS NULL OR e.start_date <= p_work_date)
      AND (e.end_date   IS NULL OR e.end_date   >= p_work_date)
  )
  SELECT CASE
    WHEN GREATEST(0, s.perm_ds) + GREATEST(0, s.perm_ns) = 0
     AND GREATEST(0, s.eff_ds)  + GREATEST(0, s.eff_ns)  = 0 THEN NULL
    ELSE (GREATEST(0, s.eff_ds) + GREATEST(0, s.eff_ns))::int
  END
  FROM s;
$function$;

REVOKE EXECUTE ON FUNCTION public.authorized_guards_on_date(uuid, date) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.authorized_guards_on_date(uuid, date) TO authenticated, service_role;

-- ── Refresh stored duplicate_soundoff flags of the stand-in stores (see header, 3) ─────────────────────────────────────────────
DO $refresh$
DECLARE
  r record;
  v_n int := 0;
BEGIN
  FOR r IN
    WITH
    saved_count_standin_rows AS (
    -- The per-store guard-count rule (CLAUDE.md invariant #3), SQL mirror of countLedgerForStore: ONE permanent `increase` line per ACTIVE store that no
    -- PERMANENT idof_entries row covers (any of its 14 counts > 0, any dates), carrying the saved ds_count / ns_count on every weekday, no end date.
    -- start_date = the store's own start_date (#2386); NULL = unbounded, as a finite sentinel that every `start_date <= <date>` test accepts.
    -- This block is IDENTICAL in compute_demand_snapshot and authorized_guards_on_date (the postcondition below compares the two).
    SELECT d.id AS detachment_id,
           'permanent'::text AS post_type,
           'increase'::text AS request_type,
           COALESCE(d.start_date, DATE '0001-01-01') AS start_date,
           NULL::date AS end_date,
           COALESCE(d.ds_count, 0) AS sun_ds_count,
           COALESCE(d.ds_count, 0) AS mon_ds_count,
           COALESCE(d.ds_count, 0) AS tue_ds_count,
           COALESCE(d.ds_count, 0) AS wed_ds_count,
           COALESCE(d.ds_count, 0) AS thu_ds_count,
           COALESCE(d.ds_count, 0) AS fri_ds_count,
           COALESCE(d.ds_count, 0) AS sat_ds_count,
           COALESCE(d.ns_count, 0) AS sun_ns_count,
           COALESCE(d.ns_count, 0) AS mon_ns_count,
           COALESCE(d.ns_count, 0) AS tue_ns_count,
           COALESCE(d.ns_count, 0) AS wed_ns_count,
           COALESCE(d.ns_count, 0) AS thu_ns_count,
           COALESCE(d.ns_count, 0) AS fri_ns_count,
           COALESCE(d.ns_count, 0) AS sat_ns_count
    FROM public.detachments d
    WHERE d.status IN ('operational', 'single_post')
      AND COALESCE(d.ds_count, 0) + COALESCE(d.ns_count, 0) > 0
      AND NOT EXISTS (
        SELECT 1 FROM public.idof_entries c
         WHERE c.detachment_id = d.id AND c.post_type = 'permanent'
           AND GREATEST(c.sun_ds_count, c.mon_ds_count, c.tue_ds_count, c.wed_ds_count, c.thu_ds_count, c.fri_ds_count, c.sat_ds_count, c.sun_ns_count, c.mon_ns_count, c.tue_ns_count, c.wed_ns_count, c.thu_ns_count, c.fri_ns_count, c.sat_ns_count) > 0)
    -- /saved_count_standin_rows
  ),
    dd AS (
      SELECT t.detachment_id, t.work_date,
             count(*) FILTER (WHERE t.status = 'present') AS present,
             count(*) FILTER (WHERE t.status = 'present' AND t.flag_type = 'duplicate_soundoff') AS present_dup
        FROM public.dtr_entries t
       WHERE t.work_date >= DATE '2026-07-01'
         AND t.detachment_id IN (SELECT detachment_id FROM saved_count_standin_rows)
       GROUP BY t.detachment_id, t.work_date
    ), v AS (
      SELECT dd.*, public.authorized_guards_on_date(dd.detachment_id, dd.work_date) AS new_auth
        FROM dd
    )
    SELECT detachment_id, work_date FROM v
     WHERE ((new_auth IS NOT NULL AND present > new_auth) AND present_dup < present)
        OR (NOT (new_auth IS NOT NULL AND present > new_auth) AND present_dup > 0)
  LOOP
    PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date);
    v_n := v_n + 1;
  END LOOP;
  RAISE NOTICE '20261222100200: refreshed duplicate_soundoff flags on % saved-count store-date(s)', v_n;
END
$refresh$;

-- ── Postcondition (accumulate, raise once) ──────────────────────────────────────────────────────────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_snap text;
  v_auth text;
  v_snap_cfg text[];
  v_auth_cfg text[];
  v_cte_snap text;
  v_cte_auth text;
BEGIN
  SELECT prosrc, proconfig INTO v_snap, v_snap_cfg FROM pg_proc WHERE oid = 'public.compute_demand_snapshot(date)'::regprocedure;
  SELECT prosrc, proconfig INTO v_auth, v_auth_cfg FROM pg_proc WHERE oid = 'public.authorized_guards_on_date(uuid, date)'::regprocedure;

  -- the stand-in is in both functions, and the two copies are identical
  IF v_snap NOT LIKE '%saved_count_standin_rows%' THEN problems := problems || 'compute_demand_snapshot has no saved-count stand-in'::text; END IF;
  IF v_auth NOT LIKE '%saved_count_standin_rows%' THEN problems := problems || 'authorized_guards_on_date has no saved-count stand-in'::text; END IF;
  v_cte_snap := substring(v_snap from 'saved_count_standin_rows AS \(.*?-- /saved_count_standin_rows');
  v_cte_auth := substring(v_auth from 'saved_count_standin_rows AS \(.*?-- /saved_count_standin_rows');
  IF v_cte_snap IS NULL OR v_cte_auth IS NULL OR v_cte_snap <> v_cte_auth THEN
    problems := problems || 'the two saved_count_standin_rows copies differ or are missing'::text;
  END IF;
  IF v_snap NOT LIKE '%DATE ''0001-01-01''%' THEN problems := problems || 'the stand-in lost its NULL-start sentinel'::text; END IF;
  IF v_snap NOT LIKE '%sc.start_date <= p_date + 6%' THEN problems := problems || 'active_dets lost the stand-in start bound'::text; END IF;
  IF (length(v_snap) - length(replace(v_snap, 'saved_count_standin_rows sc WHERE sc.detachment_id', ''))) = 0 THEN
    problems := problems || 'active_dets does not admit a stand-in'::text;
  END IF;

  -- compute_demand_snapshot: the rest is the 20261012120100 body
  IF v_snap NOT LIKE '%past snapshots are never rewritten%' THEN problems := problems || 'history guard missing'::text; END IF;
  IF v_snap NOT LIKE '%pool_reliever_demand_frac%' THEN problems := problems || 'pool columns not written'::text; END IF;
  IF v_snap NOT LIKE '%stale_pool_rows%' OR v_snap NOT LIKE '%unpooled_rows%' THEN problems := problems || 'stale / un-pooled row cleanup missing'::text; END IF;
  IF v_snap NOT LIKE '%), 0))::int AS regular_ds_count%' THEN problems := problems || 'legacy per-shift regular clamp changed'::text; END IF;
  IF v_snap NOT LIKE '%dx.red_ds_sun%' THEN problems := problems || 'legacy static reductions changed'::text; END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.compute_demand_snapshot(date)'::regprocedure) THEN
    problems := problems || 'compute_demand_snapshot is no longer SECURITY DEFINER'::text;
  END IF;
  IF NOT (coalesce(v_snap_cfg, ARRAY[]::text[]) @> ARRAY['search_path=public']) THEN
    problems := problems || format('compute_demand_snapshot lost its search_path pin: %s', v_snap_cfg::text);
  END IF;
  IF has_function_privilege('anon', 'public.compute_demand_snapshot(date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.compute_demand_snapshot(date)', 'EXECUTE') THEN
    problems := problems || 'anon or authenticated can EXECUTE compute_demand_snapshot'::text;
  END IF;
  IF NOT has_function_privilege('service_role', 'public.compute_demand_snapshot(date)', 'EXECUTE') THEN
    problems := problems || 'service_role cannot EXECUTE compute_demand_snapshot'::text;
  END IF;

  -- authorized_guards_on_date: the 20260924150000 contract
  IF v_auth NOT LIKE '%GREATEST(0, s.eff_ds) + GREATEST(0, s.eff_ns)%' THEN problems := problems || 'authorized_guards_on_date does not clamp per shift'::text; END IF;
  IF v_auth NOT LIKE '%post_type IN (''permanent'', ''temporary'')%' THEN problems := problems || 'authorized_guards_on_date does not net temporary lines'::text; END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.authorized_guards_on_date(uuid, date)'::regprocedure) THEN
    problems := problems || 'authorized_guards_on_date became SECURITY DEFINER (it must stay INVOKER)'::text;
  END IF;
  IF NOT (coalesce(v_auth_cfg, ARRAY[]::text[]) @> ARRAY['search_path=public, extensions, pg_temp']) THEN
    problems := problems || format('authorized_guards_on_date lost its search_path pin: %s', v_auth_cfg::text);
  END IF;
  IF has_function_privilege('anon', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE') THEN
    problems := problems || 'anon can EXECUTE authorized_guards_on_date'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE') THEN
    problems := problems || 'authenticated or service_role cannot EXECUTE authorized_guards_on_date'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20261222100200: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
