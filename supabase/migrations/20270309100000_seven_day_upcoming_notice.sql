-- 7th-Day Duty: tell the site's SA when a guard is on day 6 of straight duty, about a day before the 7th (issue 388).
--
--   seven_day_notify_upcoming()   service_role only, called by the 15-minute delivery cron. One in-app notice per guard and streak (kind `seven_day.upcoming`), written from the CURRENT
--                                 streak view; no seven_day_events row, no cursor. Returns {notices, guards, no_sa[, disabled]}: no_sa = eligible guards whose site has no SA login.
--   registry row                  `personal` / `seven_day.upcoming`: enabled, in-app only (an admin can turn email on per notice in Settings).
--
-- Who is told about: a current streak of exactly 6 duty days whose start is observed (the rest rule), on a site of a covered client, whose latest duty is today (PHT), or was
-- yesterday on any shift but a day shift, and for whose expected 7th day no advance request is open or decided. That latest duty must still be live at the same site.
-- Recipients: the SAs of the guard's site only (seven_day_site_sa_logins, the audience of `seven_day.created`). Not supervisors, not approvers.
-- Once per guard per streak: event_id = 'upcoming:<guard>:<expected 7th day>' under the existing (recipient_id, event_id) unique index, so a re-run adds nothing.
--
-- ROLLBACK: drop function if exists public.seven_day_notify_upcoming();
--   delete from public.notification_registry where source = 'personal' and key = 'seven_day.upcoming';

SET LOCAL lock_timeout = '5s';

create or replace function public.seven_day_notify_upcoming()
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_today  date := (now() at time zone 'Asia/Manila')::date;
  v_result jsonb;
begin
  if auth.uid() is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from public.seven_day_control c where c.activated_at is not null) then
    return jsonb_build_object('notices', 0, 'guards', 0, 'no_sa', 0);
  end if;
  if not coalesce((select r.enabled from public.notification_registry r where r.source = 'personal' and r.key = 'seven_day.upcoming'), false) then
    return jsonb_build_object('notices', 0, 'guards', 0, 'no_sa', 0, 'disabled', true);
  end if;

  with eligible as (
    select s.guard_id, e.full_name as guard_name, public.seven_day_client_kind(s.detachment_id) as client_kind,
           s.detachment_id, d.name as detachment_name, s.latest_work_date + 1 as expected_date
      from public.v_dtr_duty_streak_current s
      join public.employees e on e.id = s.guard_id
      join public.detachments d on d.id = s.detachment_id
     where s.current_duty_streak = 6
       -- only a streak whose start is observed (ACTIONABLE_EVIDENCE, lib/fatigue/fatigue-rules.ts): for `unknown`, the day before the run is older than the site's DTR filing,
       -- so no record of a rest day could exist and the count would claim a 6th day the data cannot support
       and s.streak_start_evidence in ('rested', 'filing_gap')
       -- a night duty dated yesterday is still running past midnight; a day-shift row from yesterday is too late for this notice
       and (s.latest_work_date = v_today or (s.latest_work_date = v_today - 1 and s.shift is distinct from 'DS'))
       and public.seven_day_client_kind(s.detachment_id) is not null
       -- the streak view lags up to 5 minutes: the latest duty must still be live at this site and shift. If it was corrected since, say nothing now; a run after the refresh tells the right site
       and exists (select 1 from public.dtr_entries t where t.guard_id = s.guard_id and t.work_date = s.latest_work_date
                      and t.status = 'present' and t.detachment_id = s.detachment_id and t.shift is not distinct from s.shift)
       -- any request still on the books for that day (waiting, returned or decided) means the SA already asked
       and not exists (select 1 from public.seven_day_advance_requests a
                        where a.guard_id = s.guard_id and a.expected_date = s.latest_work_date + 1 and a.status not in ('expired', 'used'))
  ),
  -- the SA logins are worked out once per site, not once per guard
  sites as materialized (
    select x.detachment_id, public.seven_day_site_sa_logins(x.detachment_id) as logins
      from (select distinct detachment_id from eligible) x
  ),
  ins as (
    insert into public.notifications (recipient_id, kind, payload)
    select r.login, 'seven_day.upcoming',
           jsonb_build_object(
             'event_id', 'upcoming:' || g.guard_id || ':' || g.expected_date,
             'guard_id', g.guard_id,
             'guard_name', g.guard_name,
             'client_kind', g.client_kind,
             'detachment_id', g.detachment_id,
             'detachment_name', g.detachment_name,
             'first_work_date', g.expected_date,
             'last_work_date', g.expected_date,
             'day_count', 1)
      from eligible g
      join sites s on s.detachment_id = g.detachment_id
     cross join lateral unnest(s.logins) as r(login)
    on conflict (recipient_id, (payload ->> 'event_id')) where kind like 'seven_day.%' do nothing
    returning 1
  )
  select jsonb_build_object(
           'notices', (select count(*) from ins),
           'guards', (select count(*) from eligible),
           'no_sa', (select count(*) from eligible g join sites s on s.detachment_id = g.detachment_id where cardinality(s.logins) = 0))
    into v_result;
  return v_result;
end;
$fn$;
revoke all on function public.seven_day_notify_upcoming() from public, anon, authenticated;
grant execute on function public.seven_day_notify_upcoming() to service_role;

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
values
  ('personal', 'seven_day.upcoming', '7th-day duty: guard on day 6',
   'A guard at your site is on a 6th straight duty day. Arrange a reliever for the next day, or send an advance request. One notice per guard.',
   'Compliance & Discipline', 'medium', true, true, '{in_app}', true, '[{"t":"retain"}]', '2026-12-23', false)
on conflict (source, key) do nothing;
