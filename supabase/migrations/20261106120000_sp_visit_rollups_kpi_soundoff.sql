-- 20261106120000_sp_visit_rollups_kpi_soundoff.sql
--
-- Server-side roll-ups for the SP inspection list pages, plus one KPI correctness fix.
--
--   1. sp_last_inspected_by_store(p_client, p_submitted_by, p_sa_id, p_store_id, p_from, p_to) -> jsonb {store_id: max(inspected_at)}.
--      Reads the McDonald's (sa_inspections_sp, tag 'mcdo') and Planet Sports (sa_inspections_planet_sports_sp, tag 'planet_sports')
--      rows as one union, keeps live rows with a store and a visit instant, applies the optional scope (submitter, SA, store, and a
--      from/to window on the VISIT instant inspected_at, not on submitted_at) and returns ONE jsonb object ('{}' when no rows). A
--      single jsonb value can never be cut short by PostgREST max_rows (1000), which a row-per-store result could. No lookback: it is
--      an aggregate, so a store's latest visit is found however old it is.
--   2. sp_inspection_monthly_scores(p_client, p_since, ...same scope) -> (month 'YYYY-MM', avg_score, scored_count). The same union
--      and scope, rows at or after p_since with a score, grouped by the PHT month of the visit instant. avg_score is double precision
--      on purpose: PostgREST serialises numeric as a string.
--   Both are LANGUAGE sql STABLE SECURITY INVOKER with an empty search_path (every object schema-qualified): RLS applies through the
--   caller, so a plain SA still sees only their own rows even when no p_submitted_by is passed. Born closed: EXECUTE for authenticated
--   and service_role only (no PUBLIC / anon).
--   3. snapshot_kpis_for_today(): the soundoff read of soundoff_compliance_pct_mcdo_ps had no deleted_at filter, so a trashed
--      sound-off still counted as compliance today while snapshot_kpis_for_date (which has the filter) and the live derivation excluded
--      it. ONLY that `and deleted_at is null` line is added. The rest is a verbatim replay of the 20261105100000 body (which hashes
--      equal to production: md5 57139fad21d485c38bccb6317a06a374 over the 5008 characters between the dollar quotes). Grants restated.
--
-- Additive: two new functions and one function body replaced. No table, column or index changes; no locks beyond CREATE FUNCTION.
-- Rollback: DROP FUNCTION public.sp_last_inspected_by_store(text, uuid, uuid, uuid, timestamptz, timestamptz);
--   DROP FUNCTION public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz);
--   and restore snapshot_kpis_for_today() from 20261105100000_sp_inspected_at.sql.

CREATE OR REPLACE FUNCTION public.sp_last_inspected_by_store(
  p_client text,
  p_submitted_by uuid DEFAULT NULL,
  p_sa_id uuid DEFAULT NULL,
  p_store_id uuid DEFAULT NULL,
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
) RETURNS jsonb
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
  SET search_path = ''
AS $function$
  SELECT COALESCE(jsonb_object_agg(g.store_id::text, g.last_at), '{}'::jsonb)
  FROM (
    SELECT u.store_id, max(u.inspected_at) AS last_at
    FROM (
      SELECT 'mcdo'::text AS client, store_id, inspected_at, submitted_by, sa_id
        FROM public.sa_inspections_sp
       WHERE deleted_at IS NULL
      UNION ALL
      SELECT 'planet_sports'::text, store_id, inspected_at, submitted_by, sa_id
        FROM public.sa_inspections_planet_sports_sp
       WHERE deleted_at IS NULL
    ) u
    WHERE u.client = p_client
      AND u.store_id IS NOT NULL
      AND u.inspected_at IS NOT NULL
      AND (p_submitted_by IS NULL OR u.submitted_by = p_submitted_by)
      AND (p_sa_id IS NULL OR u.sa_id = p_sa_id)
      AND (p_store_id IS NULL OR u.store_id = p_store_id)
      AND (p_from IS NULL OR u.inspected_at >= p_from)
      AND (p_to IS NULL OR u.inspected_at <= p_to)
    GROUP BY u.store_id
  ) g;
$function$;

CREATE OR REPLACE FUNCTION public.sp_inspection_monthly_scores(
  p_client text,
  p_since timestamptz,
  p_submitted_by uuid DEFAULT NULL,
  p_sa_id uuid DEFAULT NULL,
  p_store_id uuid DEFAULT NULL,
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
) RETURNS TABLE(month text, avg_score double precision, scored_count integer)
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
  SET search_path = ''
