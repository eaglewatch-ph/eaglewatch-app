-- 7th-Day Duty approval, PR C part 3: the payroll list. Plain list of the days management approved, for one client, one payroll batch and one period. No pay maths.
--
--   seven_day_payroll_rows(p_client_kind, p_batch_id, p_period_id)
--     the days whose LIVE link (superseded_at is null) carries an `approved` decision, with work_date inside the period's start_date / end_date, whose CURRENT detachment is in the
--     batch (detachments.batch_id) and whose client is p_client_kind. A superseded approval (a reopen, a void, a site change, a resubmission) is never listed; a day re-approved by a
--     second decision after a restore is attributed to that new decision. Returns ONE jsonb array built by a single statement (one snapshot, no paging, so no mix of reads from
--     before and after a decision and no row ceiling); each element: duty_id, guard_name, guard_code, detachment_name (snapshot at approval), work_date, shift, day_number,
--     reason_preset, reason_text, approved_by, approved_at. Order is total (guard name, work date, duty id).
--   A period that does not belong to the batch is refused (22023, constant message).
-- SECURITY INVOKER: the RLS of the seven_day tables decides what the caller sees (an SA sees only their sites' days, an approver every day). Grants: authenticated + service_role.
--
-- ROLLBACK: drop function if exists public.seven_day_payroll_rows(text, uuid, uuid);

create or replace function public.seven_day_payroll_rows(p_client_kind text, p_batch_id uuid, p_period_id uuid)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $fn$
declare
  v_start date;
  v_end   date;
begin
  if p_client_kind is null or p_client_kind not in ('mcdonalds', 'planet-sports') or p_batch_id is null or p_period_id is null then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  select p.start_date, p.end_date into v_start, v_end from public.payroll_periods p where p.id = p_period_id and p.batch_id = p_batch_id;
  if not found then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'duty_id', d.id, 'guard_name', e.full_name, 'guard_code', e.guard_code, 'detachment_name', l.detachment_name_snapshot, 'work_date', l.work_date,
             'shift', l.shift_snapshot, 'day_number', l.day_number_snapshot, 'reason_preset', s.reason_preset, 'reason_text', s.reason_text,
             'approved_by', coalesce((select pr.full_name from public.profiles pr where pr.id = c.decided_by_login),
                                     (select x.full_name from public.employees x where x.id = c.decided_by_employee), ''),
             'approved_at', c.created_at) order by e.full_name, l.work_date, d.id), '[]'::jsonb)
      from public.seven_day_duty_links l
      join public.seven_day_duties d on d.id = l.duty_id
      join public.seven_day_decisions c on c.id = l.decision_id and c.outcome = 'approved'
      join public.seven_day_submissions s on s.id = l.submission_id
      join public.employees e on e.id = d.guard_id
      join public.detachments dt on dt.id = d.detachment_id
     where l.superseded_at is null
       and l.work_date between v_start and v_end
       and dt.batch_id = p_batch_id
       and d.client_kind = p_client_kind);
end;
$fn$;
revoke all on function public.seven_day_payroll_rows(text, uuid, uuid) from public, anon;
grant execute on function public.seven_day_payroll_rows(text, uuid, uuid) to authenticated, service_role;
