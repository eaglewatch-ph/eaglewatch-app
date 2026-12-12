-- 20260614130000_workforce_lens_rpcs.sql
-- Workforce-lens server-side aggregates. Never ship row-level company data to
-- the browser (spec §12 #7) — these return per-detachment bucket COUNTS only.

-- 1) Live "Today" counts. DEPLOYED/TEMP-OUT/RTB from employees.detachment_id +
--    status; PERM-OUT best-effort from each separated guard's latest non-cancelled
--    movement detachment within a recency window (default 180 days).
create or replace function public.workforce_lens_live_counts(p_perm_window_days int default 180)
returns table(detachment_id uuid, bucket text, n int)
language sql
security definer
set search_path to 'public'
as $$
  -- active buckets: straight from employees.detachment_id
  select e.detachment_id,
         case
           when e.status in ('under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent') then 'rtb'
           when e.status in ('issued_assignment_order','on_duty','borrowed') then 'deployed'
           when e.status in ('on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
                             'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
                             'reserve','floating','quarantine','on_lockdown','no_transportation') then 'tempOut'
         end as bucket,
         count(*)::int as n
    from employees e
   where e.detachment_id is not null
     and e.status in (
       'issued_assignment_order','on_duty','borrowed',
       'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
       'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
       'reserve','floating','quarantine','on_lockdown','no_transportation',
       'under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent')
   group by e.detachment_id, 2

  union all

  -- perm-out: separated employees, last detachment from latest non-cancelled
  -- movement within the recency window.
  select last_mv.detachment_id, 'permOut' as bucket, count(*)::int as n
    from (
      select distinct on (g.guard_id) g.guard_id, g.detachment_id, g.effective_date
        from guard_movement_reports g
        join employees e on e.id = g.guard_id
       where e.status in ('dismissed','backout','resigned','awol_permanent','deceased')
         and g.review_status not in ('cancelled','withdrawn')
         and g.detachment_id is not null
       order by g.guard_id, g.effective_date desc, g.created_at desc
    ) last_mv
   where last_mv.effective_date >= (now() at time zone 'Asia/Manila')::date - p_perm_window_days
   group by last_mv.detachment_id;
$$;

-- 2) Historical entered-bucket counts over [p_start, p_end]. Bucket derived from
--    movement_type (mirror of lib/map-lenses/buckets.ts:bucketForMovementType).
create or replace function public.workforce_lens_history(p_start date, p_end date)
returns table(detachment_id uuid, bucket text, n int)
language sql
security definer
set search_path to 'public'
as $$
  select g.detachment_id,
         case
           when g.movement_type in ('assignment_order','request_back_to_duty','on_duty_borrowed','deployed') then 'deployed'
           when g.movement_type in ('on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
                                    'on_paternity_leave','on_training_leave','on_educational_leave','on_201_completion_leave') then 'tempOut'
           when g.movement_type in ('awol_unverified','awol_confirmed','awol_notice_sent','under_investigation','suspended') then 'rtb'
           when g.movement_type in ('resigned','dismissed','backout','awol_permanent') then 'permOut'
         end as bucket,
         count(*)::int as n
    from guard_movement_reports g
   where g.detachment_id is not null
     and g.review_status not in ('cancelled','withdrawn')
     and g.effective_date between p_start and p_end
     and g.movement_type in (
       'assignment_order','request_back_to_duty','on_duty_borrowed','deployed',
       'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
       'on_paternity_leave','on_training_leave','on_educational_leave','on_201_completion_leave',
       'awol_unverified','awol_confirmed','awol_notice_sent','under_investigation','suspended',
       'resigned','dismissed','backout','awol_permanent')
   group by g.detachment_id, 2;
$$;

-- Gated by the calling server action (requireAdmin + canViewSection). Grant to
-- authenticated; deny anon/public.
revoke execute on function public.workforce_lens_live_counts(int) from public, anon;
grant  execute on function public.workforce_lens_live_counts(int) to authenticated, service_role;
revoke execute on function public.workforce_lens_history(date, date) from public, anon;
grant  execute on function public.workforce_lens_history(date, date) to authenticated, service_role;

-- Supporting index for the history range scan + the perm-out latest-movement scan.
create index if not exists idx_gmr_effdate_det on guard_movement_reports (effective_date, detachment_id);
create index if not exists idx_gmr_guard_effdate on guard_movement_reports (guard_id, effective_date desc);
