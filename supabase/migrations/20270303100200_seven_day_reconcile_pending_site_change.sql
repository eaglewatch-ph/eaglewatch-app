-- #267: a day still waiting for a reason (pending_sa) that moves to another site now tells the new site's SAs.
--
-- BEFORE (20270221100200): seven_day_reconcile gave a `site_changed` event (and a trip back to pending_sa) only to a day PAST pending. A day still pending_sa whose source moved to another detachment got `evidence_changed`,
-- which delivery never sends, so the new site's SAs heard nothing until the 48 h overdue notice, and never when that episode's overdue event had already been written (it is deduped on (duty, pending_since) and a pending day keeps
-- its pending_since).
-- NOW: a live pending_sa day whose detachment_id changes gets a `site_changed` event with from_status = to_status = 'pending_sa' (status, pending_since, links and submission untouched; the day's detachment and streak facts are updated as
-- before) and counts in the site_changed total. Every other difference on a live day (the same site: client_kind or streak facts) stays `evidence_changed`. Delivery needs no change: seven_day_deliver already sends site_changed to the SAs of
-- each day's CURRENT site for days in pending_sa / returned.
-- One create or replace of seven_day_reconcile(text, boolean): the body of 20270221100200 section 3 with ONE new statement (and two comments), signature, return type, language, volatility, SECURITY DEFINER, SET search_path and grants as there.
--
-- ROLLBACK: re-run `create or replace function public.seven_day_reconcile(...)` from section 3 of 20270221100200_seven_day_duty_reconcile.sql (its grants are unchanged and stay). Events already written stay (append-only).

