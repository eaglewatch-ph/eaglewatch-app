-- 20260603_150100_cron_return_due_borrowed.sql
-- Spec B B2: nightly auto-return of borrowed guards whose expected_return has
-- passed. Catch-up over any missed days. Mirrors cron_materialize_due_requests
-- (SECURITY DEFINER, PHT date, batch loop). Returns the count returned.
--
-- expected_return is the LAST day on loan, so the guard is due home the
-- FOLLOWING day → fire once today (PHT) > expected_return.
create or replace function public.cron_return_due_borrowed()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_today date := (now() at time zone 'Asia/Manila')::date;
  v_count int := 0;
  r record;
begin
  for r in
    select id, guard_id, prior_detachment_id
    from public.guard_movement_reports
    where movement_type = 'on_duty_borrowed'
      and review_status = 'borrowed'
      and returned_at is null
      and expected_return is not null
      and expected_return < v_today
  loop
    update public.employees
       set status = 'on_duty', detachment_id = r.prior_detachment_id
     where id = r.guard_id and status = 'borrowed';
    update public.guard_movement_reports
       set returned_at = now()
     where id = r.id;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$function$;

-- Callers reach this only via pg_cron (definer context); lock down EXECUTE.
revoke execute on function public.cron_return_due_borrowed() from public, anon, authenticated;
grant  execute on function public.cron_return_due_borrowed() to service_role;

-- 16:05 UTC = 00:05 PHT (just after the requests-materialize cron at 16:00).
-- cron.schedule upserts by jobname, so re-applying is idempotent.
select cron.schedule(
  'borrowed-auto-return',
  '5 16 * * *',
  $cron$ select public.cron_return_due_borrowed(); $cron$
);
