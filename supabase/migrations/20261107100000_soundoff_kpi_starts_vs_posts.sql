-- 20261107100000_soundoff_kpi_starts_vs_posts.sql
--
-- The sound-off compliance KPI now means "guards who started a shift against the posts the detachment is authorised to fill".
--
-- Why: the old KPI divided ALL guard_soundoffs rows (start + end + day_off) by dtr_entries rows, so every stored day read 175-198%.
-- DTR rows are themselves created by sound-offs (trg_upsert_dtr), so that denominator can never reveal a missed sound-off. The per-store
-- 7-day figure on the detachment health card had the same flaw and its 70% alert could not fire.
--
-- Definition (owner's choice), for one detachment and one PHT day:
--   started = count of distinct (guard_id, shift) among type = 'start', deleted_at IS NULL sound-offs filed that PHT day there
--   posts   = regular_ds_count + regular_ns_count + augment_ds_count + augment_ns_count of that day's demand_snapshots row (each coalesced to 0)
--   counted = least(started, posts)  -- capped per store per day, so extra starts at one store cannot hide a miss at another
--   A day with no demand_snapshots row for the detachment is left out completely (numerator and denominator).
--   percentage = 100.0 * sum(counted) / sum(posts), NULL when sum(posts) = 0.
--
-- Pools (sub-detachments; hard rule h16, same reading as readSnapshotAtom in lib/demand/snapshot-read.ts). Staffing is read per pool and a
-- sub gets no verdict. For each demand_snapshots row of the requested detachment i:
--   * pool_detachment_id is another id (i is a SUB that day): the day is skipped, posts and started both.
--   * pool_detachment_id = i (a stamped MAIN): posts = pool_reg_ds + pool_reg_ns + pool_aug_ds + pool_aug_ns (each coalesced to 0), and the
--     starts are counted across the MEMBERS that day (every detachment whose demand_snapshots row for that date has pool_detachment_id = i,
--     which includes i): the same (guard, shift) starting at two members counts once.
--   * pool_detachment_id NULL (a legacy row): the row's own regular + augment DS + NS columns, member = i only.
--   is_sub = the detachment's LATEST snapshot row in the window is pooled under another detachment. The caller shows no verdict for it.
--   Summing posts / started over McDonalds + Planet Sports (the two snapshot functions and the backfill below, which read only posts and
--   started) never double counts: a sub's days are skipped, and a main counts its members' starts once, against the pool's posts.
--
--   1. soundoff_starts_vs_posts(p_detachment_ids, p_from, p_to) -> (detachment_id, posts, started, on_soundoff, is_sub). The ONLY place the formula
--      lives. posts and started are the window sums per detachment, and started is the CAPPED figure (sum of least(started, posts) per
--      day), so 100.0 * started / posts is the percentage. One row per id, including ids with nothing (0, 0). on_soundoff = the
--      detachment's client is McDonalds or Planet Sports, OR the detachment (for a pool main, also a member stamped to it on that
--      sound-off's PHT day) has any live sound-off filed in the window: a site that is not
--      on sound-off stays blank instead of reading 0%, while a McDo/PS store with no starts must read 0% to match the KPI.
--      LANGUAGE sql STABLE SECURITY INVOKER, empty search_path. EXECUTE for service_role only (the app calls it through the admin client
--      after its own role and scope gates, because demand_snapshots RLS admits only the admin tier and supervisors).
--   2. snapshot_kpis_for_today() / snapshot_kpis_for_date(date): ONLY the soundoff_compliance_pct_mcdo_ps block changes (it reads the new
--      function over the McDonalds + Planet Sports detachments for that one day). Every other KPI, SECURITY DEFINER, SET search_path
--      and the grants are a verbatim replay of 20261106120000 (today) and 20261105100000 (date).
--   3. Backfill: one UPDATE of the existing soundoff_compliance_pct_mcdo_ps rows in kpi_daily_snapshots to the new definition for their
--      day; a day with no post data becomes NULL (value is nullable). It deliberately does NOT call snapshot_kpis_for_date(): that upserts
--      every KPI and would overwrite the others with today's values. It touches only rows that exist, so it is a no-op on an empty database.
--   4. sp_inspection_monthly_scores(...): the upper bound of the optional window is now EXCLUSIVE (u.inspected_at < p_to, was <=). An
--      approved correction can write a Start at exactly HH:MM:00 (sa_correction_reviewer_time), so a visit can sit exactly on the next
--      Start; it belongs to the next duty ([start, nextStart), matching inspectionInDutyWindow in lib/soundoff/inspection-links.ts).
--      Everything else (SET search_path, SECURITY INVOKER, STABLE, grants) is a verbatim replay of 20261106120000. sp_last_inspected_by_store
--      is left alone.
--
-- Rollback: DROP FUNCTION public.soundoff_starts_vs_posts(uuid[], date, date) after restoring snapshot_kpis_for_today() from
--   20261106120000_sp_visit_rollups_kpi_soundoff.sql and snapshot_kpis_for_date(date) from 20261105100000_sp_inspected_at.sql, and restore
--   sp_inspection_monthly_scores(...) from 20261106120000 (inclusive p_to). The OLD
--   backfilled values are not recoverable from this file (they were 175-198% and meaningless anyway); a copy of the production rows is
--   saved separately before this is applied.

CREATE OR REPLACE FUNCTION public.soundoff_starts_vs_posts(
  p_detachment_ids uuid[],
  p_from date,
  p_to date
) RETURNS TABLE(detachment_id uuid, posts bigint, started bigint, on_soundoff boolean, is_sub boolean)
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
  SET search_path = ''
AS $function$
  SELECT i.id AS detachment_id,
         COALESCE(w.posts, 0)::bigint AS posts,
         COALESCE(w.counted, 0)::bigint AS started,
         (COALESCE(c.name IN ('McDonalds', 'Planet Sports'), false)
          OR EXISTS (
               SELECT 1
                 FROM public.guard_soundoffs g
                WHERE g.detachment_id = i.id
                  AND g.deleted_at IS NULL
                  AND g.submitted_at >= (p_from::timestamp AT TIME ZONE 'Asia/Manila')
                  AND g.submitted_at <  ((p_to + 1)::timestamp AT TIME ZONE 'Asia/Manila')
             )
          -- A pool main whose sound-offs are filed only at its subs: a live sound-off of any type in the window at a detachment stamped to i
          -- on that sound-off's PHT day (the same date-specific membership the numerator uses; i itself is stamped to i on a main day).
          OR EXISTS (
               SELECT 1
                 FROM public.guard_soundoffs g
                 JOIN public.demand_snapshots m
                   ON m.detachment_id = g.detachment_id
                  AND m.pool_detachment_id = i.id
                  AND m.snapshot_date = (g.submitted_at AT TIME ZONE 'Asia/Manila')::date
                WHERE g.deleted_at IS NULL
                  AND g.submitted_at >= (p_from::timestamp AT TIME ZONE 'Asia/Manila')
                  AND g.submitted_at <  ((p_to + 1)::timestamp AT TIME ZONE 'Asia/Manila')
             )) AS on_soundoff,
         COALESCE((SELECT l.pool_detachment_id IS NOT NULL AND l.pool_detachment_id <> i.id
                     FROM public.demand_snapshots l
                    WHERE l.detachment_id = i.id
                      AND l.snapshot_date >= p_from
                      AND l.snapshot_date <= p_to
                    ORDER BY l.snapshot_date DESC
                    LIMIT 1), false) AS is_sub
    FROM (SELECT DISTINCT u.id FROM unnest(p_detachment_ids) AS u(id)) i
    LEFT JOIN public.detachments d ON d.id = i.id
    LEFT JOIN public.clients c ON c.id = d.client_id
    LEFT JOIN LATERAL (
      SELECT sum(x.posts) AS posts,
             sum(least(x.started, x.posts)) AS counted
        FROM (
          -- Same reading as lib/demand/snapshot-read.ts readSnapshotAtom: a stamped MAIN row reads the pool_* columns and counts starts at
          -- every member of its pool that day; a legacy (unstamped) row reads its own columns and counts only its own starts.
          SELECT (CASE WHEN ds.pool_detachment_id IS NULL
                       THEN COALESCE(ds.regular_ds_count, 0) + COALESCE(ds.regular_ns_count, 0)
                            + COALESCE(ds.augment_ds_count, 0) + COALESCE(ds.augment_ns_count, 0)
                       ELSE COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0)
                            + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0)
                  END)::bigint AS posts,
                 (SELECT count(*)
                    FROM (SELECT DISTINCT g.guard_id, g.shift
                            FROM public.guard_soundoffs g
                           WHERE g.type = 'start'
                             AND g.deleted_at IS NULL
                             AND g.submitted_at >= (ds.snapshot_date::timestamp AT TIME ZONE 'Asia/Manila')
                             AND g.submitted_at <  ((ds.snapshot_date + 1)::timestamp AT TIME ZONE 'Asia/Manila')
                             AND (   (ds.pool_detachment_id IS NULL AND g.detachment_id = i.id)
                                  OR (ds.pool_detachment_id = i.id
                                      AND g.detachment_id IN (SELECT m.detachment_id
                                                                FROM public.demand_snapshots m
                                                               WHERE m.snapshot_date = ds.snapshot_date
                                                                 AND m.pool_detachment_id = i.id)))
                         ) s) AS started
            FROM public.demand_snapshots ds
           WHERE ds.detachment_id = i.id
             AND ds.snapshot_date >= p_from
             AND ds.snapshot_date <= p_to
             AND (ds.pool_detachment_id IS NULL OR ds.pool_detachment_id = i.id)
        ) x
    ) w ON true;
