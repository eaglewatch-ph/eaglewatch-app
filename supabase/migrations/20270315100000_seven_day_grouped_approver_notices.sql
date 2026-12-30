-- 7th-Day Duty: the approvers get one "waiting for approval" notice per submitter and delivery run, not one per guard.
--
-- WHY: seven_day_deliver grouped `submitted` / `resubmitted` events by submission, and a submission covers one guard. A Security Assistant who sends reasons for several guards therefore
-- made one notice per guard for every approver.
-- NOW: the group key of those two events is the submitter (login and employee identity set, the pair that decides which approvers are left out, so one group has one exclusion list), falling
-- back to the submission id. While seven_day_control.deliver_errors holds any attempt the key is the submission id again, so an erroring submission is retried and given up on its own and never
-- takes the sender's other reasons with it; the first run that completes empties the memory and groups again. The notice payload also carries `guard_count`, `case_count` (distinct guard,
-- client and streak start among the waiting days), `guards` and `more` (the shape of `created`), `submitted_by_name`, and `sa_id`: the Security Assistant of every site among the waiting
-- days, null when a site has none or they differ. One case reads and links as before.
--
-- NO REPEATS: the grouping differs from run to run (an error, the cursor put back by hand, a notice kind switched off), so no single event id can say what a notice already held. These two
-- notices are built PER APPROVER from the events whose day still waits and that no earlier notice of the same kind to that approver covers. A notice covers the ids in its payload `event_ids`;
-- one written before this migration has none and covers the events of one submission, the one of the event its `event_id` names, sent before the notice was written. The `event_id` of a new notice is the first id it covers (still the unique
-- key, and no earlier notice can hold it). So a replay tells each approver only the reasons they were never told about, which for an approver added since is every reason still waiting.
--
-- Unchanged: every other event and arm, the cursor, the limits, the attempt counts (still remembered by a group's first event id), the recipients, the existing payload keys, language,
-- volatility, SECURITY DEFINER, `set search_path = ''` and the grants. `submitted` and `resubmitted` stay separate notices.
--
-- Known limits: after an error in any group, waiting notices are one per submission until a run completes; a run cut at its event limit can split one submitter into two notices; an
-- approver whose earlier notice row was deleted is told again on a replay.
--
-- ROLLBACK: re-run the function of 20270302100100_seven_day_deliver_where_id.sql (seven_day_deliver) and the "3b. one group -> its notices" block of
-- 20270227100000_seven_day_duty_delivery.sql (seven_day_deliver_group), each with its revoke / grant lines.
SET LOCAL lock_timeout = '5s';

create or replace function public.seven_day_deliver(p_limit int default 200)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_ctl      record;
  v_cursor   bigint;
  v_hi       bigint;
  v_at       timestamptz;
  v_backlog  int := 0;
  v_events   int := 0;
  v_notices  int := 0;
  v_disabled int := 0;
  v_gave     int := 0;
  v_gave_ids bigint[] := '{}'::bigint[];
  v_g        record;
  v_cur      bigint;
  v_state    text;
  v_errored  boolean := false;
begin
  if auth.uid() is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_limit is null or p_limit not between 1 and 1000 then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('seven_day_deliver', 0)) then
    return jsonb_build_object('busy', true);
  end if;
  -- every event writer has committed (or not started) once the SHARE lock is ours, so the cursor can never pass an id that is still in an open transaction; then the control row
  begin
    perform set_config('lock_timeout', '5s', true);
    lock table public.seven_day_events in share mode;
    select c.* into v_ctl from public.seven_day_control c for update;
  exception when lock_not_available or deadlock_detected then
    return jsonb_build_object('busy', true);
  end;

  begin
    v_cursor := v_ctl.delivered_through_event_id;
    if v_cursor is null then
      -- first run: only events younger than 7 days are delivered; older ones are skipped as backlog
      select coalesce(max(e.id), 0) into v_cursor from public.seven_day_events e where e.at < now() - interval '7 days';
      select count(*)::int into v_backlog from public.seven_day_events e where e.id <= v_cursor;
    end if;

    select max(x.id) into v_hi from (select e.id from public.seven_day_events e where e.id > v_cursor order by e.id limit p_limit) x;
    if v_hi is not null then
      -- a writer transaction shares one `at`: never split its group across two runs
      select e.at into v_at from public.seven_day_events e where e.id = v_hi;
      select max(e.id) into v_hi from public.seven_day_events e where e.id > v_cursor and (e.id <= v_hi or e.at = v_at);

      for v_g in
        select e.event,
               case e.event
                 when 'created' then coalesce(e.detachment_id::text, '') || '|' || e.at::text
                 when 'submitted' then coalesce(case when v_ctl.deliver_errors = '{}'::jsonb then s.submitted_by_login::text || '|' || s.submitted_by_employee_set::text end, e.submission_id::text)
                 when 'resubmitted' then coalesce(case when v_ctl.deliver_errors = '{}'::jsonb then s.submitted_by_login::text || '|' || s.submitted_by_employee_set::text end, e.submission_id::text)
                 when 'approved' then e.at::text || '|' || coalesce(e.actor_login::text, '')
                 when 'returned' then e.at::text || '|' || coalesce(e.actor_login::text, '')
                 when 'rejected' then e.at::text || '|' || coalesce(e.actor_login::text, '')
                 when 'reopened' then e.at::text || '|' || coalesce(e.actor_login::text, '')
                 when 'restored' then coalesce(d.guard_id::text, '') || '|' || coalesce(e.detachment_id::text, '') || '|' || e.at::text
                 when 'site_changed' then coalesce(d.guard_id::text, '') || '|' || coalesce(e.detachment_id::text, '') || '|' || e.at::text
                 when 'overdue' then coalesce(d.guard_id::text, '') || '|' || coalesce(e.detachment_id::text, '') || '|' || e.at::text
                 when 'voided' then coalesce(d.guard_id::text, '') || '|' || coalesce(e.detachment_id::text, '') || '|' || e.at::text
                 when 'advance_submitted' then e.advance_request_id::text
                 when 'advance_resubmitted' then e.advance_request_id::text
                 when 'advance_applied' then coalesce(e.advance_request_id, e.duty_id)::text
                 else e.id::text
               end as gkey,
               array_agg(e.id order by e.id) as ids
          from public.seven_day_events e
          left join public.seven_day_duties d on d.id = e.duty_id
          left join public.seven_day_submissions s on s.id = e.submission_id
         where e.id > v_cursor and e.id <= v_hi
         group by 1, 2
         order by min(e.id)
      loop
        v_cur := v_g.ids[1];
        v_events := v_events + cardinality(v_g.ids);
        if v_g.event in ('site_merged', 'evidence_changed', 'expired') then
          continue;
        end if;
        if coalesce((v_ctl.deliver_errors -> v_cur::text ->> 'attempts')::int, 0) >= 5 then
          v_gave := v_gave + 1;
          v_gave_ids := v_gave_ids || v_cur;
          continue;
        end if;
        if not coalesce((select r.enabled from public.notification_registry r where r.source = 'personal' and r.key = 'seven_day.' || v_g.event), false) then
          v_disabled := v_disabled + 1;
          continue;
        end if;
        v_notices := v_notices + public.seven_day_deliver_group(v_g.event, v_g.ids);
      end loop;
    end if;

    update public.seven_day_control
       set delivered_through_event_id = coalesce(v_hi, v_cursor), deliver_errors = '{}'::jsonb
     where id;
  exception when others then
    v_state := sqlstate;
    v_errored := true;
  end;

  if v_errored then
    -- the run rolled back (notices and cursor); remember THIS group's attempt next to the attempts of every other erroring group, so each of them is given up after 5 attempts
    if v_cur is not null then
      update public.seven_day_control
         set deliver_errors = jsonb_set(deliver_errors, array[v_cur::text],
               jsonb_build_object('attempts', coalesce((deliver_errors -> v_cur::text ->> 'attempts')::int, 0) + 1, 'sqlstate', v_state))
       where id;
    end if;
    return jsonb_build_object('busy', false, 'events', 0, 'notices', 0, 'skipped_backlog', 0, 'skipped_disabled', 0, 'gave_up', 0, 'gave_up_events', '[]'::jsonb,
                              'errors', jsonb_build_array(v_state));
  end if;
  return jsonb_build_object('busy', false, 'events', v_events, 'notices', v_notices, 'skipped_backlog', v_backlog, 'skipped_disabled', v_disabled, 'gave_up', v_gave,
                            'gave_up_events', to_jsonb(v_gave_ids), 'errors', '[]'::jsonb);
