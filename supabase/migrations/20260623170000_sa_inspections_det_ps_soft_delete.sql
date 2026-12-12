-- Soft-delete -> Trash extended to the three remaining SA inspection tables:
--   sa_inspections_planet_sports_sp, sa_inspections_det, sa_inspections_planet_sports_det
-- deleted_at NULL = live; non-null = in the super-admin Trash (hidden from all normal reads).
-- deleted_by = who deleted it. Restore clears both; Permanent Purge hard-deletes (app code).
-- Mirrors 20260623120000_sa_soundoffs_inspections_soft_delete.sql.

-- sa_inspections_planet_sports_sp -----------------------------------------
alter table public.sa_inspections_planet_sports_sp
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles(id);

comment on column public.sa_inspections_planet_sports_sp.deleted_at is
  'Soft-delete timestamp. NULL = live. Non-null = in Trash (hidden from all normal reads).';
comment on column public.sa_inspections_planet_sports_sp.deleted_by is
  'Who soft-deleted this inspection (admin or the SA who filed it). Cleared on restore.';

create index if not exists sa_inspections_planet_sports_sp_not_deleted_idx
  on public.sa_inspections_planet_sports_sp (submitted_at desc)
  where deleted_at is null;

create index if not exists sa_inspections_planet_sports_sp_trash_idx
  on public.sa_inspections_planet_sports_sp (deleted_at desc)
  where deleted_at is not null;

-- sa_inspections_det -------------------------------------------------------
alter table public.sa_inspections_det
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles(id);

comment on column public.sa_inspections_det.deleted_at is
  'Soft-delete timestamp. NULL = live. Non-null = in Trash (hidden from all normal reads).';
comment on column public.sa_inspections_det.deleted_by is
  'Who soft-deleted this inspection (admin or the SA who filed it). Cleared on restore.';

create index if not exists sa_inspections_det_not_deleted_idx
  on public.sa_inspections_det (submitted_at desc)
  where deleted_at is null;

create index if not exists sa_inspections_det_trash_idx
  on public.sa_inspections_det (deleted_at desc)
  where deleted_at is not null;

-- sa_inspections_planet_sports_det -----------------------------------------
alter table public.sa_inspections_planet_sports_det
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles(id);

comment on column public.sa_inspections_planet_sports_det.deleted_at is
  'Soft-delete timestamp. NULL = live. Non-null = in Trash (hidden from all normal reads).';
comment on column public.sa_inspections_planet_sports_det.deleted_by is
  'Who soft-deleted this inspection (admin or the SA who filed it). Cleared on restore.';

create index if not exists sa_inspections_planet_sports_det_not_deleted_idx
  on public.sa_inspections_planet_sports_det (submitted_at desc)
  where deleted_at is null;

create index if not exists sa_inspections_planet_sports_det_trash_idx
  on public.sa_inspections_planet_sports_det (deleted_at desc)
  where deleted_at is not null;

-- Views / functions that read these tables — recreate to exclude soft-deleted rows.
-- Only the arms that read sa_inspections_planet_sports_sp or sa_inspections_det
-- get the predicate. Arms already filtered in PR3b are left verbatim.

-- v_inspection_deviations -------------------------------------------------
-- UNIONs sa_inspections_sp (already filtered in PR3b) with
-- sa_inspections_planet_sports_sp. Add deleted_at IS NULL to the PS-SP arm.
create or replace view public.v_inspection_deviations as
 SELECT i.id,
    'mcdonalds'::text AS client_kind,
    i.guard_id,
    i.guard_name,
    i.store_id AS detachment_id,
    i.sa_id,
    i.submitted_at,
    (EXISTS ( SELECT 1
           FROM jsonb_array_elements(i.uniform_hygiene_deviations) e(value)
          WHERE (e.value ->> 'type'::text) = 'haircut'::text)) AS haircut_flagged,
    (EXISTS ( SELECT 1
           FROM jsonb_array_elements(i.uniform_hygiene_deviations) e(value)
          WHERE (e.value ->> 'type'::text) = 'uniform'::text)) AS uniform_flagged,
    i.bearing_rating IS NOT NULL AND i.bearing_rating < 3 AS bearing_low,
    i.alertness_rating IS NOT NULL AND i.alertness_rating < 3 OR i.politeness_rating IS NOT NULL AND i.politeness_rating < 3 OR i.cellphone_compliance_rating IS NOT NULL AND i.cellphone_compliance_rating < 3 AS attitude_low,
    i.logbook_rating IS NOT NULL AND i.logbook_rating < 3 AS logbook_flagged,
    i.uir_rating IS NOT NULL AND i.uir_rating < 3 OR i.critical_incident_rating IS NOT NULL AND i.critical_incident_rating < 3 AS sec_procedures_low
   FROM sa_inspections_sp i
  WHERE i.deleted_at IS NULL
