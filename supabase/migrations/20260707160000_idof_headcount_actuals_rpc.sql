-- Read-only aggregation for the "Manhour change without IDOF" anomaly: distinct
-- ON-DUTY guard count per detachment per day, over a date window. dtr_entries is
-- the canonical per-guard-per-day record (derived from sound-offs/DAR/SA); we
-- count status='present' rows only (day_off etc. are not "deployed"). Gated +
-- definer like the consecutive-streak RPCs so it works without granting the app
-- broad dtr_entries read and never leaks to anon/inactive accounts.
create or replace function public.get_idof_headcount_actuals(
  p_start date,
  p_end   date
) returns table (
  detachment_id uuid,
  work_date     date,
  present_count integer
)
language plpgsql security definer stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select d.detachment_id, d.work_date, count(distinct d.guard_id)::int as present_count
    from public.dtr_entries d
    where d.detachment_id is not null
      and d.status = 'present'
      and d.work_date between p_start and p_end
    group by d.detachment_id, d.work_date;
end;
$$;

revoke all on function public.get_idof_headcount_actuals(date, date) from public, anon;
grant execute on function public.get_idof_headcount_actuals(date, date) to authenticated, service_role;
