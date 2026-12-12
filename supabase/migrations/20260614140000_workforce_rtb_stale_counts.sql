-- 20260614140000_workforce_rtb_stale_counts.sql
-- Per-site count of RTB-for-discipline guards whose latest non-cancelled RTB-type
-- movement is older than p_days (default 30) — i.e. stuck "for discipline" with no
-- recent movement. Drives the workforce-lens stale-RTB highlight (Task E5).
create or replace function public.workforce_rtb_stale_counts(p_days int default 30)
returns table(detachment_id uuid, n int)
language sql
security definer
set search_path to 'public'
as $$
  select e.detachment_id, count(*)::int as n
    from employees e
    join lateral (
      select g.effective_date from guard_movement_reports g
       where g.guard_id = e.id and g.review_status not in ('cancelled','withdrawn')
         and g.movement_type in ('awol_unverified','awol_confirmed','awol_notice_sent','under_investigation','suspended')
       order by g.effective_date desc limit 1
    ) lm on true
   where e.detachment_id is not null
     and e.status in ('under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent')
     and lm.effective_date < (now() at time zone 'Asia/Manila')::date - p_days
   group by e.detachment_id;
$$;

revoke execute on function public.workforce_rtb_stale_counts(int) from public, anon;
grant  execute on function public.workforce_rtb_stale_counts(int) to authenticated, service_role;
