-- 20260925090000_demand_snapshot_per_shift.sql
-- compute_demand_snapshot (SECURITY DEFINER, writes demand_snapshots, run
-- nightly by pg_cron at 23:55 PHT and by the admin Recompute button) bucketed
-- IDOF lines by the LEGACY `idof_entries.shift` label ('day'/'night') crossed
-- with the LEGACY per-day totals (sun_count … sat_count). The canonical data
-- is the per-shift per-weekday columns sun_ds_count … sat_ds_count and
-- sun_ns_count … sat_ns_count — every TS reader already uses them, and
-- authorized_guards_on_date was moved onto them in
-- 20260924150000_authorized_guards_effective.sql for the same reason. The
-- IDOF editor labels a dual-shift line 'day' and stamps only that one shift's
-- count into the total, so the old bucketing drops or misplaces half of every
-- dual-shift line. On prod (2026-09-24) 12 of 298 sites disagree between the
-- legacy and canonical figures, in both directions, e.g.:
--   Aldea Grove Estates:     legacy NS 4  vs canonical NS 2
--   Accenture Cybergate Two: legacy NS 9  vs canonical NS 10
--   McDo Camachile:          legacy DS 1  vs canonical DS 0
--
-- THE FIX changes ONLY the req_reg and augments CTEs:
--   regular_ds_count / regular_ns_count = signed sum of the p_date weekday's
--     *_ds_count / *_ns_count over PERMANENT lines, each shift FLOORED AT 0
--     (was: total_count summed under a shift='day'/'night' CASE, unclamped).
--   augment_ds_count / augment_ns_count = the same signed sum over TEMPORARY
--     lines, left UNCLAMPED on purpose (see below).
-- approve_augmentation_report already writes both column sets, and the one
-- temporary line on prod has its per-shift columns filled, so the swap is
-- safe for augment_* too. No other column's math changes.
--
-- THE PER-SHIFT FLOOR ON regular_ds_count / regular_ns_count IS NEW — the
-- legacy body had NO clamp on these at all, signed or otherwise. Swapping to
-- the canonical per-shift columns surfaced this: e.g. a site with permanent
-- lines +3 DS / +2 NS, -2 DS / -2 NS, and a dual-shift decrease of 1 DS / 1
-- NS nets to regular_ns_count = -1 on a Sunday. A negative REQUIRED headcount
-- is meaningless (it isn't a negative on-duty count, it's "how many guards
-- this shift needs"), and it corrupts req_reg_gds, req_reliever_4_1/6_1 and
-- required_relievers_count downstream. GREATEST(0, …) is applied PER SHIFT —
-- same reasoning as authorized_guards_on_date's per-shift clamp
-- (20260924150000): a single cross-shift floor would let a DS surplus of
-- decreases cancel a genuine NS requirement. On prod (2026-09-24) 14
-- weekend site-days were already negative under the legacy body (9 Sunday, 5
-- Saturday); the canonical swap adds more, e.g. this migration takes a
-- Merck-shaped Sunday site's regular_ns_count from -1 to 0 (req_reg_gds -1,
-- required_relievers_count -0.25). All 14 become 0 instead of negative.
--
-- augment_ds_count / augment_ns_count stay SIGNED — a temporary line can be
-- a genuine reduction (request_type = 'decrease' lowers the requirement for
-- its window), and actual_reliever = GREATEST(0, on_duty - regular - augment)
-- already floors the combined result once, at the end. Flooring augment_*
-- per shift here would double-clamp and let a temporary reduction on one
-- shift silently vanish instead of pulling the reliever count down.
--
-- FORWARD-ONLY ON PURPOSE. Past demand_snapshots rows are NOT refreshed here:
-- actual_gds / on_duty_count / the status_* columns are point-in-time
-- snapshots of each employee's state on that historical date, and
-- required_relievers_count divides by the detachment's CURRENT
-- reliever_ratio — a recompute today would overwrite history with today's
-- employee roster and today's ratio, not what was true on that date. Tonight's
-- 23:55 PHT cron run (or the admin Recompute button) refreshes today's row
-- with the corrected function; nothing before today changes.
--
-- lib/detachments/effective-required-today.ts's header comment (the reason
-- the "IDOF gaps right now" / "Lacking regular guards" dashboard cards bypass
-- demand_snapshots and read idof_entries live) is updated in this PR so it no
-- longer claims the snapshot uses legacy columns — the bypass itself stays:
-- it also includes temporary lines jointly clamped per shift, a different
-- (tighter) figure than compute_demand_snapshot's separately-summed
-- regular_*/augment_* columns.
--
-- GRANTS restated from the live ACL (proacl = {postgres=X/postgres,
-- service_role=X/postgres} — no PUBLIC, anon or authenticated entry).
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
    status_other                = EXCLUDED.status_other,
    tag_pending_resignation    = EXCLUDED.tag_pending_resignation,
    tag_transfer_request       = EXCLUDED.tag_transfer_request,
    tag_incomplete              = EXCLUDED.tag_incomplete,
    tag_expired_201_nbi        = EXCLUDED.tag_expired_201_nbi,
    tag_expired_201_police     = EXCLUDED.tag_expired_201_police,
    tag_expired_201_brgy       = EXCLUDED.tag_expired_201_brgy,
    tag_expired_201_combined   = EXCLUDED.tag_expired_201_combined,
    computed_at                = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.compute_demand_snapshot(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO service_role;

-- ── Postcondition (accumulate, raise once) ──────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc
   WHERE oid = 'public.compute_demand_snapshot(date)'::regprocedure;

  IF v_src LIKE '%mon_count%' THEN
    problems := problems || format('compute_demand_snapshot still references the legacy mon_count-style total columns');
  END IF;
  IF v_src LIKE '%shift = ''day''%' OR v_src LIKE '%e.shift = ''night''%' THEN
    problems := problems || format('compute_demand_snapshot still buckets by the legacy shift label');
  END IF;
  IF v_src NOT LIKE '%mon_ds_count%' THEN
    problems := problems || format('compute_demand_snapshot does not read the canonical per-shift columns');
  END IF;
  -- Anchored on each column's own closing parens: GREATEST(0, COALESCE(SUM(…), 0))
  -- ends in '), 0))::int AS regular_Xs_count', the unfloored COALESCE in
  -- '), 0)::int'. A bare '%GREATEST(0%' would also match the reliever floors.
  IF v_src NOT LIKE '%), 0))::int AS regular_ds_count%' THEN
    problems := problems || format('compute_demand_snapshot lost the per-shift floor on regular_ds_count');
  END IF;
  IF v_src NOT LIKE '%), 0))::int AS regular_ns_count%' THEN
    problems := problems || format('compute_demand_snapshot lost the per-shift floor on regular_ns_count');
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.compute_demand_snapshot(date)'::regprocedure) THEN
    problems := problems || format('compute_demand_snapshot is no longer SECURITY DEFINER');
  END IF;
  IF has_function_privilege('anon', 'public.compute_demand_snapshot(date)', 'EXECUTE') THEN
    problems := problems || format('anon can EXECUTE compute_demand_snapshot');
  END IF;
  IF has_function_privilege('authenticated', 'public.compute_demand_snapshot(date)', 'EXECUTE') THEN
    problems := problems || format('authenticated can EXECUTE compute_demand_snapshot');
  END IF;
  IF NOT has_function_privilege('service_role', 'public.compute_demand_snapshot(date)', 'EXECUTE') THEN
    problems := problems || format('service_role cannot EXECUTE compute_demand_snapshot');
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20260925090000: % postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