-- predecessor guard: refuse (change nothing) when the live body is neither the one this file was written against (20270221100200) nor the one this file itself writes (so a second apply of this file is accepted and replaces the body with
-- the same text). Reconcile is edited by no other open work; if it was changed meanwhile, take that change into account first. supabase/tests/seven_day_duty_reconcile.test.sql asserts the second md5 against the live body.
do $guard_reconcile$
declare
  v_md5 text := (select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.seven_day_reconcile(text,boolean)'));
begin
  if v_md5 is null or v_md5 not in ('2b4330b8555160672df4e160c6965e3c', '0788840ea3810ddec04f5a6018a4a8c0') then
    raise exception 'seven_day_reconcile site_changed migration refused, nothing was changed: seven_day_reconcile (md5 %) is neither the body this file was written against (20270221100200) nor the one it writes. A later migration changed it: take it into account first.',
      coalesce(v_md5, 'NULL') using errcode = '55000';
  end if;
end
$guard_reconcile$;

create or replace function public.seven_day_reconcile(p_mode text default 'recent', p_allow_mass_void boolean default false)
returns table (ran boolean, created int, voided int, restored int, site_changed int, site_merged int, evidence_changed int, advance_applied int,
               repeat_flagged int, skipped_unmapped int, mass_void_blocked int)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_ctl      record;
  v_today    date := (now() at time zone 'Asia/Manila')::date;
  v_from     date;
  v_guards   uuid[];
  v_job      text;
  v_created  int := 0;
  v_voided   int := 0;
  v_restored int := 0;
  v_sitechg  int := 0;
  v_merged   int := 0;
  v_evid     int := 0;
  v_applied  int := 0;
  v_repeat   int := 0;
  v_unmapped int := 0;
  v_blocked  int := 0;
  v_ready    int := 0;
  v_n        int;
begin
  if auth.uid() is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_mode is null or p_mode not in ('recent', 'full') or p_allow_mass_void is null then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  select c.* into v_ctl from public.seven_day_control c;
  if v_ctl.activated_at is null or v_ctl.reconcile_paused then
    return query select false, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0;
    return;
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('seven_day_reconcile', 0)) then
    return query select false, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0;
    return;
  end if;
  v_from := case when p_mode = 'full' then v_ctl.floor else greatest(v_ctl.floor, v_today - 45) end;
  v_job := case when p_mode = 'full' then 'seven-day-reconcile-full' else 'seven-day-reconcile' end;

  -- the source: 7th-and-later duty days in the window, read straight from the matview (no caller scope). streak_start is derived: the streak is consecutive present days.
  drop table if exists pg_temp.seven_day_src;
  create temp table seven_day_src on commit drop as
    select s.guard_id, s.work_date, s.detachment_id, s.shift,
           (s.work_date - (s.duty_streak_days - 1)::int) as streak_start,
           coalesce(s.streak_bounded, false) as streak_bounded,
           s.duty_streak_days::int as day_number,
           public.seven_day_client_kind(s.detachment_id) as client_kind
      from public.v_dtr_consecutive_streaks s
     where s.duty_streak_days >= 7 and s.work_date between v_from and v_today;
  select count(*)::int into v_unmapped from pg_temp.seven_day_src where client_kind is null;
  delete from pg_temp.seven_day_src where client_kind is null;
  create unique index on pg_temp.seven_day_src (guard_id, work_date);
  analyze pg_temp.seven_day_src;

  -- the diff, unlocked: which guards have anything to do?
  select coalesce(array_agg(distinct x.g order by x.g), '{}'::uuid[]) into v_guards
    from (
      select s.guard_id as g
        from pg_temp.seven_day_src s
        left join public.seven_day_duties d on d.guard_id = s.guard_id and d.work_date = s.work_date
       where d.id is null or d.status = 'void' or d.missing_since is not null
          or d.detachment_id <> s.detachment_id or d.client_kind <> s.client_kind or d.streak_start <> s.streak_start
          or d.day_number <> s.day_number or d.streak_bounded <> s.streak_bounded or d.shift is distinct from s.shift
      union
      select d.guard_id
        from public.seven_day_duties d
       where d.status <> 'void' and d.work_date between v_from and v_today
         and not exists (select 1 from pg_temp.seven_day_src s where s.guard_id = d.guard_id and s.work_date = d.work_date)
    ) x;
  if cardinality(v_guards) = 0 then
    return query select true, 0, 0, 0, 0, 0, 0, 0, 0, v_unmapped, 0;
    return;
  end if;

  -- lock only those guards: advance request rows first, then duty rows by id (the order seven_day_advance_decide / submit / decide use)
  perform 1 from public.seven_day_advance_requests r where r.guard_id = any (v_guards) and r.status not in ('used', 'expired') order by r.id for update;
  perform 1 from public.seven_day_duties d where d.guard_id = any (v_guards) and d.work_date between v_from and v_today order by d.id for update;

  -- the source day is back: forget the absence (no event, no version bump; updated_at moves so (I) re-counts the month, as days waiting on the clock are left out of its count)
  update public.seven_day_duties d set missing_since = null, updated_at = now()
    from pg_temp.seven_day_src s
   where d.guard_id = any (v_guards) and d.guard_id = s.guard_id and d.work_date = s.work_date and d.missing_since is not null;

  -- (J) the stored site was merged away into the source site (a chain of up to 5 merges): re-point silently, status and links kept
  with m as (
    select d.id, d.status, d.current_submission_id as sub, d.current_decision_id as dec, s.detachment_id, s.client_kind, s.shift, s.streak_start, s.streak_bounded, s.day_number
      from public.seven_day_duties d
      join pg_temp.seven_day_src s on s.guard_id = d.guard_id and s.work_date = d.work_date
     where d.guard_id = any (v_guards) and d.status <> 'void' and d.detachment_id <> s.detachment_id
       and not exists (select 1 from public.detachments dt where dt.id = d.detachment_id)
       and public.seven_day_merge_reaches(d.detachment_id, s.detachment_id)
  ), u as (
    update public.seven_day_duties d
       set detachment_id = m.detachment_id, client_kind = m.client_kind, shift = m.shift, streak_start = m.streak_start, streak_bounded = m.streak_bounded,
           day_number = m.day_number, version = d.version + 1, updated_at = now()
      from m where d.id = m.id returning d.id
  )
  insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
  select m.id, 'site_merged', m.status, m.status, m.sub, m.dec, m.detachment_id from m;
  get diagnostics v_merged = row_count;

  -- the day moved to another site or client and is past pending: supersede the live link (kept), back to pending_sa with a fresh clock
  with m as (
    select d.id, d.status, d.current_submission_id as sub, d.current_decision_id as dec, s.detachment_id, s.client_kind, s.shift, s.streak_start, s.streak_bounded, s.day_number
      from public.seven_day_duties d
      join pg_temp.seven_day_src s on s.guard_id = d.guard_id and s.work_date = d.work_date
     where d.guard_id = any (v_guards) and d.status not in ('void', 'pending_sa')
       and (d.detachment_id <> s.detachment_id or d.client_kind <> s.client_kind)
  ), l as (
    update public.seven_day_duty_links l set superseded_at = now(), superseded_reason = 'site_changed'
     where l.superseded_at is null and l.duty_id in (select m.id from m) returning l.id
  ), u as (
    update public.seven_day_duties d
       set status = 'pending_sa', pending_since = now(), current_submission_id = null, current_decision_id = null,
           detachment_id = m.detachment_id, client_kind = m.client_kind, shift = m.shift, streak_start = m.streak_start, streak_bounded = m.streak_bounded,
           day_number = m.day_number, version = d.version + 1, updated_at = now()
      from m where d.id = m.id returning d.id
  )
  insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
  select m.id, 'site_changed', m.status, 'pending_sa', m.sub, m.dec, m.detachment_id from m;
  get diagnostics v_sitechg = row_count;

  -- #267: a day still pending_sa that moved to another site. Its status, pending_since, links and submission stay as they are (it was waiting for a reason and still is), but the SAs of the NEW site must hear of it:
  -- delivery sends site_changed to the SAs of each day's CURRENT site for days in pending_sa / returned, while evidence_changed is never delivered. Every fact of the day moves with it (so the evidence statement below
  -- finds nothing left to do on it) and the day counts in site_changed. A merged-away site was re-pointed silently (J) above, so it no longer differs here.
  with m as (
    select d.id, d.status, d.current_submission_id as sub, d.current_decision_id as dec, s.detachment_id, s.client_kind, s.shift, s.streak_start, s.streak_bounded, s.day_number
      from public.seven_day_duties d
      join pg_temp.seven_day_src s on s.guard_id = d.guard_id and s.work_date = d.work_date
     where d.guard_id = any (v_guards) and d.status = 'pending_sa' and d.detachment_id <> s.detachment_id
  ), u as (
    update public.seven_day_duties d
       set detachment_id = m.detachment_id, client_kind = m.client_kind, shift = m.shift, streak_start = m.streak_start, streak_bounded = m.streak_bounded,
           day_number = m.day_number, version = d.version + 1, updated_at = now()
      from m where d.id = m.id returning d.id
  )
  insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
  select m.id, 'site_changed', m.status, m.status, m.sub, m.dec, m.detachment_id from m;
  get diagnostics v_n = row_count;
  v_sitechg := v_sitechg + v_n;

  -- everything else that differs on a live day (the client or the streak facts of the same site; a pending day at another site was handled just above): update, status unchanged
  with m as (
    select d.id, d.status, d.current_submission_id as sub, d.current_decision_id as dec, s.detachment_id, s.client_kind, s.shift, s.streak_start, s.streak_bounded, s.day_number
      from public.seven_day_duties d
      join pg_temp.seven_day_src s on s.guard_id = d.guard_id and s.work_date = d.work_date
     where d.guard_id = any (v_guards) and d.status <> 'void'
       and (d.detachment_id <> s.detachment_id or d.client_kind <> s.client_kind or d.streak_start <> s.streak_start
            or d.day_number <> s.day_number or d.streak_bounded <> s.streak_bounded or d.shift is distinct from s.shift)
  ), u as (
    update public.seven_day_duties d
       set detachment_id = m.detachment_id, client_kind = m.client_kind, shift = m.shift, streak_start = m.streak_start, streak_bounded = m.streak_bounded,
           day_number = m.day_number, version = d.version + 1, updated_at = now()
      from m where d.id = m.id returning d.id
  )
  insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
  select m.id, 'evidence_changed', m.status, m.status, m.sub, m.dec, m.detachment_id from m;
  get diagnostics v_evid = row_count;

  -- void -> the source day is back: a fresh pending day (the old links were superseded when it was voided)
  with m as (
    select d.id, s.detachment_id, s.client_kind, s.shift, s.streak_start, s.streak_bounded, s.day_number
      from public.seven_day_duties d
      join pg_temp.seven_day_src s on s.guard_id = d.guard_id and s.work_date = d.work_date
     where d.guard_id = any (v_guards) and d.status = 'void'
  ), u as (
    update public.seven_day_duties d
       set status = 'pending_sa', pending_since = now(), current_submission_id = null, current_decision_id = null, missing_since = null,
           detachment_id = m.detachment_id, client_kind = m.client_kind, shift = m.shift, streak_start = m.streak_start, streak_bounded = m.streak_bounded,
           day_number = m.day_number, version = d.version + 1, updated_at = now()
      from m where d.id = m.id returning d.id
  )
  insert into public.seven_day_events (duty_id, event, from_status, to_status, detachment_id)
  select m.id, 'restored', 'void', 'pending_sa', m.detachment_id from m;
  get diagnostics v_restored = row_count;

  -- (B) a live day whose source day is missing: start the clock; void only after 60 minutes of absence, never more than 25 in one run without an admin's go
  update public.seven_day_duties d set missing_since = now()
   where d.guard_id = any (v_guards) and d.status <> 'void' and d.missing_since is null and d.work_date between v_from and v_today
     and not exists (select 1 from pg_temp.seven_day_src s where s.guard_id = d.guard_id and s.work_date = d.work_date);
  select count(*)::int into v_ready
    from public.seven_day_duties d
   where d.guard_id = any (v_guards) and d.status <> 'void' and d.work_date between v_from and v_today
     and d.missing_since is not null and now() - d.missing_since >= interval '60 minutes'
     and not exists (select 1 from pg_temp.seven_day_src s where s.guard_id = d.guard_id and s.work_date = d.work_date);
  if v_ready > 25 and not p_allow_mass_void then
    v_blocked := 1;
    -- Cron Health reads these rows (runResult): the run itself stays green, the run result is the alarm. Two sub-blocks, a failure of one never loses the other. Constant text only.
    begin
      insert into public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
      values (v_job, now(), clock_timestamp(), 0, v_ready, 1, 'SD001', now())
      on conflict (job_name) do update
        set run_started_at = excluded.run_started_at, run_finished_at = excluded.run_finished_at, returned = excluded.returned,
            skipped = excluded.skipped, errors = excluded.errors, first_sqlstate = excluded.first_sqlstate, updated_at = excluded.updated_at;
    exception when others then
      raise warning 'seven_day_reconcile: the mass-void run result could not be written';
    end;
    begin
      insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
      values (v_job, now(), clock_timestamp(), 0, v_ready, 1, 'SD001', now())
      on conflict (job_name, run_started_at) do update
        set run_finished_at = excluded.run_finished_at, skipped = excluded.skipped, errors = excluded.errors, first_sqlstate = excluded.first_sqlstate, updated_at = excluded.updated_at;
    exception when others then
      raise warning 'seven_day_reconcile: the mass-void run history could not be written';
    end;
    raise warning 'seven_day_reconcile: a run that would void more than 25 days voided none (mass-void brake)';
  elsif v_ready > 0 then
    with m as (
      select d.id, d.status, d.current_submission_id as sub, d.current_decision_id as dec, d.detachment_id
        from public.seven_day_duties d
       where d.guard_id = any (v_guards) and d.status <> 'void' and d.work_date between v_from and v_today
         and d.missing_since is not null and now() - d.missing_since >= interval '60 minutes'
         and not exists (select 1 from pg_temp.seven_day_src s where s.guard_id = d.guard_id and s.work_date = d.work_date)
    ), l as (
      update public.seven_day_duty_links l set superseded_at = now(), superseded_reason = 'voided'
       where l.superseded_at is null and l.duty_id in (select m.id from m) returning l.id
    ), u as (
      update public.seven_day_duties d
         set status = 'void', pending_since = null, current_submission_id = null, current_decision_id = null, missing_since = null,
             version = d.version + 1, updated_at = now()
        from m where d.id = m.id returning d.id
    )
    insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
    select m.id, 'voided', m.status, 'void', m.sub, m.dec, m.detachment_id from m;
    get diagnostics v_voided = row_count;
  end if;

  -- new days. An advance request that matches exactly (guard, date, day 7, streak start, site) is inherited: status from the request, its submission and decision linked, request -> used.
  with n as (
    select s.guard_id, s.work_date, s.detachment_id, s.client_kind, s.shift, s.streak_start, s.streak_bounded, s.day_number,
           r.id as req_id, r.status as req_status, r.current_submission_id as req_sub, r.current_decision_id as req_dec
      from pg_temp.seven_day_src s
      left join lateral (
        select q.* from public.seven_day_advance_requests q
         where q.guard_id = s.guard_id and q.expected_date = s.work_date and s.day_number = 7 and q.expected_streak_start = s.streak_start
           and q.detachment_id = s.detachment_id and q.status in ('for_approval', 'returned', 'approved', 'rejected')
           and v_today <= q.expected_date + 7   -- the grace week of the hourly expiry: a request past it never matches, whether or not that job ran yet
         order by q.created_at desc, q.id limit 1) r on true
     where s.guard_id = any (v_guards)
       and not exists (select 1 from public.seven_day_duties d where d.guard_id = s.guard_id and d.work_date = s.work_date)
  ), ins as (
    insert into public.seven_day_duties (guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since,
                                         current_submission_id, current_decision_id)
    select n.guard_id, n.work_date, n.detachment_id, n.client_kind, n.shift, n.streak_start, n.streak_bounded, n.day_number,
           coalesce(n.req_status, 'pending_sa'),
           case when n.req_status is null or n.req_status = 'returned' then now() end,
           n.req_sub, n.req_dec
      from n
    on conflict (guard_id, work_date) do nothing
    returning id, guard_id, work_date, detachment_id, day_number, streak_start, shift, client_kind, current_submission_id, current_decision_id
  ), lk as (
    insert into public.seven_day_duty_links (duty_id, submission_id, decision_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot,
                                             day_number_snapshot, streak_start_snapshot, shift_snapshot)
    select i.id, i.current_submission_id, i.current_decision_id, i.work_date, i.detachment_id,
           coalesce((select dt.name from public.detachments dt where dt.id = i.detachment_id), '(removed site)'),
           i.client_kind, i.day_number, i.streak_start, i.shift
      from ins i where i.current_submission_id is not null
    returning id
  ), rq as (
    update public.seven_day_advance_requests q
       set status = 'used', applied_duty_id = i.id, version = q.version + 1, updated_at = now()
      from n join ins i on i.guard_id = n.guard_id and i.work_date = n.work_date
     where q.id = n.req_id and n.req_id is not null
    returning q.id
  )
  insert into public.seven_day_events (duty_id, event, to_status, detachment_id)
  select i.id, 'created', 'pending_sa', i.detachment_id from ins i;
  get diagnostics v_created = row_count;

  -- the advance applications get their own event AFTER 'created' (event ids order the history)
  insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
  select d.id, 'advance_applied', 'pending_sa', d.status, d.current_submission_id, d.current_decision_id, d.detachment_id
    from public.seven_day_advance_requests q
    join public.seven_day_duties d on d.id = q.applied_duty_id
   where q.status = 'used' and q.guard_id = any (v_guards)
     and not exists (select 1 from public.seven_day_events e where e.duty_id = d.id and e.event = 'advance_applied');
  get diagnostics v_applied = row_count;

  -- (I) the third streak of a guard in a PHT month: ONE `repeat` event per (guard, month), whatever number of runs sees it (unique partial index)
  insert into public.seven_day_events (event, guard_id, event_month)
  select 'repeat', c.guard_id, c.m
    from (
      select d.guard_id, date_trunc('month', d.work_date)::date as m
        from public.seven_day_duties d
       where d.guard_id = any (v_guards) and d.status <> 'void' and (d.created_at = now() or d.updated_at = now())
       group by 1, 2
    ) c
   where (select count(distinct x.streak_start) from public.seven_day_duties x
           where x.guard_id = c.guard_id and x.status <> 'void' and x.missing_since is null and x.work_date >= c.m and x.work_date < (c.m + interval '1 month')::date) >= 3
  on conflict (guard_id, event_month) where event = 'repeat' do nothing;
  get diagnostics v_repeat = row_count;
  v_n := v_repeat;

  return query select true, v_created, v_voided, v_restored, v_sitechg, v_merged, v_evid, v_applied, v_repeat, v_unmapped, v_blocked;
end;
$fn$;
revoke all on function public.seven_day_reconcile(text, boolean) from public, anon, authenticated;
grant execute on function public.seven_day_reconcile(text, boolean) to service_role;
