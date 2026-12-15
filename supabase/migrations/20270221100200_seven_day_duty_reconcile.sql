-- 7th-Day Duty approval, PR A task 3: reconcile the duty days with the streak data. Nothing happens until seven_day_control.activated_at is set (a later PR activates it).
--
-- Shape (plan Part 5 B, C, D, E, F, I, J):
--   refresh_consecutive_streaks()      one extra step on the REFRESHED exit only: seven_day_control.refresh_generation + 1, in its own exception block (a failure there is a WARNING; the refresh
--                                      is never rolled back and never calls reconcile). The unchanged-signature exit stays a bare RETURN.
--   seven_day_reconcile_tick()         pg_cron job `seven-day-reconcile` (1,6,11 ... minutes past, one minute after each refresh): when refresh_generation > reconciled_generation it runs reconcile(recent); an error shows in Cron Health.
--   seven_day_reconcile(mode, allow_mass_void)   creates / restores / re-points / voids the duty days. service_role only (raises when auth.uid() is not null). Reads the matview directly.
--                                      One advisory lock `hashtextextended('seven_day_reconcile', 0)` (busy = return, ran = false). The diff is computed unlocked; only the differing guards are
--                                      locked (advance request rows first, then duty rows by id). Void needs 60 minutes of absence (missing_since); more than 25 voids in one run void none and write
--                                      a Cron Health run result (SD001) until an admin runs seven_day_reconcile('full', true).
--   seven_day_hourly()                 pg_cron job `seven-day-hourly`: advance request expiry (plan C) and the `overdue` events (episode-deduped on (duty_id, pending_since)).
--   `seven-day-reconcile-full`         nightly 02:30 PHT: refresh the matview, then reconcile('full') in ONE transaction (a failing refresh skips the reconcile and fails the run).
-- There is no outbox and no repeat-flag table: delivery (a later PR) reads seven_day_events after seven_day_control.delivered_through_event_id; the `repeat` event is unique per (guard, month).
--
-- ROLLBACK: select cron.unschedule('seven-day-reconcile'); select cron.unschedule('seven-day-reconcile-full'); select cron.unschedule('seven-day-hourly');
--   drop function public.seven_day_reconcile_tick(), public.seven_day_hourly(), public.seven_day_reconcile(text, boolean), public.seven_day_merge_reaches(uuid, uuid);
--   and put the previous refresh_consecutive_streaks() body back (md5 8c05a084b5e232184c5deb5087cfb6bc live / 55cf3ec0024ee30c4753ad7d2ec4eb53 repo: the body restated below minus the generation block).

-- 0. predecessor guard: refuse (change nothing) on a refresh body that is not the one this file was written against
do $guard_refresh$
declare
  v_md5 text := (select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.refresh_consecutive_streaks()'));
begin
  -- 8c05a084... = the live (production) body, 55cf3ec0... = the repo body of 20260905130000 (identical but for one trailing comment on RETURN)
  if v_md5 is null or v_md5 not in ('8c05a084b5e232184c5deb5087cfb6bc', '55cf3ec0024ee30c4753ad7d2ec4eb53') then
    raise exception 'seven_day reconcile migration refused, nothing was changed: refresh_consecutive_streaks (md5 %) is not the body this file was written against. A later migration changed it: take it into account first.',
      coalesce(v_md5, 'NULL') using errcode = '55000';
  end if;
end
$guard_refresh$;

-- 1. the refresh: the live body byte for byte, plus the generation bump on the refreshed exit (SECURITY DEFINER, SET search_path TO 'public', service_role-only EXECUTE kept)
create or replace function public.refresh_consecutive_streaks()
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_sig  text;
  v_prev text;
BEGIN
  SELECT string_agg(relname || ':' || n_tup_ins || '/' || n_tup_upd || '/' || n_tup_del,
                    ',' ORDER BY relname)
    INTO v_sig
    FROM pg_stat_user_tables
   WHERE schemaname = 'public'
     AND relname IN ('dtr_entries', 'guard_movement_reports', 'detachments');

  SELECT value INTO v_prev
    FROM app_settings
   WHERE key = 'matview_refresh.v_dtr_consecutive_streaks';

  IF v_prev IS NOT NULL AND v_prev = v_sig THEN
    RETURN;  -- no source-table writes since the last refresh
  END IF;

  REFRESH MATERIALIZED VIEW CONCURRENTLY public.v_dtr_consecutive_streaks;

  INSERT INTO app_settings (key, value, updated_at)
  VALUES ('matview_refresh.v_dtr_consecutive_streaks', v_sig, now())
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();

  -- 7th-Day Duty: tell the chained reconcile job that the streak data moved. Its own sub-block: this never fails, and never rolls back, the refresh above.
  BEGIN
    UPDATE public.seven_day_control SET refresh_generation = refresh_generation + 1;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'refresh_consecutive_streaks: the 7th-day generation could not be bumped';
  END;
END;
$function$;
revoke all on function public.refresh_consecutive_streaks() from public, anon, authenticated;
grant execute on function public.refresh_consecutive_streaks() to service_role;

-- 2. merge chain: does the stored detachment reach the source detachment through detachment_merges (src_id -> dst_id), at most 5 hops?
create or replace function public.seven_day_merge_reaches(p_from uuid, p_to uuid)
returns boolean
language plpgsql stable security definer set search_path = ''
as $fn$
declare
  v_cur uuid := p_from;
  i     int;
begin
  if p_from is null or p_to is null then
    return false;
  end if;
  for i in 1..5 loop
    select m.dst_id into v_cur from public.detachment_merges m where m.src_id = v_cur order by m.merged_at desc limit 1;
    if not found or v_cur is null then
      return false;
    end if;
    if v_cur = p_to then
      return true;
    end if;
  end loop;
  return false;
end;
$fn$;
revoke all on function public.seven_day_merge_reaches(uuid, uuid) from public, anon, authenticated, service_role;

-- 3. seven_day_reconcile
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

  -- everything else that differs on a live day (a pending day at another site, or the streak facts of the same site): update, status unchanged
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

-- 4. the chained job: run reconcile('recent') once per refresh generation
create or replace function public.seven_day_reconcile_tick()
returns void
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_gen  bigint;
  v_done bigint;
  v_ran  boolean;
  v_held int;
begin
  if auth.uid() is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select c.refresh_generation, c.reconciled_generation into v_gen, v_done from public.seven_day_control c;
  if v_gen <= v_done then
    return;
  end if;
  select r.ran, r.mass_void_blocked into v_ran, v_held from public.seven_day_reconcile('recent') r;
  -- a held mass-void brake keeps the generation open: the next tick re-runs and re-reports SD001 until an admin's go (Cron Health only reads the newest run's window)
  if v_ran and v_held = 0 then
    update public.seven_day_control set reconciled_generation = greatest(reconciled_generation, v_gen);
  end if;
