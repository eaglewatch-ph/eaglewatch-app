-- supabase/migrations/20270130100000_demand_snapshot_pool_member_ids.sql
-- EW #3418 + #3054 (1/2): demand_snapshots.pool_member_ids, the exact member list of a stamped pool.
-- Why: lib/demand/totals.ts poolSplitFor shows the per-site split of a pooled row only when the main row's pool_member_count equals 1 + the sub rows stamped to it. compute_demand_snapshot
-- counts pool_member_count over EVERY live sub of an active main but writes rows only for the detachments in active_dets, so a live sub with no IDOF line, no employee and no saved-count
-- stand-in is counted and never written: on prod the split of 3 pools is hidden every day (#3418). A COUNT also cannot tell WHICH sites are members, which is what kept #3054 (merge_detachment)
-- open for six review rounds: a restamped foreign sub with equal staffing passed the count check.
-- What changes: ONE new nullable column, demand_snapshots.pool_member_ids uuid[], written on a pool MAIN row only (pool_detachment_id = detachment_id): the sorted ids of EVERY live pool member
-- on that date (the main included; the set pool_member_count counts, so the count equals the list's length; a listed member without a row reads as 0 posts). compute_demand_snapshot stamps it on insert and on conflict, and unpooled_rows clears it with the other pool columns. pool_member_count keeps its meaning
-- (every live member; the labels that use it are untouched). Everything else in the function is the body of 20261222100200 verbatim; signature, SECURITY DEFINER, search_path = public and the ACL are unchanged.
-- Old rows keep a NULL list (readers fall back to the count check); backfilling past days is a separate, owner-approved repair, not part of this file.
-- Additive and backward compatible: old code ignores the column. The only reader (the demand chart, which selects every column) falls back to the count check while a row has no list.
-- (R2-B4) the function also takes the advisory key it shares with merge_detachment as its first statement.
-- (R5-B1) a second column, pool_split_unknown boolean NOT NULL DEFAULT false: merge_detachment sets it on the pool mains a cross-pool merge involves (the list and the count keep saying which sites were counted); readers show no split for a flagged row. This function writes false for every row it writes and un-pooling resets it with the other pool columns.
-- Rollback: re-run the compute_demand_snapshot section of 20261222100200 (create or replace); the column can stay (nothing else reads it).

do $pre_snapshot$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.compute_demand_snapshot(date)'::regprocedure) is distinct from '071cf5c2fab764f2693d8ea82021e3d6' then
    raise exception 'public.compute_demand_snapshot(date) is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_snapshot$;

alter table public.demand_snapshots add column if not exists pool_member_ids uuid[] null;
alter table public.demand_snapshots add column if not exists pool_split_unknown boolean not null default false;
comment on column public.demand_snapshots.pool_split_unknown is
  'True on a pool MAIN row when a merge_detachment moved sites between pools, so the day''s figures can no longer be split per site (the readers show no split); pool_member_ids keeps naming the sites pool_member_count counted. Only merge_detachment sets it, and nothing sets it back except a fresh compute_demand_snapshot of the row.';
comment on column public.demand_snapshots.pool_member_ids is
  'Sorted ids of every live pool member on this date (the main included), the set pool_member_count counts. Set on a pool MAIN row only (pool_detachment_id = detachment_id), NULL elsewhere and on rows written before 2027-01-30. A listed member with no row of its own (an empty live sub) reads as 0 posts.';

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
  v_main_office uuid;
BEGIN
  -- (R2-B4) ONE advisory key, the same in merge_detachment (20270130100100), taken before this function reads anything: a refresh and a merge never interleave, so a refresh never
  -- writes a member list from the hierarchy as it stood before a merge that commits meanwhile, and a merge never reads rows a refresh is about to rewrite. Transaction-scoped and re-entrant
  -- (a second call in the same transaction takes it again at no cost). Callers: the 23:55 PHT cron and the manual refresh action, one call per transaction; a merge holds the key for its whole run
  -- (its own lock_timeout of 15s bounds only the merge's wait, a refresh waits as long as the merge runs).
  PERFORM pg_advisory_xact_lock(hashtextextended('demand_snapshot_vs_merge_detachment', 0));
  -- (R3-B2) the guard merge_detachment has: a repeatable-read or serializable caller keeps the snapshot it took before it waited for the key above, so it could write a member list from the hierarchy as it stood before a merge that committed meanwhile.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Run the refresh on its own, not inside a repeatable-read or serializable transaction.' USING ERRCODE = 'P0001';
  END IF;
  v_main_office := (SELECT id FROM public.detachments WHERE is_main_office LIMIT 1);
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
      (SELECT COUNT(*) FROM pool_members x WHERE x.pool_id = a.id)::int AS member_count,
      -- (#3418) the SAME set pool_member_count above counts (every live pool member, the main included), sorted: cardinality(list) = count on every row this writes. A live sub with no IDOF line,
      -- no employee and no saved-count stand-in is listed but gets no row (it reads as 0 posts); lib/demand/totals.ts poolSplitFor checks the rows against the list
      (SELECT array_agg(x.detachment_id ORDER BY x.detachment_id) FROM pool_members x
        WHERE x.pool_id = a.id)::uuid[] AS member_ids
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
        pool_member_count         = NULL,
        pool_member_ids           = NULL,
        pool_split_unknown        = false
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
    pool_member_count, pool_member_ids, pool_split_unknown,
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
    pr.member_count, pr.member_ids, false,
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
    pool_member_ids            = EXCLUDED.pool_member_ids,
    pool_split_unknown         = EXCLUDED.pool_split_unknown,
    computed_at                = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

-- SECURITY DEFINER: closed to every session role, open to service_role only (the ACL 20260925090000 / 20261012120100 / 20261222100200 left it with)
REVOKE EXECUTE ON FUNCTION public.compute_demand_snapshot(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO service_role;

do $post_snapshot$
begin
  if has_function_privilege('authenticated', 'public.compute_demand_snapshot(date)', 'EXECUTE') or has_function_privilege('anon', 'public.compute_demand_snapshot(date)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.compute_demand_snapshot(date)', 'EXECUTE') then
    raise exception 'compute_demand_snapshot lost its service_role-only grant';
  end if;
  if not (select p.prosecdef from pg_proc p where p.oid = 'public.compute_demand_snapshot(date)'::regprocedure)
     or (select p.proconfig @> array['search_path=public'] from pg_proc p where p.oid = 'public.compute_demand_snapshot(date)'::regprocedure) is not true then
    raise exception 'compute_demand_snapshot lost SECURITY DEFINER or its search_path';
  end if;
  if (select p.prosrc not like '%demand_snapshot_vs_merge_detachment%' or p.prosrc not like '%pool_member_ids           = NULL%' or p.prosrc not like '%pool_split_unknown         = EXCLUDED.pool_split_unknown%' or p.prosrc not like '%pr.member_count, pr.member_ids%' or p.prosrc not like '%pool_member_ids            = EXCLUDED.pool_member_ids%'
        from pg_proc p where p.oid = 'public.compute_demand_snapshot(date)'::regprocedure) then
    raise exception 'compute_demand_snapshot is not the pool_member_ids body';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'demand_snapshots' and column_name = 'pool_member_ids' and udt_name = '_uuid') then
    raise exception 'demand_snapshots.pool_member_ids is missing or not uuid[]';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'demand_snapshots' and column_name = 'pool_split_unknown' and udt_name = 'bool' and is_nullable = 'NO' and column_default = 'false') then
    raise exception 'demand_snapshots.pool_split_unknown is missing, nullable or not defaulting to false';
  end if;
end
$post_snapshot$;