end;
$fn$;
revoke all on function public.seven_day_deliver(int) from public, anon, authenticated;
grant execute on function public.seven_day_deliver(int) to service_role;

create or replace function public.seven_day_deliver_group(p_event text, p_ids bigint[])
returns int
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_first    record;
  v_s        record;
  v_sub      record;
  v_duties   uuid[];
  v_eids     bigint[];
  v_rec      uuid[];
  v_excl     uuid[] := '{}'::uuid[];
  v_payload  jsonb;
  v_guards   jsonb;
  v_req      uuid;
  v_subid    uuid;
  v_items    jsonb := '[]'::jsonb;
  v_n        int := 0;
begin
  select e.* into v_first from public.seven_day_events e where e.id = p_ids[1];

  if p_event in ('created', 'restored', 'site_changed', 'overdue') then
    -- the days still waiting for a reason (an overdue event only for the waiting period it is about), regrouped by each day's CURRENT site: that site's SAs, those days only
    for v_s in
      select d.detachment_id, min(e.id) as eid, array_agg(d.id order by d.work_date, d.id) as duty_ids
        from public.seven_day_events e join public.seven_day_duties d on d.id = e.duty_id
       where e.id = any (p_ids) and d.status in ('pending_sa', 'returned')
         and (p_event <> 'overdue' or e.pending_since is not distinct from d.pending_since)
       group by d.detachment_id
       order by min(e.id)
    loop
      v_rec := public.seven_day_site_sa_logins(v_s.detachment_id);
      if cardinality(v_rec) = 0 then
        continue;
      end if;
      v_payload := public.seven_day_notice_payload(v_s.duty_ids, null) || jsonb_build_object('event_id', v_s.eid);
      if p_event = 'created' then
        with g as (
          select d.guard_id, e.full_name as name, min(d.work_date) as first_work_date, max(d.work_date) as last_work_date
            from public.seven_day_duties d join public.employees e on e.id = d.guard_id
           where d.id = any (v_s.duty_ids) group by d.guard_id, e.full_name
        )
        select jsonb_build_object(
                 'guards', coalesce((select jsonb_agg(jsonb_build_object('guard_id', x.guard_id, 'name', x.name, 'first_work_date', x.first_work_date, 'last_work_date', x.last_work_date))
                                       from (select * from g order by g.name, g.guard_id limit 20) x), '[]'::jsonb),
                 'more', greatest((select count(*) from g) - 20, 0),
                 'guard_count', (select count(*) from g))
          into v_guards;
        v_payload := v_payload || v_guards;
      end if;
      v_items := v_items || (select jsonb_agg(jsonb_build_object('r', r, 'payload', v_payload)) from unnest(v_rec) r);
    end loop;

  elsif p_event in ('submitted', 'resubmitted') then
    -- the approvers, minus the logins of the submitter (the group is one submitter, or one submission while attempts are remembered)
    select s.submitted_by_login, s.submitted_by_employee_set into v_sub from public.seven_day_submissions s where s.id = v_first.submission_id;
    if found then
      v_excl := array[v_sub.submitted_by_login]
             || coalesce((select array_agg(l) from (select e.user_id as l from public.employees e where e.id = any (v_sub.submitted_by_employee_set)
                                                     union select unnest(e.linked_user_ids) from public.employees e where e.id = any (v_sub.submitted_by_employee_set)) q
                           where l is not null), '{}'::uuid[]);
    end if;
    for v_s in select a as login from unnest(public.seven_day_approver_logins()) a where a <> all (v_excl)
    loop
      -- only the days still waiting on THIS submission (a reason decided or superseded before delivery makes no notice) that this approver has not been told about: an earlier notice of the
      -- same kind lists its events in `event_ids`; one without that key is about one submission (that of its `event_id` event, read by primary key), and only what was sent before it
      select coalesce(array_agg(d.id order by d.work_date, d.id), '{}'::uuid[]), coalesce(array_agg(e.id order by e.id), '{}'::bigint[]) into v_duties, v_eids
        from public.seven_day_events e join public.seven_day_duties d on d.id = e.duty_id
       where e.id = any (p_ids) and d.status = 'for_approval' and d.current_submission_id = e.submission_id
         and not exists (select 1 from public.notifications n
                          where n.recipient_id = v_s.login and n.kind = 'seven_day.' || p_event and n.kind like 'seven_day.%'
                            and case when n.payload ? 'event_ids' then n.payload -> 'event_ids' @> to_jsonb(e.id)
                                     else n.created_at >= e.at and n.payload ->> 'guard_id' = d.guard_id::text
                                          and e.submission_id = (select f.submission_id from public.seven_day_events f where f.id = (n.payload ->> 'event_id')::bigint) end);
      if cardinality(v_duties) = 0 then
        continue;
      end if;
      v_payload := public.seven_day_notice_payload(v_duties, null);
      -- the group is one submitter: the guards (the shape of `created`), the cases (a guard's streak), who sent them, and the one SA of every site among these days (the approvals page's ?sa= id), else null
      with g as (
        select d.guard_id, e.full_name as name, min(d.work_date) as first_work_date, max(d.work_date) as last_work_date
          from public.seven_day_duties d join public.employees e on e.id = d.guard_id
         where d.id = any (v_duties) group by d.guard_id, e.full_name
      ), sa as (
        select ds.employee_id
          from public.seven_day_duties d join public.detachment_supervisors ds on ds.detachment_id = d.detachment_id and ds.position = 'Security Assistant'
         where d.id = any (v_duties)
         group by ds.employee_id
        having count(distinct d.id) = (v_payload ->> 'day_count')::int
      )
      select jsonb_build_object(
               'guards', coalesce((select jsonb_agg(jsonb_build_object('guard_id', x.guard_id, 'name', x.name, 'first_work_date', x.first_work_date, 'last_work_date', x.last_work_date))
                                     from (select * from g order by g.name, g.guard_id limit 20) x), '[]'::jsonb),
               'more', greatest((select count(*) from g) - 20, 0),
               'guard_count', (select count(*) from g),
               'case_count', (select count(*) from (select distinct d.guard_id, d.client_kind, d.streak_start from public.seven_day_duties d where d.id = any (v_duties)) c),
               'submitted_by_name',(select e.full_name from public.seven_day_submissions s join public.employees e on e.id = s.submitted_by_employee where s.id = v_first.submission_id),
               'sa_id', (select case when count(*) = 1 then (array_agg(sa.employee_id))[1] end from sa))
        into v_guards;
      -- keyed by the FIRST event it covers: no earlier notice can hold that id, and the unique index still guards a race
      v_payload := v_payload || v_guards || jsonb_build_object('event_ids', to_jsonb(v_eids), 'event_id', v_eids[1]);
      v_items := v_items || jsonb_build_object('r', v_s.login, 'payload', v_payload);
    end loop;

  elsif p_event in ('advance_submitted', 'advance_resubmitted', 'advance_applied') then
    if p_event in ('advance_submitted', 'advance_resubmitted') then
      -- the group is every event of the request: the one that matters is the event of the submission now waiting (a request returned and sent again twice has an older one too)
      select a.id, e.submission_id into v_req, v_subid
        from public.seven_day_events e join public.seven_day_advance_requests a on a.id = e.advance_request_id
       where e.id = any (p_ids) and a.status = 'for_approval' and a.current_submission_id = e.submission_id
       order by e.id limit 1;
      if v_req is null then
        return 0;
      end if;
      v_payload := public.seven_day_notice_payload(null, v_req);
    else
      -- advance_applied: the request was matched to a duty day; the payload says what state it was in. Only while the day is still in that state (same status, same submission):
      -- a day decided, returned or sent again since makes no notice, so no copy can describe a state that is gone
      select coalesce(array_agg(e.duty_id order by e.id) filter (where e.duty_id is not null), '{}'::uuid[]) into v_duties
        from public.seven_day_events e join public.seven_day_duties d on d.id = e.duty_id
       where e.id = any (p_ids) and d.status = e.to_status and d.current_submission_id is not distinct from e.submission_id;
      if cardinality(v_duties) = 0 then
        return 0;
      end if;
      v_payload := public.seven_day_notice_payload(v_duties, v_first.advance_request_id) || jsonb_build_object('applied_status', v_first.to_status);
    end if;
    select s.submitted_by_login, s.submitted_by_employee_set into v_sub from public.seven_day_submissions s where s.id = coalesce(v_subid, v_first.submission_id);
    if found then
      v_excl := array[v_sub.submitted_by_login]
             || coalesce((select array_agg(l) from (select e.user_id as l from public.employees e where e.id = any (v_sub.submitted_by_employee_set)
                                                     union select unnest(e.linked_user_ids) from public.employees e where e.id = any (v_sub.submitted_by_employee_set)) q
                           where l is not null), '{}'::uuid[]);
    end if;
    v_rec := coalesce((select array_agg(a) from unnest(public.seven_day_approver_logins()) a where a <> all (v_excl)), '{}'::uuid[]);
    v_payload := v_payload || jsonb_build_object('event_id', p_ids[1]);
    v_items := (select coalesce(jsonb_agg(jsonb_build_object('r', r, 'payload', v_payload)), '[]'::jsonb) from unnest(v_rec) r);

  elsif p_event in ('approved', 'returned', 'rejected', 'reopened') then
    -- one notice per (submitter, site), from the decided days that submitter can read: a notice never spans two sites, so its detachment_id is true for every day it counts
    for v_s in
      select s.submitted_by_login as login,
             case when row_number() over (partition by s.submitted_by_login order by min(e.id)) = 1 then p_ids[1] else min(e.id) end as eid,
             coalesce(array_agg(d.id order by d.work_date, d.id) filter (where d.id is not null), '{}'::uuid[]) as duty_ids,
             (array_agg(e.advance_request_id) filter (where e.advance_request_id is not null))[1] as req
        from public.seven_day_events e
        join public.seven_day_submissions s on s.id = e.submission_id
        left join public.seven_day_duties d on d.id = e.duty_id
        left join public.seven_day_advance_requests a on a.id = e.advance_request_id
       where e.id = any (p_ids)
         and public.seven_day_user_can_read(s.submitted_by_login, coalesce(d.detachment_id, a.detachment_id), coalesce(d.work_date, a.expected_date))
       group by s.submitted_by_login, coalesce(d.detachment_id, a.detachment_id)
       order by min(e.id)
    loop
      v_payload := public.seven_day_notice_payload(case when cardinality(v_s.duty_ids) > 0 then v_s.duty_ids end, case when cardinality(v_s.duty_ids) = 0 then v_s.req end)
                   || jsonb_build_object('outcome', p_event, 'event_id', v_s.eid);
      v_items := v_items || jsonb_build_object('r', v_s.login, 'payload', v_payload);
    end loop;

  elsif p_event = 'voided' then
    -- only a day that had been decided; the submitter and the decider, each from the decided days they can still read
    for v_s in
      with x as (
        select s.submitted_by_login as login, d.id as duty_id, d.work_date, d.detachment_id, e.from_status, e.id as eid
          from public.seven_day_events e join public.seven_day_submissions s on s.id = e.submission_id join public.seven_day_duties d on d.id = e.duty_id
         where e.id = any (p_ids) and e.from_status in ('approved', 'rejected')
        union
        select c.decided_by_login, d.id, d.work_date, d.detachment_id, e.from_status, e.id
          from public.seven_day_events e join public.seven_day_decisions c on c.id = e.decision_id join public.seven_day_duties d on d.id = e.duty_id
         where e.id = any (p_ids) and e.from_status in ('approved', 'rejected')
      )
      select x.login, case when row_number() over (partition by x.login order by min(x.eid)) = 1 then p_ids[1] else min(x.eid) end as eid, array_agg(x.duty_id order by x.work_date, x.duty_id) as duty_ids,
             case when count(distinct x.from_status) = 1 then min(x.from_status) end as was
        from x
       where public.seven_day_user_can_read(x.login, x.detachment_id, x.work_date)
       group by x.login, x.detachment_id
       order by min(x.eid)
    loop
      v_payload := public.seven_day_notice_payload(v_s.duty_ids, null) || jsonb_build_object('was', v_s.was, 'event_id', v_s.eid);
      v_items := v_items || jsonb_build_object('r', v_s.login, 'payload', v_payload);
    end loop;

  elsif p_event = 'repeat' then
    v_payload := jsonb_build_object('guard_id', v_first.guard_id, 'guard_name', (select e.full_name from public.employees e where e.id = v_first.guard_id),
                                    'event_month', v_first.event_month, 'event_id', p_ids[1]);
    v_items := (select coalesce(jsonb_agg(jsonb_build_object('r', p.id, 'payload', v_payload)), '[]'::jsonb)
                  from public.profiles p
                 where p.status = 'active'
                   and ('discipline' = any (coalesce(p.admin_classifications, '{}'::text[]))
                        or ('discipline' = any (coalesce(p.manager_classifications, '{}'::text[])) and public.has_admin_tier_role(p.roles))));
  else
    return 0;
  end if;

  if jsonb_array_length(v_items) = 0 then
    return 0;
  end if;
  insert into public.notifications (recipient_id, kind, payload)
  select (i ->> 'r')::uuid, 'seven_day.' || p_event, i -> 'payload'
    from jsonb_array_elements(v_items) i
  on conflict (recipient_id, (payload ->> 'event_id')) where kind like 'seven_day.%' do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$fn$;
revoke all on function public.seven_day_deliver_group(text, bigint[]) from public, anon, authenticated, service_role;
