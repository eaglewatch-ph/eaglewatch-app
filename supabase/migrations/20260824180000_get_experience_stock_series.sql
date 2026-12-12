-- 20260824180000_get_experience_stock_series.sql
-- Month-by-month reconstruction of the Experience page's STOCK KPIs (row 1:
-- Total experience / Average / Median / New hires / Guards counted /
-- Experience at risk), so each of those tiles can carry the same 12-month
-- sparkline the FLOW tiles below it already have.
--
-- Why one RPC and not 12 calls to get_experience_snapshot(p_as_of):
-- net-change-totals/route.ts already reconstructs "Total experience" per month
-- by calling that function once per month, which is fine for a lazily-opened
-- dialog but not for something that must render on every page load. This
-- function does all 12 as-of dates in a single pass (one cross join to the
-- month list instead of 12 separate whole-roster scans) and returns ~12 rows
-- of aggregates instead of ~21k member facts. Measured on prod 2026-08-24:
-- 236 ms for 12 months, buffers all shared-hit.
--
-- The membership + interval-merge math is get_experience_snapshot's, carried
-- forward verbatim except for the extra `as_of` partition key — read that
-- function's header for the full "who counts as a member at D" rules
-- (including why bulk-close placeholder exits are excluded from membership).
-- Back-outs are excluded everywhere, per migration 20260813150000.
--
-- Parity check (prod, 2026-08-24) — the last row reproduces the live tiles
-- EXACTLY: counted 1,784 · unknown 7 · total 5,258.0 yrs · avg 2.9 · median
-- 1.5 · new hires 539 of 1,784 (30%) · at risk 72 guards.
--
-- p_detachment_id / p_client_id: the page's unit filter. They are passed as
-- IDS rather than as a resolved detachment-id array so the page can fire this
-- RPC in parallel with its main data load — resolving a client to its
-- detachments in TS would first need the det->client map that load returns,
-- turning a parallel call into a waterfall. Precedence matches
-- lib/experience/unit-filter.ts: client wins over detachment, and (like that
-- helper's inUnit) a member with no detachment never satisfies either filter.
--
-- at_risk_days is NULL for any month the status ledger cannot answer.
-- employees.status has no as-of history of its own; the only complete record
-- of what a guard's status USED to be is employees_status_audit (trigger
-- trg_employees_status_audit), whose first row is 2026-04-28. Months before
-- that are genuinely unknowable, so they come back NULL and the tile draws a
-- break rather than projecting today's roster backwards. (Measured: deriving
-- status from guard_movement_reports instead does NOT work — returns to duty
-- are not all filed as movements, so that method reports 215 at-risk guards
-- today against a true 72.)

