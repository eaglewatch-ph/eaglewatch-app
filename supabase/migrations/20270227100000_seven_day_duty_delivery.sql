-- 7th-Day Duty approval, PR C part 1: in-app delivery of the notices (no outbox; the events table is the queue).
--
--   seven_day_deliver(p_limit)   service_role only. Reads seven_day_events after seven_day_control.delivered_through_event_id, groups them into ONE notice per (group, recipient),
--                                resolves the recipients NOW from current access, inserts the notices and moves the cursor in the SAME transaction.
--   user-parameterised access helpers (service_role only), the database mirror of the caller-bound rules of 20270221100100 / 20270118140000, for an explicit login:
--     seven_day_user_is_approver(user)            active, admin tier, reports-sa VIEW and EDIT right          (can_view_reports_sa_section + can_edit_reports_sa_section)
--     seven_day_user_is_site_sa(user, detachment) active, NOT admin tier, `sa` role, the site is in actor_scope_detachment_ids(user)
--     seven_day_user_can_read(user, detachment, date)  an admin with the VIEW right, else the site-scope arm on the day's CURRENT detachment (admin precedence: an admin is judged by the admin row alone)
--   private (no session grant): seven_day_site_sa_logins, seven_day_approver_logins, seven_day_deliver_group.
--
-- Recipients (resolved at delivery; the notice is skipped when nobody qualifies):
--   created / restored / site_changed / overdue   the SAs of the day's CURRENT site, only for days still pending_sa / returned
--   submitted / resubmitted / advance_submitted / advance_resubmitted / advance_applied   the approvers, EXCLUDING the submitter's login and every login of the employees in
--                                                  submitted_by_employee_set (the identity rule of the decide routines)
--   approved / returned / rejected / reopened     the submitter of each decided submission, only while seven_day_user_can_read holds for them on at least one of the decided days
--   voided (of an approved or rejected day)       the submitter and the decider, each only while seven_day_user_can_read holds
--   repeat                                        the discipline audience: active profiles with the `discipline` admin classification, or the `discipline` manager classification
--                                                  AND an admin-tier role. This is lib/discipline/nudge-core.ts resolveDisciplineRecipients (NUDGE_TARGETS: class_admin + class_manager
--                                                  `discipline`) as resolved by profileFilterFor in lib/notifications/resolve-audience.ts.
-- Grouping (one writer transaction = one `at`): created -> (site, at); submitted / resubmitted -> submission; decisions -> (at, actor): one decide call is ONE group, so a submitter whose
-- two submissions were decided together is told once; restored / site_changed / overdue / voided -> (guard, site, at); advance_* -> the request; repeat -> the event.
-- Notice payload.event_id = the group's smallest event id (the dedupe key with the recipient). The payload holds ids, dates and names, never a reason or note.
--
-- Failure: the whole run (every group of the window) is one sub-block, so a failing group rolls the run back and the cursor stays; the failing group's first event id, the attempt count
-- and the SQLSTATE are stored on seven_day_control. After 5 attempts on the same group it is skipped (reported as gave_up) and the cursor moves on.
-- A disabled registry row sends nothing for its group but the cursor still moves (silence must not build a backlog).
--
-- Registry: the 15 `personal` `seven_day.*` rows are enabled here (channels stay in_app; an admin turns email on per notice in Settings). Their audience is the `retain` marker: the
-- recipients are computed here, not by the registry, and Settings must not flag the rows as reaching nobody.
--
-- ROLLBACK: update public.notification_registry set enabled = false, audience = '[]' where source = 'personal' and key like 'seven_day.%';
--   drop function if exists public.seven_day_deliver(int), public.seven_day_deliver_group(text, bigint[]), public.seven_day_site_sa_logins(uuid), public.seven_day_approver_logins(),
--     public.seven_day_user_can_read(uuid, uuid, date), public.seven_day_user_is_site_sa(uuid, uuid), public.seven_day_user_is_approver(uuid);
--   drop index if exists public.notifications_seven_day_dedupe_idx;
--   alter table public.seven_day_control drop column if exists deliver_error_event_id, drop column if exists deliver_attempts, drop column if exists deliver_error_sqlstate;

alter table public.seven_day_control
  add column if not exists deliver_error_event_id bigint,
  add column if not exists deliver_attempts int not null default 0,
  add column if not exists deliver_error_sqlstate text;

create unique index if not exists notifications_seven_day_dedupe_idx
  on public.notifications (recipient_id, (payload ->> 'event_id'))
  where kind like 'seven_day.%';

