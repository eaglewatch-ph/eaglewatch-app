-- Re-scope sa_stores_overdue_count to McDonalds only.
--
-- The KPI tile is now labeled "McDo SA Stores Overdue" and its href points
-- to the McDonalds SA inspection page. Keeping Planet Sports inspections
-- in the count would mismatch the tile label + linked destination. The
-- Tier 2 SA Stores Overdue card (separate component) still counts both
-- clients via SA_INSPECTION_CLIENTS in lib/dashboard/actions/sa-stores-overdue.ts —
-- only the dashboard KPI snapshot is narrowed here.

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

  select case when sum(regular_ds_count + regular_ns_count) > 0
              then 100.0 * sum(on_duty_count) / sum(regular_ds_count + regular_ns_count)
              else null end
    into v_idof_pct
    from demand_snapshots
   where snapshot_date = v_today;

  -- Sound-off compliance: still scoped to McDo + PS (per original spec D3).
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

  -- KPI 4 (sa_stores_overdue_count): McDonalds only. Tile label is
  -- "McDo SA Stores Overdue" and the linked page is McDonalds-only
  -- inspection. Single_post status filter retained from the prior
  -- McDo+PS scope, BOTH inspection tables are still UNIONed because
  -- a McDonalds store can technically be inspected via either table.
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

revoke execute on function snapshot_kpis_for_today() from anon;
revoke execute on function snapshot_kpis_for_today() from authenticated;
revoke execute on function snapshot_kpis_for_today() from public;
grant execute on function snapshot_kpis_for_today() to service_role;
