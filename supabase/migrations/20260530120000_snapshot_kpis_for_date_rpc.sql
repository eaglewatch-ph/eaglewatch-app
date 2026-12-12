-- supabase/migrations/20260530120000_snapshot_kpis_for_date_rpc.sql
--
-- snapshot_kpis_for_date(d date) — date-parameterized sister of
-- snapshot_kpis_for_today() (final form after migrations …020300 + …030000:
-- KPI 4 is McDonald's-only via sa_inspections_sp). Computes the 6 KPI values
-- for date d and UPSERTs into kpi_daily_snapshots(kpi_key, day, value).
-- Used by the one-shot backfill at scripts/sql/backfill_kpi_snapshots.sql.
--
-- Per-KPI date behaviour (see plan-review 2026-05-30):
--   1 idof_coverage_pct        — keyed on d; demand_snapshots has ~7 days only
--   2 soundoff_compliance      — keyed on d; REAL history
--   3 open_guard_requests      — live count, FLAT (not reconstructable)
--   4 sa_stores_overdue        — made date-RELATIVE to d; reconstructs
--   5 manhour_deviation_wk_hrs — week derived from d; REAL history
--   6 active_workforce_count   — FLAT by design (spec D13)

create or replace function snapshot_kpis_for_date(d date)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_week_start date;
  v_week_end   date;
  v_idof_pct numeric;
  v_sound_pct numeric;
  v_open_gr int;
  v_sa_overdue int;
  v_manhour_dev numeric;
  v_workforce int;
begin
  -- Week bounds: Monday–Sunday of the week containing d.
  v_week_start := d - ((extract(dow from d)::int + 6) % 7);
  v_week_end   := v_week_start + 6;

  -- 1. idof_coverage_pct — keyed on d. NULL for any d with no demand_snapshots
  --    row (the table only holds ~7 distinct days at backfill time).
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

  -- 3. open_guard_requests_count — STRUCTURALLY FLAT. The live count of
  --    pending/flagged GRs cannot be reconstructed for a past date without
  --    replaying guard_request audit history. Writes the current count for
  --    every d (currently 0 — guard_requests has 0 rows). Documented limit.
  select count(*)::int into v_open_gr
    from guard_requests where status in ('pending','flagged');

  -- 4. sa_stores_overdue_count (McDonald's only) — made DATE-RELATIVE to d:
  --    "as of d, McDo single_post stores with no inspection in the 14 days
  --    ending d". Scope + table-union MATCH the final today-RPC (…030000):
  --    status = 'single_post' (NOT operational), and BOTH inspection tables
  --    are UNIONed (a McDo store can be inspected via either). The only
  --    change vs the today-RPC is the date bound: inspections are limited to
  --    those submitted on/before d, and "overdue" is measured against d-14.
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
     -- Only inspections up to end of day d (PHT). submitted_at is timestamptz;
     -- cast to PHT date to avoid a UTC-session-tz off-by-8h boundary error.
     -- Mirrors KPI 2's (submitted_at at time zone 'Asia/Manila')::date pattern.
     where (submitted_at at time zone 'Asia/Manila')::date <= d
     group by store_id
  )
  select count(*)::int into v_sa_overdue
    from mcdo_dets dd
    left join last_insp li on li.store_id = dd.id
   where li.last_at is null
      -- Overdue if the last PHT inspection date is more than 14 days before d.
      -- Date arithmetic (d - 14) keeps both sides as PHT calendar dates.
      or (li.last_at at time zone 'Asia/Manila')::date < (d - 14);

  -- 5. manhour_deviation_wk_hrs — week derived from d (above). REAL.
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

  -- 6. active_workforce_count — FLAT by design (spec D13). No status history.
  select count(*)::int into v_workforce
    from employees where status in (
      'issued_assignment_order','on_duty',
      'on_sick_leave','on_emergency_leave','on_vacation_leave',
      'on_maternity_leave','on_paternity_leave','on_201_completion_leave',
      'on_training_leave','on_educational_leave',
      'under_investigation','suspended',
      'awol_unverified','awol_confirmed','awol_notice_sent',
      'reserve','floating','quarantine','on_lockdown','no_transportation');

  insert into kpi_daily_snapshots (kpi_key, day, value) values
    ('idof_coverage_pct',               d, v_idof_pct),
    ('soundoff_compliance_pct_mcdo_ps', d, v_sound_pct),
    ('open_guard_requests_count',       d, v_open_gr),
    ('sa_stores_overdue_count',         d, v_sa_overdue),
    ('manhour_deviation_wk_hrs',        d, v_manhour_dev),
    ('active_workforce_count',          d, v_workforce)
  on conflict (kpi_key, day) do update
    set value = excluded.value, created_at = now();
end;
$$;

revoke all on function snapshot_kpis_for_date(date) from public;
revoke all on function snapshot_kpis_for_date(date) from anon;
revoke all on function snapshot_kpis_for_date(date) from authenticated;
grant execute on function snapshot_kpis_for_date(date) to service_role;
