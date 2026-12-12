-- 20260614140100_workforce_live_counts_borrowed_at_host.sql
-- Adds p_borrowed_at_host to workforce_lens_live_counts (Task E6). When true,
-- 'borrowed' guards are plotted at their HOST detachment (latest on_duty_borrowed
-- movement's borrowed_to_detachment_id) instead of employees.detachment_id; all
-- other buckets are unchanged. Drop the old 1-arg signature first so PostgREST has
-- exactly one function of this name (no overload ambiguity on the no-arg call).
drop function if exists public.workforce_lens_live_counts(int);

create or replace function public.workforce_lens_live_counts(
  p_perm_window_days int default 180,
  p_borrowed_at_host boolean default false
)
returns table(detachment_id uuid, bucket text, n int)
language sql
security definer
set search_path to 'public'
as $$
  -- active buckets, with optional borrowed-at-host plotting. The lateral attaches
  -- only for 'borrowed' guards, so the common (flag-off) path stays cheap.
  select s.plot_det as detachment_id, s.bucket, count(*)::int as n
  from (
    select
      case
        when p_borrowed_at_host and e.status = 'borrowed'
          then coalesce(lm.borrowed_to_detachment_id, e.detachment_id)
        else e.detachment_id
      end as plot_det,
      case
        when e.status in ('under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent') then 'rtb'
        when e.status in ('issued_assignment_order','on_duty','borrowed') then 'deployed'
        when e.status in ('on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
                          'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
                          'reserve','floating','quarantine','on_lockdown','no_transportation') then 'tempOut'
      end as bucket
    from employees e
    left join lateral (
      select g.borrowed_to_detachment_id from guard_movement_reports g
       where g.guard_id = e.id and g.movement_type = 'on_duty_borrowed'
         and g.review_status not in ('cancelled','withdrawn')
       order by g.effective_date desc, g.created_at desc limit 1
    ) lm on (e.status = 'borrowed')
    where e.detachment_id is not null
      and e.status in (
        'issued_assignment_order','on_duty','borrowed',
        'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
        'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
        'reserve','floating','quarantine','on_lockdown','no_transportation',
        'under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent')
  ) s
  where s.plot_det is not null
  group by s.plot_det, s.bucket

  union all

  -- perm-out: separated employees, last detachment from latest non-cancelled
  -- movement within the recency window (unchanged from the base RPC).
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

revoke execute on function public.workforce_lens_live_counts(int, boolean) from public, anon;
grant  execute on function public.workforce_lens_live_counts(int, boolean) to authenticated, service_role;
