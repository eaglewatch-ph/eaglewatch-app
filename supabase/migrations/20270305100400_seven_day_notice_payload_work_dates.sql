-- 7th-Day Duty notices: the payload of a notice now lists the exact work dates it covers (`work_dates`, sorted, distinct), next to first_work_date / last_work_date / day_count.
--
-- WHY: seven_day_deliver_group groups decided days by submitter and site with no requirement that the dates are consecutive (days 5 and 7 of a month make ONE notice), and the
-- payload kept only the first date, the last date and a count. The email sweep re-checks read access before every send; with only the two ends it had to guess the days in between,
-- so a recipient whose dated coverage matched exactly the decided days (5th and 7th, not the 6th) had a legitimate email skipped and stamped for good.
-- NOW: the payload carries the real dates (an advance request: its one expected date), so the sweep checks those and no others. Notices queued before this migration have no `work_dates`
-- and keep the old handling in the sweep.
--
-- Nothing else changes: the body is the one from 20270227100000_seven_day_duty_delivery.sql plus the `work_dates` key; language, volatility, SECURITY DEFINER,
-- `set search_path = ''` and the grants (revoked from every role; only the SECURITY DEFINER routines that call it can run it) are carried over.
--
-- ROLLBACK: re-run the "3. the payload of a notice" block of 20270227100000_seven_day_duty_delivery.sql (the same function without the `work_dates` key).
SET LOCAL lock_timeout = '5s';

create or replace function public.seven_day_notice_payload(p_duties uuid[], p_request uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $fn$
declare
  v_guard  uuid;
  v_client text;
  v_det    uuid;
  v_duty   uuid;
  v_wmin   date;
  v_wmax   date;
  v_days   int := 0;
  v_dates  date[];
begin
  if p_request is not null then
    select a.guard_id, a.client_kind, a.detachment_id, a.expected_date, a.expected_date, 1, array[a.expected_date]
      into v_guard, v_client, v_det, v_wmin, v_wmax, v_days, v_dates
      from public.seven_day_advance_requests a where a.id = p_request;
  else
    select min(d.work_date), max(d.work_date), count(*)::int,
           (array_agg(d.guard_id order by d.work_date, d.id))[1], (array_agg(d.client_kind order by d.work_date, d.id))[1],
           (array_agg(d.id order by d.work_date, d.id))[1], (array_agg(d.detachment_id order by d.work_date, d.id))[1],
           array_agg(distinct d.work_date order by d.work_date)
      into v_wmin, v_wmax, v_days, v_guard, v_client, v_duty, v_det, v_dates
      from public.seven_day_duties d where d.id = any (p_duties);
  end if;
  return jsonb_build_object(
    'guard_id', v_guard,
    'guard_name', (select e.full_name from public.employees e where e.id = v_guard),
    'client_kind', v_client,
    'detachment_id', v_det,
    'detachment_name', (select dt.name from public.detachments dt where dt.id = v_det),
    'duty_id', v_duty,
    'advance_request_id', p_request,
    'first_work_date', v_wmin,
    'last_work_date', v_wmax,
    'day_count', v_days,
    'work_dates', to_jsonb(v_dates));
end;
$fn$;
revoke all on function public.seven_day_notice_payload(uuid[], uuid) from public, anon, authenticated, service_role;
