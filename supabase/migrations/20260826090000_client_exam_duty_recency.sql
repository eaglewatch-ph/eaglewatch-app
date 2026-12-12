-- Duty recency per guard, for the client exam roster.
--
-- The exam summary needs to answer "is this guard still working for this
-- client?" — a question `employees.detachment_id` cannot be trusted with. It
-- lags in BOTH directions:
--   • [name removed] ([code removed]) and [name removed] ([code removed]) were pointed at Abiva / Planet Sports
--     while working McDonald's stores every week — they ARE McDonald's relievers.
--   • [name removed] ([code removed]) was pointed at a McDonald's store for weeks after moving to
--     a Shell site.
-- Actual duty is the reliable signal, so the roster compares the guard's most
-- recent duty day AT this client against their most recent duty day ANYWHERE.
--
-- SECURITY INVOKER (the default) on purpose — same as client_exam_duty_stores:
-- RLS on dtr_entries still applies, so a supervisor cannot widen their own
-- scope by calling this.
create or replace function public.client_exam_duty_recency(p_client_id uuid)
returns table(employee_id uuid, last_client_day date, last_any_day date)
language sql
stable
set search_path to 'public', 'pg_temp'
as $function$
  select
    d.guard_id,
    max(d.work_date) filter (where det.client_id = p_client_id) as last_client_day,
    max(d.work_date)                                            as last_any_day
  from public.dtr_entries d
  join public.detachments det on det.id = d.detachment_id
  where d.guard_id is not null
    and d.status = 'present'
  group by d.guard_id
$function$;

comment on function public.client_exam_duty_recency(uuid) is
  'Per guard: last present-duty day at the given client, and last present-duty day anywhere. Used by the client exam roster to decide whether a guard still works for the client.';

grant execute on function public.client_exam_duty_recency(uuid) to authenticated;
grant execute on function public.client_exam_duty_recency(uuid) to service_role;
