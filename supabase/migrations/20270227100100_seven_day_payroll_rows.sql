-- 7th-Day Duty approval, PR C part 3: the payroll list. Plain list of the days management approved, for one client, one payroll batch and one period. No pay maths.
--
--   seven_day_payroll_rows(p_client_kind, p_batch_id, p_period_id)
--     the days whose LIVE link (superseded_at is null) carries an `approved` decision, with work_date inside the period's start_date / end_date, whose CURRENT detachment is in the
--     batch (detachments.batch_id) and whose client is p_client_kind. A superseded approval (a reopen, a void, a site change, a resubmission) is never listed; a day re-approved by a
--     second decision after a restore is attributed to that new decision. Columns: guard, code, detachment (snapshot at approval), date, shift, day number, reason preset + text,
--     approved by, approved at. Order is total (guard name, work date, duty id) so paged reads are stable.
--   A period that does not belong to the batch is refused (22023, constant message).
-- SECURITY INVOKER: the RLS of the seven_day tables decides what the caller sees (an SA sees only their sites' days, an approver every day). Grants: authenticated + service_role.
--
-- ROLLBACK: drop function if exists public.seven_day_payroll_rows(text, uuid, uuid);

create or replace function public.seven_day_payroll_rows(p_client_kind text, p_batch_id uuid, p_period_id uuid)
returns table (duty_id uuid, guard_name text, guard_code text, detachment_name text, work_date date, shift text, day_number int,
               reason_preset text, reason_text text, approved_by text, approved_at timestamptz)
language plpgsql stable security invoker set search_path = ''
as $fn$
#variable_conflict use_column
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
  return query
  select d.id, e.full_name, e.guard_code, l.detachment_name_snapshot, l.work_date, l.shift_snapshot, l.day_number_snapshot, s.reason_preset, s.reason_text,
         coalesce((select pr.full_name from public.profiles pr where pr.id = c.decided_by_login),
                  (select x.full_name from public.employees x where x.id = c.decided_by_employee), ''),
         c.created_at
    from public.seven_day_duty_links l
    join public.seven_day_duties d on d.id = l.duty_id
    join public.seven_day_decisions c on c.id = l.decision_id and c.outcome = 'approved'
    join public.seven_day_submissions s on s.id = l.submission_id
    join public.employees e on e.id = d.guard_id
    join public.detachments dt on dt.id = d.detachment_id
   where l.superseded_at is null
     and l.work_date between v_start and v_end
     and dt.batch_id = p_batch_id
     and d.client_kind = p_client_kind
   order by e.full_name, l.work_date, d.id;
end;
$fn$;
revoke all on function public.seven_day_payroll_rows(text, uuid, uuid) from public, anon;
grant execute on function public.seven_day_payroll_rows(text, uuid, uuid) to authenticated, service_role;