end;
$fn$;
revoke all on function public.seven_day_reconcile_tick() from public, anon, authenticated;
grant execute on function public.seven_day_reconcile_tick() to service_role;

-- 5. the hourly job: advance request expiry (plan C) and the overdue events
create or replace function public.seven_day_hourly()
returns table (ran boolean, expired int, overdue_queued int)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_ctl     record;
  v_today   date := (now() at time zone 'Asia/Manila')::date;
  v_expired int := 0;
  v_overdue int := 0;
begin
  if auth.uid() is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select c.* into v_ctl from public.seven_day_control c;
  if v_ctl.activated_at is null or v_ctl.reconcile_paused then
    return query select false, 0, 0;
    return;
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('seven_day_hourly', 0)) then
    return query select false, 0, 0;
    return;
  end if;

  -- (C) a request expires on a PROVEN mismatch: the guard has a streak row ON the expected date and it is not a day 7 at the same site starting on the expected start.
  --     A later row with the expected date still unfiled proves nothing (a late filing is normal): such a request waits for the grace week.
  with m as (
    select r.id, r.status, r.current_submission_id as sub, r.current_decision_id as dec, r.detachment_id
      from public.seven_day_advance_requests r
     where r.status not in ('used', 'expired')
       and (v_today > r.expected_date + 7
            or (exists (select 1 from public.v_dtr_consecutive_streaks s where s.guard_id = r.guard_id and s.work_date = r.expected_date)
                and not exists (select 1 from public.v_dtr_consecutive_streaks s
                                 where s.guard_id = r.guard_id and s.work_date = r.expected_date and s.duty_streak_days = 7
                                   and s.detachment_id = r.detachment_id and s.work_date - 6 = r.expected_streak_start)))
     order by r.id for update of r
  ), u as (
    update public.seven_day_advance_requests r
       set status = 'expired', version = r.version + 1, updated_at = now()
      from m where r.id = m.id returning r.id
  )
  insert into public.seven_day_events (advance_request_id, event, from_status, to_status, submission_id, decision_id, detachment_id)
  select m.id, 'expired', m.status, 'expired', m.sub, m.dec, m.detachment_id from m;
  get diagnostics v_expired = row_count;

  -- overdue: pending_sa / returned for more than 48 h; ONE event per episode (duty, pending_since): a return or a restore starts a new episode
  insert into public.seven_day_events (duty_id, event, from_status, to_status, detachment_id, pending_since)
  select d.id, 'overdue', d.status, d.status, d.detachment_id, d.pending_since
    from public.seven_day_duties d
   where d.status in ('pending_sa', 'returned') and d.pending_since < now() - interval '48 hours'
  on conflict (duty_id, pending_since) where event = 'overdue' do nothing;
  get diagnostics v_overdue = row_count;

  return query select true, v_expired, v_overdue;
end;
$fn$;
revoke all on function public.seven_day_hourly() from public, anon, authenticated;
grant execute on function public.seven_day_hourly() to service_role;

-- 6. the jobs (cron.schedule upserts by job name, so a re-apply is idempotent). UTC expressions; all three are registered in lib/cron-health/registry.ts.
select cron.schedule('seven-day-reconcile', '1-59/5 * * * *', $cron$ SELECT public.seven_day_reconcile_tick() $cron$);
select cron.schedule('seven-day-reconcile-full', '30 18 * * *', $cron$ SELECT public.refresh_consecutive_streaks(); SELECT * FROM public.seven_day_reconcile('full') $cron$);
select cron.schedule('seven-day-hourly', '10 * * * *', $cron$ SELECT * FROM public.seven_day_hourly() $cron$);