AS $function$
  SELECT to_char(u.inspected_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM') AS month,
         avg(u.overall_score)::double precision AS avg_score,
         count(*)::integer AS scored_count
    FROM (
      SELECT 'mcdo'::text AS client, store_id, inspected_at, overall_score, submitted_by, sa_id
        FROM public.sa_inspections_sp
       WHERE deleted_at IS NULL
      UNION ALL
      SELECT 'planet_sports'::text, store_id, inspected_at, overall_score, submitted_by, sa_id
        FROM public.sa_inspections_planet_sports_sp
       WHERE deleted_at IS NULL
    ) u
   WHERE u.client = p_client
     AND u.inspected_at IS NOT NULL
     AND u.inspected_at >= p_since
     AND u.overall_score IS NOT NULL
     AND (p_submitted_by IS NULL OR u.submitted_by = p_submitted_by)
     AND (p_sa_id IS NULL OR u.sa_id = p_sa_id)
     AND (p_store_id IS NULL OR u.store_id = p_store_id)
     AND (p_from IS NULL OR u.inspected_at >= p_from)
     AND (p_to IS NULL OR u.inspected_at <= p_to)
   GROUP BY 1
   ORDER BY 1;
$function$;

REVOKE ALL ON FUNCTION public.sp_last_inspected_by_store(text, uuid, uuid, uuid, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sp_last_inspected_by_store(text, uuid, uuid, uuid, timestamptz, timestamptz) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.snapshot_kpis_for_today()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_today date := (now() at time zone 'Asia/Manila')::date;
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
  v_week_start := v_today - ((extract(dow from v_today)::int + 6) % 7);
  v_week_end   := v_week_start + 6;

  select case when sum(regular_ds_count + regular_ns_count) > 0
              then 100.0 * sum(on_duty_count) / sum(regular_ds_count + regular_ns_count)
              else null end
    into v_idof_pct
    from demand_snapshots
   where snapshot_date = v_today;

  with mcdo_ps_dets as (
    select d.id from detachments d
      join clients c on c.id = d.client_id
     where c.name in ('McDonalds', 'Planet Sports')
  ),
  expected as (
    select count(*)::numeric as n
      from dtr_entries
     where work_date = v_today
       and detachment_id in (select id from mcdo_ps_dets)
  ),
  actual as (
    select count(*)::numeric as n
      from guard_soundoffs
     where (submitted_at at time zone 'Asia/Manila')::date = v_today
       and deleted_at is null
       and detachment_id in (select id from mcdo_ps_dets)
  )
  select case when (select n from expected) > 0
              then 100.0 * (select n from actual) / (select n from expected)
              else null end
    into v_sound_pct;

  select count(*)::int into v_open_gr
    from guard_requests
   where status in ('pending','flagged');

  with mcdo_dets as (
    select d.id from detachments d
      join clients c on c.id = d.client_id
     where c.name = 'McDonalds'
       and d.status = 'single_post'
  ),
  last_insp_raw as (
    select store_id, inspected_at from sa_inspections_sp
     where deleted_at is null
    union all
    select store_id, inspected_at from sa_inspections_planet_sports_sp
     where deleted_at is null
  ),
  last_insp as (
    select store_id, max(inspected_at) as last_at
      from last_insp_raw
     group by store_id
  )
  select count(*)::int into v_sa_overdue
    from mcdo_dets d
    left join last_insp li on li.store_id = d.id
   where li.last_at is null
      or li.last_at < (now() - interval '14 days');

  with actuals as (
    select
      de.detachment_id,
      coalesce(sum(de.hours_rendered) filter (where lower(de.shift) in ('day', 'ds')), 0)   as ds_actual_hrs,
      coalesce(sum(de.hours_rendered) filter (where lower(de.shift) in ('night', 'ns')), 0) as ns_actual_hrs
    from dtr_entries de
    where de.work_date >= v_week_start
      and de.work_date <= v_week_end
      and de.hours_rendered is not null
    group by de.detachment_id
  ),
  authorized as (
    select d.id as detachment_id,
           7 * coalesce(d.ds_count, 0) * 12.0 as ds_auth_hrs,
           7 * coalesce(d.ns_count, 0) * 12.0 as ns_auth_hrs
      from detachments d
     where d.status in ('operational','single_post')
  )
  select coalesce(sum(
    abs(coalesce(actuals.ds_actual_hrs, 0) - authorized.ds_auth_hrs) +
    abs(coalesce(actuals.ns_actual_hrs, 0) - authorized.ns_auth_hrs)
  ), 0)
    into v_manhour_dev
    from authorized
    left join actuals on actuals.detachment_id = authorized.detachment_id;

  select count(*)::int into v_workforce
    from employees
   where status in (
     'issued_assignment_order', 'on_duty', 'borrowed',
     'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
     'on_maternity_leave', 'on_paternity_leave', 'on_201_completion_leave',
     'on_training_leave', 'on_educational_leave',
     'under_investigation', 'suspended',
     'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
     'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation'
   );

  -- KPI 7: DAR compliance % — enrolled = active is_dar_enabled detachments;
  -- submitted = distinct detachment with a submitted/amended dar_entries row that day.
  with enrolled as (
    select id from detachments
     where is_dar_enabled = true
       and status in ('operational','single_post')
  ),
  submitted as (
    select count(distinct detachment_id)::numeric as n
      from dar_entries
     where work_date = v_today
       and draft_or_submitted in ('submitted','amended')
       and detachment_id in (select id from enrolled)
  )
  select case when (select count(*) from enrolled) > 0
              then 100.0 * (select n from submitted) / (select count(*) from enrolled)
              else null end
    into v_dar_pct;

  insert into kpi_daily_snapshots (kpi_key, day, value) values
    ('idof_coverage_pct',              v_today, v_idof_pct),
    ('soundoff_compliance_pct_mcdo_ps', v_today, v_sound_pct),
    ('open_guard_requests_count',      v_today, v_open_gr),
    ('sa_stores_overdue_count',        v_today, v_sa_overdue),
    ('manhour_deviation_wk_hrs',       v_today, v_manhour_dev),
    ('active_workforce_count',         v_today, v_workforce),
    ('dar_compliance_pct',              v_today, v_dar_pct)
  on conflict (kpi_key, day) do update
    set value = excluded.value,
        created_at = now();
end;
$function$;

-- Grants restated (CREATE OR REPLACE keeps ACLs): service_role only.
REVOKE ALL ON FUNCTION public.snapshot_kpis_for_today() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_kpis_for_today() TO service_role;