$function$;

REVOKE ALL ON FUNCTION public.soundoff_starts_vs_posts(uuid[], date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.soundoff_starts_vs_posts(uuid[], date, date) TO service_role;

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
     AND (p_to IS NULL OR u.inspected_at < p_to)
   GROUP BY 1
   ORDER BY 1;
$function$;

-- Grants restated (CREATE OR REPLACE keeps ACLs): as in 20261106120000; prod ACL is {postgres, service_role, authenticated}.
REVOKE ALL ON FUNCTION public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz) TO authenticated, service_role;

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

  -- 2. soundoff_compliance_pct_mcdo_ps: guards who STARTED a shift on d (distinct guard + shift, trashed rows out) against the
  -- authorised posts in demand_snapshots, capped per store, over the McDonalds + Planet Sports stores. The formula lives only in
  -- soundoff_starts_vs_posts(). NULL when no store has post data for the day.
  select case when sum(s.posts) > 0
              then 100.0 * sum(s.started) / sum(s.posts)
              else null end
    into v_sound_pct
    from public.soundoff_starts_vs_posts(
           array(select dd.id from detachments dd
                   join clients c on c.id = dd.client_id
                  where c.name in ('McDonalds', 'Planet Sports')),
           d, d) s;

  -- 3. open_guard_requests_count — STRUCTURALLY FLAT (live count, current value for every d).
  select count(*)::int into v_open_gr
    from guard_requests where status in ('pending','flagged');

  -- 4. sa_stores_overdue_count (McDonald's only) — DATE-RELATIVE to d.
  with mcdo_dets as (
    select dd.id from detachments dd
      join clients c on c.id = dd.client_id
     where c.name = 'McDonalds'
       and dd.status = 'single_post'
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
     where (inspected_at at time zone 'Asia/Manila')::date <= d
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

  -- KPI 7: DAR compliance %.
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

  -- soundoff_compliance_pct_mcdo_ps: guards who STARTED a shift today (distinct guard + shift, trashed rows out) against the
  -- authorised posts in demand_snapshots, capped per store, over the McDonalds + Planet Sports stores. The formula lives only in
  -- soundoff_starts_vs_posts(). NULL when no store has post data for the day.
  select case when sum(s.posts) > 0
              then 100.0 * sum(s.started) / sum(s.posts)
              else null end
    into v_sound_pct
    from public.soundoff_starts_vs_posts(
           array(select dd.id from detachments dd
                   join clients c on c.id = dd.client_id
                  where c.name in ('McDonalds', 'Planet Sports')),
           v_today, v_today) s;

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
REVOKE ALL ON FUNCTION public.snapshot_kpis_for_date(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_kpis_for_date(date) TO service_role;
REVOKE ALL ON FUNCTION public.snapshot_kpis_for_today() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_kpis_for_today() TO service_role;

-- Backfill: recompute ONLY the soundoff_compliance_pct_mcdo_ps rows that already exist, each for its own day, with the same function the
-- two snapshot functions use. Not snapshot_kpis_for_date(): that upserts every KPI and would overwrite the others with today's values.
-- A day with no post data (no demand_snapshots rows for the McDonalds + Planet Sports stores) becomes NULL. Touches existing rows only,
-- so on an empty database (replay) it changes nothing. The old values cannot be restored from this file (see Rollback above).
UPDATE public.kpi_daily_snapshots k
   SET value = (SELECT CASE WHEN sum(s.posts) > 0
                            THEN 100.0 * sum(s.started) / sum(s.posts)
                            ELSE NULL END
                  FROM public.soundoff_starts_vs_posts(a.ids, k.day, k.day) s)
  FROM (SELECT COALESCE(array_agg(dd.id), '{}'::uuid[]) AS ids
          FROM public.detachments dd
          JOIN public.clients c ON c.id = dd.client_id
         WHERE c.name IN ('McDonalds', 'Planet Sports')) a
 WHERE k.kpi_key = 'soundoff_compliance_pct_mcdo_ps';
