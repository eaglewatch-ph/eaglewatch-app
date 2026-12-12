-- client_exam_duty_stores — which of a client's stores each guard actually
-- worked inside a date range, aggregated in the database.
--
-- The exam summary needs this twice over: to label a fixed reliever's row
-- ("Eastwood / Blueridge" instead of the single assigned store) and to detect
-- who is a reliever at all — McDonald's guard rows carry a NULL
-- employees.position, so the position-based test finds nobody.
--
-- Done as an RPC rather than a PostgREST read because the raw shape is ~11k
-- dtr_entries rows per quarter for McDonald's alone (which PostgREST would
-- also cap at max-rows=1000 per page); the aggregate is ~2 rows per guard.
--
-- SECURITY INVOKER: dtr_entries RLS still applies, so this exposes nothing the
-- caller could not already read row-by-row.
create or replace function public.client_exam_duty_stores(
  p_client_id uuid,
  p_start     date,
  p_end       date
)
returns table (employee_id uuid, detachment_id uuid, days bigint)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select d.guard_id, d.detachment_id, count(*)::bigint
  from public.dtr_entries d
  join public.detachments det on det.id = d.detachment_id
  where det.client_id = p_client_id
    and d.work_date between p_start and p_end
    and d.guard_id is not null
    and d.status = 'present'
  group by d.guard_id, d.detachment_id
$$;

comment on function public.client_exam_duty_stores(uuid, date, date) is
  'Distinct (guard, detachment) duty pairs with day counts for a client inside a date range — powers the exam summary reliever/covered-store labels.';

grant execute on function public.client_exam_duty_stores(uuid, date, date) to authenticated;
grant execute on function public.client_exam_duty_stores(uuid, date, date) to service_role;
