-- Fixes to snapshot_kpis_for_today() identified during code review of Batch A:
--
-- 1. KPI 4 (sa_stores_overdue_count): the prior version only queried
--    sa_inspections_sp. Planet Sports inspections live in a separate table
--    sa_inspections_planet_sports_sp (migration 20260508120000). The live
--    dashboard action at lib/dashboard/actions/sa-stores-overdue.ts reads
--    BOTH tables. Omitting the PS table caused every PS detachment to
--    appear "never inspected", systematically inflating the count.
--
-- 2. KPI 4 status scope: prior version filtered detachments to
--    status in ('operational','single_post'). The live action filters to
--    status = 'single_post' only (SA inspection covers single-post only).
--    Aligning so the snapshot matches the card.
--
-- 3. Grants: prior version granted EXECUTE to authenticated. Project
--    convention for cron-invoked SECURITY DEFINER RPCs (see
--    cron_materialize_due_requests) is to grant to service_role only.
--    Tightening so a logged-in non-admin can't trigger the heavy scan.
--
-- Cron failure on day N leaves that day's value NULL; sparkline skips the
-- point and recovers on day N+1.

create or replace function snapshot_kpis_for_today()
returns void
language plpgsql
security definer
set search_path = public
as $$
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
begin
  v_week_start := v_today - ((extract(dow from v_today)::int + 6) % 7);
  v_week_end   := v_week_start + 6;

  -- KPI 1: idof_coverage_pct (posts-level)
  select case when sum(regular_ds_count + regular_ns_count) > 0
              then 100.0 * sum(on_duty_count) / sum(regular_ds_count + regular_ns_count)
              else null end
    into v_idof_pct
    from demand_snapshots
   where snapshot_date = v_today;

  -- KPI 2: soundoff_compliance_pct_mcdo_ps (scoped to McDo + PS clients)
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

  -- KPI 3: open_guard_requests_count
  select count(*)::int into v_open_gr
    from guard_requests
   where status in ('pending','flagged');

  -- KPI 4: sa_stores_overdue_count
  -- Scope = single_post McDo + PS detachments. Last-inspection lookup
  -- UNIONs both sa_inspections_sp AND sa_inspections_planet_sports_sp.
  with mcdo_ps_dets as (
    select d.id from detachments d
      join clients c on c.id = d.client_id
     where c.name in ('McDonalds', 'Planet Sports')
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
    from mcdo_ps_dets d
    left join last_insp li on li.store_id = d.id
   where li.last_at is null
      or li.last_at < (now() - interval '14 days');

  -- KPI 5: manhour_deviation_wk_hrs (read-only against dtr_entries)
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

  -- KPI 6: active_workforce_count
  select count(*)::int into v_workforce
    from employees
   where status in (
     'issued_assignment_order', 'on_duty',
     'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
     'on_maternity_leave', 'on_paternity_leave', 'on_201_completion_leave',
     'on_training_leave', 'on_educational_leave',
     'under_investigation', 'suspended',
     'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
     'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation'
   );

  insert into kpi_daily_snapshots (kpi_key, day, value) values
    ('idof_coverage_pct',              v_today, v_idof_pct),
    ('soundoff_compliance_pct_mcdo_ps', v_today, v_sound_pct),
    ('open_guard_requests_count',      v_today, v_open_gr),
    ('sa_stores_overdue_count',        v_today, v_sa_overdue),
    ('manhour_deviation_wk_hrs',       v_today, v_manhour_dev),
    ('active_workforce_count',         v_today, v_workforce)
  on conflict (kpi_key, day) do update
    set value = excluded.value,
        created_at = now();
end;
$$;

-- Postgres grants the public role EXECUTE on new functions by default, and
-- the Supabase initdb default grants anon and authenticated separately.
-- Explicit revokes from all three before granting only to service_role.
revoke execute on function snapshot_kpis_for_today() from anon;
revoke execute on function snapshot_kpis_for_today() from authenticated;
revoke execute on function snapshot_kpis_for_today() from public;
grant execute on function snapshot_kpis_for_today() to service_role;