UNION ALL
 SELECT i.id,
    'planet-sports'::text AS client_kind,
    i.guard_id,
    i.guard_name,
    i.store_id AS detachment_id,
    i.sa_id,
    i.submitted_at,
    (EXISTS ( SELECT 1
           FROM jsonb_array_elements(i.uniform_hygiene_deviations) e(value)
          WHERE (e.value ->> 'type'::text) = 'haircut'::text)) AS haircut_flagged,
    (EXISTS ( SELECT 1
           FROM jsonb_array_elements(i.uniform_hygiene_deviations) e(value)
          WHERE (e.value ->> 'type'::text) = 'uniform'::text)) AS uniform_flagged,
    i.bearing_rating IS NOT NULL AND i.bearing_rating < 3 AS bearing_low,
    i.alertness_rating IS NOT NULL AND i.alertness_rating < 3 OR i.politeness_rating IS NOT NULL AND i.politeness_rating < 3 OR i.cellphone_compliance_rating IS NOT NULL AND i.cellphone_compliance_rating < 3 AS attitude_low,
    i.logbook_rating IS NOT NULL AND i.logbook_rating < 3 AS logbook_flagged,
    i.uir_rating IS NOT NULL AND i.uir_rating < 3 OR i.critical_incident_rating IS NOT NULL AND i.critical_incident_rating < 3 AS sec_procedures_low
   FROM sa_inspections_planet_sports_sp i
  WHERE i.deleted_at IS NULL;

grant select on public.v_inspection_deviations to authenticated, anon;

-- sa_other_activities_with_prev -------------------------------------------
-- 3rd arm reads sa_inspections_det (no filter in PR3b). Add deleted_at IS NULL.
-- Arms 1 (sa_soundoffs) and 2 (sa_inspections_sp) already filtered in PR3b — left verbatim.
create or replace view public.sa_other_activities_with_prev as
 WITH all_subs AS (
         SELECT sa_soundoffs.submitted_by,
            sa_soundoffs.submitted_at AS filed_at
           FROM sa_soundoffs
          WHERE sa_soundoffs.deleted_at IS NULL
        UNION ALL
         SELECT sa_inspections_sp.submitted_by,
            sa_inspections_sp.submitted_at
           FROM sa_inspections_sp
          WHERE sa_inspections_sp.deleted_at IS NULL
        UNION ALL
         SELECT sa_inspections_det.submitted_by,
            sa_inspections_det.submitted_at
           FROM sa_inspections_det
          WHERE sa_inspections_det.deleted_at IS NULL
        UNION ALL
         SELECT sa_critical_incidents.submitted_by,
            sa_critical_incidents.created_at
           FROM sa_critical_incidents
        UNION ALL
         SELECT sa_accessibility_reports.submitted_by,
            sa_accessibility_reports.created_at
           FROM sa_accessibility_reports
        UNION ALL
         SELECT sa_other_activities.submitted_by,
            sa_other_activities.created_at
           FROM sa_other_activities
        )
 SELECT id,
    sa_id,
    submitted_by,
    activity_date,
    category,
    time_in,
    time_out,
    detachment_id,
    description,
    findings,
    photo_url,
    created_at,
    latitude,
    longitude,
    travel_time_mins,
    time_spent_mins,
    actual_time_spent_mins,
    end_date,
    ( SELECT max(a.filed_at) AS max
           FROM all_subs a
          WHERE a.submitted_by = o.submitted_by AND a.filed_at < o.created_at) AS previous_activity_at
   FROM sa_other_activities o;

grant select on public.sa_other_activities_with_prev to authenticated, anon;

-- sa_last_submission_at(uuid) ---------------------------------------------
-- sa_inspections_det arm had no deleted_at filter in PR3b. Add it.
CREATE OR REPLACE FUNCTION public.sa_last_submission_at(p_submitted_by uuid)
 RETURNS timestamp with time zone
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  select max(filed_at) from (
    select submitted_at as filed_at from public.sa_soundoffs            where submitted_by = p_submitted_by and deleted_at is null
    union all
    select submitted_at                from public.sa_inspections_sp     where submitted_by = p_submitted_by and deleted_at is null
    union all
    select submitted_at                from public.sa_inspections_det    where submitted_by = p_submitted_by and deleted_at is null
    union all
    select created_at                  from public.sa_critical_incidents where submitted_by = p_submitted_by
    union all
    select created_at                  from public.sa_accessibility_reports where submitted_by = p_submitted_by
    union all
    select created_at                  from public.sa_other_activities   where submitted_by = p_submitted_by
  ) t;
$function$;

-- snapshot_kpis_for_date(date) --------------------------------------------
-- In last_insp_raw CTE the sa_inspections_planet_sports_sp arm had no filter.
-- Add where deleted_at is null to that arm. sa_inspections_sp arm already filtered — left verbatim.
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
     where deleted_at is null
    union all
    select store_id, submitted_at from sa_inspections_planet_sports_sp
     where deleted_at is null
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

-- snapshot_kpis_for_today() -----------------------------------------------
-- Same fix as above: add where deleted_at is null to the sa_inspections_planet_sports_sp
-- arm in last_insp_raw. sa_inspections_sp arm already filtered — left verbatim.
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
     where deleted_at is null
    union all
    select store_id, submitted_at from sa_inspections_planet_sports_sp
     where deleted_at is null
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

-- last_inspection_at_planet_sports_detachment(uuid) -----------------------
-- Add deleted_at IS NULL filter between WHERE store_id = p_detachment_id
-- and ORDER BY submitted_at DESC LIMIT 1.
CREATE OR REPLACE FUNCTION public.last_inspection_at_planet_sports_detachment(p_detachment_id uuid)
 RETURNS TABLE(last_inspection_at timestamp with time zone, last_inspection_id uuid)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT submitted_at, id FROM public.sa_inspections_planet_sports_sp
  WHERE store_id = p_detachment_id
    AND deleted_at IS NULL
  ORDER BY submitted_at DESC LIMIT 1;
$function$;
