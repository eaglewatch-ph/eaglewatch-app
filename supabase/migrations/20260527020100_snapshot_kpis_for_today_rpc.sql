-- snapshot_kpis_for_today() — SECURITY DEFINER RPC that computes the 6 KPI values
-- for today (PHT) and UPSERTs one row per KPI into kpi_daily_snapshots.
-- Called by pg_cron at 23:55 PHT daily; also invokable manually for backfill.
--
-- Schema adjustment notes vs spec draft:
--   - guard_soundoffs has no 'date' column; uses submitted_at (timestamptz) →
--     cast to PHT date: (submitted_at at time zone 'Asia/Manila')::date
--   - dtr_entries has no 'date' column; uses work_date (date)
--   - compute_dtr_shift_sums(uuid[], date, date) requires a non-null detachment_ids
--     array; for the snapshot we need all detachments so we query dtr_entries
--     directly (this RPC is SECURITY DEFINER so it has the necessary access)
--
-- See docs/superpowers/specs/2026-05-27-v3-phase3-wedge-ab-design.md §3.3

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
  -- Week bounds: Monday–Sunday of the week containing today (ISO week semantics)
  -- extract(dow) returns 0=Sun..6=Sat; shift so Mon=0..Sun=6
  v_week_start := v_today - ((extract(dow from v_today)::int + 6) % 7);
  v_week_end   := v_week_start + 6;

  -- 1. idof_coverage_pct (posts-level)
  select case when sum(regular_ds_count + regular_ns_count) > 0
              then 100.0 * sum(on_duty_count) / sum(regular_ds_count + regular_ns_count)
              else null end
    into v_idof_pct
    from demand_snapshots
   where snapshot_date = v_today;

  -- 2. soundoff_compliance_pct_mcdo_ps
  -- Scoped to clients in ('McDonalds', 'Planet Sports') per D3 in the spec.
  -- guard_soundoffs has no 'date' column; use (submitted_at at time zone 'Asia/Manila')::date
  -- dtr_entries has no 'date' column; use work_date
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

  -- 3. open_guard_requests_count
  select count(*)::int into v_open_gr
    from guard_requests
   where status in ('pending','flagged');

  -- 4. sa_stores_overdue_count
  -- Operational McDo + PS detachments with no inspection in the last 14 days.
  with mcdo_ps_dets as (
    select d.id, d.client_id from detachments d
      join clients c on c.id = d.client_id
     where c.name in ('McDonalds', 'Planet Sports')
       and d.status in ('operational','single_post')
  ),
  last_insp as (
    select store_id, max(submitted_at) as last_at
      from sa_inspections_sp
     group by store_id
  )
  select count(*)::int into v_sa_overdue
    from mcdo_ps_dets d
    left join last_insp li on li.store_id = d.id
   where li.last_at is null
      or li.last_at < (now() - interval '14 days');

  -- 5. manhour_deviation_wk_hrs
  -- compute_dtr_shift_sums requires a non-null uuid[] for p_detachment_ids and
  -- filters WHERE detachment_id = ANY(array). We need all operational detachments
  -- so we query dtr_entries directly here (SECURITY DEFINER gives us the access).
  -- Authorized hours: 7 days × ds_count × 12h (DS) + 7 days × ns_count × 12h (NS).
  -- Note: ds_count/ns_count are used here per spec §3.2 — authorizedGdsForDate is
  -- not available in SQL context; static columns are the approved fallback for this
  -- snapshot calculation.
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

  -- 6. active_workforce_count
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
    ('idof_coverage_pct',               v_today, v_idof_pct),
    ('soundoff_compliance_pct_mcdo_ps', v_today, v_sound_pct),
    ('open_guard_requests_count',       v_today, v_open_gr),
    ('sa_stores_overdue_count',         v_today, v_sa_overdue),
    ('manhour_deviation_wk_hrs',        v_today, v_manhour_dev),
    ('active_workforce_count',          v_today, v_workforce)
  on conflict (kpi_key, day) do update
    set value = excluded.value,
        created_at = now();
end;
$$;

revoke all on function snapshot_kpis_for_today() from public;
grant execute on function snapshot_kpis_for_today() to authenticated;