CREATE OR REPLACE FUNCTION public.get_experience_stock_series(
  p_months date[],
  p_detachment_id uuid DEFAULT NULL,
  p_client_id uuid DEFAULT NULL
)
RETURNS TABLE (
  as_of date,
  counted int,
  unknown int,
  total_days bigint,
  avg_days numeric,
  median_days numeric,
  hires int,
  hires_known int,
  at_risk_days bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH months AS (
    SELECT DISTINCT m::date AS as_of FROM unnest(p_months) m
  ),
  -- First day the status ledger can answer for. NULL (empty ledger) makes
  -- every month's at_risk_days NULL, which is the honest degradation.
  ledger AS (
    SELECT MIN((changed_at AT TIME ZONE 'Asia/Manila')::date) AS since
    FROM public.employees_status_audit
  ),
  -- The unit filter's detachment set. Empty when no filter is active, in
  -- which case the fact filter below short-circuits on the NULL params
  -- rather than testing membership.
  scope AS (
    SELECT d.id
    FROM public.detachments d
    WHERE (p_client_id IS NOT NULL AND d.client_id = p_client_id)
       OR (p_client_id IS NULL AND p_detachment_id IS NOT NULL AND d.id = p_detachment_id)
  ),
  members AS (
    SELECT DISTINCT mo.as_of, e.employee_id
    FROM public.employee_employment_episodes e
    CROSS JOIN months mo
    WHERE e.exit_reason IS DISTINCT FROM 'backout'
      AND ((e.exit_reason IS NULL
             AND (e.start_date IS NULL OR e.start_date <= mo.as_of))
       OR (e.exit_reason IS NOT NULL
             AND e.start_date IS NOT NULL AND e.start_date <= mo.as_of
             AND e.end_date IS NOT NULL AND e.end_date >= mo.as_of
             AND NOT public.is_undated_exit(e.end_date, e.source)))
    UNION
    SELECT mo.as_of, emp.id
    FROM public.employees emp
    CROSS JOIN months mo
    WHERE emp.employee_type = 'guard'
      AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes e2
                      WHERE e2.employee_id = emp.id)
      AND emp.start_date IS NOT NULL AND emp.start_date <= mo.as_of
      AND emp.status IS DISTINCT FROM 'backout'
      AND (emp.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
           OR (emp.end_date IS NOT NULL AND emp.end_date >= mo.as_of))
  ),
  ivals AS (
    SELECT m.as_of, e.employee_id,
           e.start_date AS s,
           CASE WHEN e.exit_reason IS NULL THEN m.as_of
                ELSE LEAST(COALESCE(e.end_date, m.as_of), m.as_of) END AS e_end
    FROM public.employee_employment_episodes e
    JOIN members m ON m.employee_id = e.employee_id
    WHERE e.start_date IS NOT NULL AND e.start_date <= m.as_of
      AND e.exit_reason IS DISTINCT FROM 'backout'
  ),
  ordered AS (
    SELECT as_of, employee_id, s, e_end,
           MAX(e_end) OVER (
             PARTITION BY as_of, employee_id ORDER BY s, e_end
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ) AS prev_max
    FROM ivals
  ),
  grouped AS (
    SELECT as_of, employee_id, s, e_end,
           SUM(CASE WHEN prev_max IS NULL OR s > prev_max THEN 1 ELSE 0 END)
             OVER (PARTITION BY as_of, employee_id ORDER BY s, e_end) AS island
    FROM ordered
  ),
  islands AS (
    SELECT as_of, employee_id, MIN(s) AS s, MAX(e_end) AS e_end
    FROM grouped GROUP BY as_of, employee_id, island
  ),
  sums AS (
    SELECT as_of, employee_id, SUM(GREATEST(e_end - s, 0))::int AS ew_days
    FROM islands GROUP BY as_of, employee_id
  ),
  facts AS (
    SELECT
      m.as_of,
      COALESCE(
        s.ew_days,
        CASE WHEN emp.start_date IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes e3
                               WHERE e3.employee_id = emp.id)
             THEN GREATEST(m.as_of - emp.start_date, 0)
             ELSE 0 END
      )::int AS days,
      (s.ew_days IS NULL AND emp.start_date IS NULL) AS unk,
      -- The stint covering this month-end: its start date is the as-of
      -- equivalent of GuardFact.os (what the live "New hires" tile counts a
      -- hire year from), and its detachment is what the unit filter matches.
      cov.start_date AS cov_start,
      -- Status as it stood at the END of this month-end day, in PHT: the
      -- old_status of the FIRST change recorded after that instant, or the
      -- current status when nothing has changed since.
      COALESCE(
        (SELECT a.old_status
         FROM public.employees_status_audit a
         WHERE a.employee_id = emp.id
           AND a.changed_at >= ((m.as_of + 1)::timestamp AT TIME ZONE 'Asia/Manila')
         ORDER BY a.changed_at ASC
         LIMIT 1),
        emp.status
      ) AS status_at
    FROM members m
    JOIN public.employees emp ON emp.id = m.employee_id
    LEFT JOIN sums s ON s.employee_id = m.employee_id AND s.as_of = m.as_of
    LEFT JOIN LATERAL (
      SELECT e.detachment_id, e.start_date
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id
        AND e.exit_reason IS DISTINCT FROM 'backout'
        AND (e.start_date IS NULL OR e.start_date <= m.as_of)
        AND (e.exit_reason IS NULL
             OR (e.end_date IS NOT NULL AND e.end_date >= m.as_of
                 AND NOT public.is_undated_exit(e.end_date, e.source)))
      ORDER BY e.start_date DESC NULLS LAST
      LIMIT 1
    ) cov ON true
    WHERE emp.employee_type = 'guard'
      AND ((p_client_id IS NULL AND p_detachment_id IS NULL)
           OR COALESCE(cov.detachment_id, emp.detachment_id) IN (SELECT id FROM scope))
  )
  -- COUNT(f.days) rather than COUNT(*): `days` is non-null on every fact row,
  -- so it counts real members only — a month whose LEFT JOIN found nothing
  -- (an empty unit filter, or a month before the roster existed) must read 0,
  -- not 1.
  SELECT
    mo.as_of,
    COUNT(f.days) FILTER (WHERE NOT f.unk)::int AS counted,
    COUNT(f.days) FILTER (WHERE f.unk)::int AS unknown,
    COALESCE(SUM(f.days) FILTER (WHERE NOT f.unk), 0)::bigint AS total_days,
    (AVG(f.days) FILTER (WHERE NOT f.unk))::numeric AS avg_days,
    (PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY f.days)
       FILTER (WHERE NOT f.unk))::numeric AS median_days,
    COUNT(f.days) FILTER (
      WHERE f.cov_start IS NOT NULL
        AND EXTRACT(YEAR FROM f.cov_start) = EXTRACT(YEAR FROM mo.as_of)
    )::int AS hires,
    COUNT(f.days) FILTER (WHERE f.cov_start IS NOT NULL)::int AS hires_known,
    -- TS twin: lib/employee-statuses.ts EMPLOYEE_OUT_STATUSES (via
    -- lib/experience/constants.ts OUT_STATUSES_AT_RISK) — the same 12 statuses
    -- the live "Experience at risk" tile sums. Keep the two lists in step.
    CASE WHEN l.since IS NULL OR mo.as_of < l.since THEN NULL
         ELSE COALESCE(SUM(f.days) FILTER (WHERE f.status_at IN (
           'on_vacation_leave','on_emergency_leave','on_sick_leave',
           'on_maternity_leave','on_training_leave','on_educational_leave',
           'on_paternity_leave','on_201_completion_leave',
           'awol_unverified','awol_confirmed','under_investigation','suspended'
         )), 0) END::bigint AS at_risk_days
  FROM months mo
  CROSS JOIN ledger l
  LEFT JOIN facts f ON f.as_of = mo.as_of
  GROUP BY mo.as_of, l.since
  ORDER BY mo.as_of;
$$;

REVOKE EXECUTE ON FUNCTION public.get_experience_stock_series(date[], uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.get_experience_stock_series(date[], uuid, uuid) TO authenticated, service_role;