-- 1. access helpers for an explicit login
create or replace function public.seven_day_user_is_approver(p_user uuid)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(
    exists (
      select 1 from public.profiles p
       where p.id = p_user and p.status = 'active' and public.has_admin_tier_role(p.roles)
         and public.doc201_admin_can_view_section(p.id, 'reports-sa')
         and (p.roles && array['super_admin', 'department_manager']::text[]
              or exists (select 1 from unnest(p.admin_classifications) as cls(c)
                          where not exists (select 1 from public.admin_section_restrictions r
                                             where r.classification = cls.c and r.section_key = 'reports-sa' and r.restricted_action in ('all', 'write'))))
    ), false)
$fn$;
revoke all on function public.seven_day_user_is_approver(uuid) from public, anon, authenticated;
grant execute on function public.seven_day_user_is_approver(uuid) to service_role;

create or replace function public.seven_day_user_is_site_sa(p_user uuid, p_detachment_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(
    exists (
      select 1 from public.profiles p
       where p.id = p_user and p.status = 'active' and not public.has_admin_tier_role(p.roles)
         and 'sa' = any (coalesce(p.roles, '{}'::text[]))
         and p_detachment_id = any (public.actor_scope_detachment_ids(p_user))
    ), false)
$fn$;
revoke all on function public.seven_day_user_is_site_sa(uuid, uuid) from public, anon, authenticated;
grant execute on function public.seven_day_user_is_site_sa(uuid, uuid) to service_role;

create or replace function public.seven_day_user_can_read(p_user uuid, p_detachment_id uuid, p_work_date date)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(
    (select case when public.has_admin_tier_role(p.roles) then public.doc201_admin_can_view_section(p.id, 'reports-sa')
                 else p_detachment_id = any (public.actor_scope_detachment_ids(p.id)) end
       from public.profiles p where p.id = p_user and p.status = 'active'), false)
$fn$;
revoke all on function public.seven_day_user_can_read(uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.seven_day_user_can_read(uuid, uuid, date) to service_role;

-- 2. candidate lists, narrowed first (cheap) and then judged by the helpers above (the truth)
create or replace function public.seven_day_site_sa_logins(p_detachment_id uuid)
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(distinct c.u) filter (where public.seven_day_user_is_site_sa(c.u, p_detachment_id)), '{}'::uuid[])
    from (
      select x.u
        from (
          select e.user_id as u from public.detachment_supervisors ds join public.employees e on e.id = ds.employee_id where ds.detachment_id = p_detachment_id
          union all
          select unnest(e.linked_user_ids) from public.detachment_supervisors ds join public.employees e on e.id = ds.employee_id where ds.detachment_id = p_detachment_id
          union all
          select e.user_id from public.sa_store_assignments sa join public.employees e on e.id = sa.sa_id join public.stores s on s.id = sa.store_id where s.detachment_id = p_detachment_id
          union all
          select unnest(e.linked_user_ids) from public.sa_store_assignments sa join public.employees e on e.id = sa.sa_id join public.stores s on s.id = sa.store_id where s.detachment_id = p_detachment_id
          union all
          select e.user_id from public.sa_client_heads h join public.employees e on e.id = h.employee_id join public.detachments d on d.client_id = h.client_id where d.id = p_detachment_id
          union all
          select unnest(e.linked_user_ids) from public.sa_client_heads h join public.employees e on e.id = h.employee_id join public.detachments d on d.client_id = h.client_id where d.id = p_detachment_id
        ) x
       where x.u is not null
    ) c
$fn$;
revoke all on function public.seven_day_site_sa_logins(uuid) from public, anon, authenticated, service_role;

create or replace function public.seven_day_approver_logins()
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(array_agg(p.id), '{}'::uuid[])
    from public.profiles p
   where p.status = 'active' and public.has_admin_tier_role(p.roles) and public.seven_day_user_is_approver(p.id)
$fn$;
revoke all on function public.seven_day_approver_logins() from public, anon, authenticated, service_role;

-- 3. one group -> its notices. Returns the number of notice rows inserted (0 when nobody qualifies or every row exists already).
create or replace function public.seven_day_deliver_group(p_event text, p_ids bigint[])
returns int
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_first    record;
  v_duties   uuid[];
  v_qual     uuid[];
  v_rec      uuid[] := '{}'::uuid[];
  v_excl     uuid[] := '{}'::uuid[];
  v_sub      record;
  v_guard    uuid;
  v_client   text;
  v_det      uuid;
  v_duty     uuid;
  v_wmin     date;
  v_wmax     date;
  v_days     int := 0;
  v_payload  jsonb;
  v_guards   jsonb;
  v_n        int := 0;
begin
  select e.* into v_first from public.seven_day_events e where e.id = p_ids[1];
  select coalesce(array_agg(e.duty_id order by e.id) filter (where e.duty_id is not null), '{}'::uuid[]) into v_duties from public.seven_day_events e where e.id = any (p_ids);

  select min(d.work_date), max(d.work_date), count(*)::int,
         (array_agg(d.guard_id order by d.work_date, d.id))[1], (array_agg(d.client_kind order by d.work_date, d.id))[1],
         (array_agg(d.id order by d.work_date, d.id))[1], (array_agg(d.detachment_id order by d.work_date, d.id))[1]
    into v_wmin, v_wmax, v_days, v_guard, v_client, v_duty, v_det
    from public.seven_day_duties d where d.id = any (v_duties);
  if v_first.advance_request_id is not null then
    select a.guard_id, a.client_kind, a.detachment_id, a.expected_date, a.expected_date, 1
      into v_guard, v_client, v_det, v_wmin, v_wmax, v_days
      from public.seven_day_advance_requests a where a.id = v_first.advance_request_id;
  end if;
  if p_event = 'repeat' then
    v_guard := v_first.guard_id;
  end if;

  v_payload := jsonb_build_object(
    'guard_id', v_guard,
    'guard_name', (select e.full_name from public.employees e where e.id = v_guard),
    'client_kind', v_client,
    'detachment_id', v_det,
    'detachment_name', (select dt.name from public.detachments dt where dt.id = v_det),
    'duty_id', v_duty,
    'advance_request_id', v_first.advance_request_id,
    'first_work_date', v_wmin,
    'last_work_date', v_wmax,
    'day_count', v_days,
    'event_month', v_first.event_month,
    'was', v_first.from_status);

  if p_event in ('created', 'restored', 'site_changed', 'overdue') then
    -- the SAs of each qualifying day's CURRENT site; a day that is no longer waiting for a reason makes no notice
    select coalesce(array_agg(d.id), '{}'::uuid[]) into v_qual from public.seven_day_duties d where d.id = any (v_duties) and d.status in ('pending_sa', 'returned');
    select coalesce(array_agg(distinct u), '{}'::uuid[]) into v_rec
      from (select unnest(public.seven_day_site_sa_logins(x.detachment_id)) as u
              from (select distinct d.detachment_id from public.seven_day_duties d where d.id = any (v_qual)) x) y;
    if p_event = 'created' then
      with g as (
        select d.guard_id, e.full_name as name, min(d.work_date) as first_work_date, max(d.work_date) as last_work_date
          from public.seven_day_duties d join public.employees e on e.id = d.guard_id
         where d.id = any (v_qual) group by d.guard_id, e.full_name
      )
      select jsonb_build_object(
               'guards', coalesce((select jsonb_agg(jsonb_build_object('guard_id', x.guard_id, 'name', x.name, 'first_work_date', x.first_work_date, 'last_work_date', x.last_work_date))
                                     from (select * from g order by g.name, g.guard_id limit 20) x), '[]'::jsonb),
               'more', greatest((select count(*) from g) - 20, 0),
               'guard_count', (select count(*) from g))
        into v_guards;
      v_payload := v_payload || v_guards;
    end if;

  elsif p_event in ('submitted', 'resubmitted', 'advance_submitted', 'advance_resubmitted', 'advance_applied') then
    select s.submitted_by_login, s.submitted_by_employee_set into v_sub from public.seven_day_submissions s where s.id = v_first.submission_id;
    if found then
      v_excl := array[v_sub.submitted_by_login]
             || coalesce((select array_agg(l) from (select e.user_id as l from public.employees e where e.id = any (v_sub.submitted_by_employee_set)
                                                     union select unnest(e.linked_user_ids) from public.employees e where e.id = any (v_sub.submitted_by_employee_set)) q
                           where l is not null), '{}'::uuid[]);
    end if;
    v_rec := coalesce((select array_agg(a) from unnest(public.seven_day_approver_logins()) a where a <> all (v_excl)), '{}'::uuid[]);

  elsif p_event in ('approved', 'returned', 'rejected', 'reopened') then
    v_payload := v_payload || jsonb_build_object('outcome', p_event);
    select coalesce(array_agg(q.login), '{}'::uuid[]) into v_rec
      from (
        select s.submitted_by_login as login
          from public.seven_day_events e
          join public.seven_day_submissions s on s.id = e.submission_id
          left join public.seven_day_duties d on d.id = e.duty_id
          left join public.seven_day_advance_requests a on a.id = e.advance_request_id
         where e.id = any (p_ids)
         group by s.submitted_by_login
        having bool_or(public.seven_day_user_can_read(s.submitted_by_login, coalesce(d.detachment_id, a.detachment_id), coalesce(d.work_date, a.expected_date)))
      ) q;

  elsif p_event = 'voided' then
    -- only a day that had been decided; the submitter and the decider, each while they can still read the day
    select coalesce(array_agg(distinct x.login), '{}'::uuid[]) into v_rec
      from (
        select s.submitted_by_login as login, d.detachment_id, d.work_date
          from public.seven_day_events e join public.seven_day_submissions s on s.id = e.submission_id join public.seven_day_duties d on d.id = e.duty_id
         where e.id = any (p_ids) and e.from_status in ('approved', 'rejected')
        union all
        select c.decided_by_login, d.detachment_id, d.work_date
          from public.seven_day_events e join public.seven_day_decisions c on c.id = e.decision_id join public.seven_day_duties d on d.id = e.duty_id
         where e.id = any (p_ids) and e.from_status in ('approved', 'rejected')
      ) x
     where public.seven_day_user_can_read(x.login, x.detachment_id, x.work_date);

  elsif p_event = 'repeat' then
    select coalesce(array_agg(p.id), '{}'::uuid[]) into v_rec
      from public.profiles p
     where p.status = 'active'
       and ('discipline' = any (coalesce(p.admin_classifications, '{}'::text[]))
            or ('discipline' = any (coalesce(p.manager_classifications, '{}'::text[])) and public.has_admin_tier_role(p.roles)));
  else
    return 0;
  end if;

  if cardinality(v_rec) = 0 then
    return 0;
  end if;
  insert into public.notifications (recipient_id, kind, payload)
  select r, 'seven_day.' || p_event, v_payload || jsonb_build_object('event_id', p_ids[1])
    from unnest(v_rec) r
  on conflict (recipient_id, (payload ->> 'event_id')) where kind like 'seven_day.%' do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$fn$;
revoke all on function public.seven_day_deliver_group(text, bigint[]) from public, anon, authenticated, service_role;

-- 4. the delivery run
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
  v_g        record;
  v_cur      bigint;
  v_state    text;
  v_errored   boolean := false;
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
  select c.* into v_ctl from public.seven_day_control c for update;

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
                 when 'submitted' then e.submission_id::text
                 when 'resubmitted' then e.submission_id::text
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
         where e.id > v_cursor and e.id <= v_hi
         group by 1, 2
         order by min(e.id)
      loop
        v_cur := v_g.ids[1];
        v_events := v_events + cardinality(v_g.ids);
        if v_g.event in ('site_merged', 'evidence_changed', 'expired') then
          continue;
        end if;
        if v_ctl.deliver_error_event_id = v_cur and v_ctl.deliver_attempts >= 5 then
          v_gave := v_gave + 1;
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
       set delivered_through_event_id = coalesce(v_hi, v_cursor), deliver_error_event_id = null, deliver_attempts = 0, deliver_error_sqlstate = null;
  exception when others then
    v_state := sqlstate;
    v_errored := true;
  end;

  if v_errored then
    -- the run rolled back (notices and cursor); remember which group errored so a group that keeps erroring is given up after 5 attempts
    update public.seven_day_control
       set deliver_error_event_id = v_cur,
           deliver_attempts = case when deliver_error_event_id is not distinct from v_cur then deliver_attempts + 1 else 1 end,
           deliver_error_sqlstate = v_state;
    return jsonb_build_object('busy', false, 'events', 0, 'notices', 0, 'skipped_backlog', 0, 'skipped_disabled', 0, 'gave_up', 0, 'errors', jsonb_build_array(v_state));
  end if;
  return jsonb_build_object('busy', false, 'events', v_events, 'notices', v_notices, 'skipped_backlog', v_backlog, 'skipped_disabled', v_disabled, 'gave_up', v_gave,
                            'errors', '[]'::jsonb);
end;
$fn$;
revoke all on function public.seven_day_deliver(int) from public, anon, authenticated;
grant execute on function public.seven_day_deliver(int) to service_role;

-- 5. the registry: enabled, in-app only, recipients computed here
update public.notification_registry
   set enabled = true, audience = '[{"t":"retain"}]'::jsonb
 where source = 'personal' and key like 'seven_day.%';
