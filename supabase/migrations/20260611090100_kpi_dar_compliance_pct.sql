-- 20260611090100_kpi_dar_compliance_pct.sql
-- Adds dar_compliance_pct KPI to both snapshot functions.
-- Bodies reproduced verbatim from 20260603140200_kpis_active_workforce_borrowed.sql;
-- only three additions per function: v_dar_pct declare, KPI-7 select block, INSERT row.
-- SECURITY DEFINER + search_path pins preserved as-is.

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

  -- 2. soundoff_compliance_pct_mcdo_ps — fully keyed on d. REAL.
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
       and detachment_id in (select id from mcdo_ps_dets)
  )
  select case when (select n from expected) > 0
              then 100.0 * (select n from actual) / (select n from expected)
              else null end
    into v_sound_pct;

  -- 3. open_guard_requests_count — STRUCTURALLY FLAT (live count, current value for every d).
  select count(*)::int into v_open_gr
    from guard_requests where status in ('pending','flagged');

  -- 4. sa_stores_overdue_count (McDonald's only) — DATE-RELATIVE to d. Scope +
  --    table-union match the today-RPC; PHT-cast date bounds (timestamptz-safe).
  with mcdo_dets as (
    select dd.id from detachments dd
      join clients c on c.id = dd.client_id
     where c.name = 'McDonalds'
       and dd.status = 'single_post'
  ),
  last_insp_raw as (
    select store_id, submitted_at from sa_inspections_sp
    union all
    select store_id, submitted_at from sa_inspections_planet_sports_sp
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
    select store_id, submitted_at from sa_inspections_sp
    union all
    select store_id, submitted_at from sa_inspections_planet_sports_sp
  ),
  last_insp as (
    select store_id, max(submitted_at) as last_at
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

-- Preserve advisor lockdown (live ACL: service_role only).
revoke execute on function public.snapshot_kpis_for_today() from public, anon, authenticated;
grant  execute on function public.snapshot_kpis_for_today() to service_role;
revoke execute on function public.snapshot_kpis_for_date(date) from public, anon, authenticated;
grant  execute on function public.snapshot_kpis_for_date(date) to service_role;
