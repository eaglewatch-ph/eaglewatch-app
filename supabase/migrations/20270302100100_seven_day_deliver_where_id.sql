-- Fix: the 7th-Day Duty notice delivery (public.seven_day_deliver, called by the cron through PostgREST) errored on every run in production.
--
-- WHY: PostgREST sessions load the `safeupdate` library, which refuses any UPDATE without a WHERE clause (SQLSTATE 21000, "UPDATE requires a WHERE clause"). The two UPDATEs of the single-row
-- public.seven_day_control table (advance the cursor; remember an erroring group's attempt) had no WHERE. So the first one was refused inside the run's error handler (rolling back every notice),
-- and the second one, outside the handler, raised: the cron call returned HTTP 400 and no notice was ever delivered.
-- NOW: both UPDATEs end in `where id` (the table's key is `id boolean`, always true on its one row), the same pattern as the other seven_day routines. Nothing else changes: the body below is
-- the one from 20270227100000_seven_day_duty_delivery.sql with only those two WHERE clauses added; language, volatility, SECURITY DEFINER, `set search_path = ''` and the grants are carried over.
--
-- ROLLBACK (restores the bug, so only for a deliberate revert): re-run the "4. the delivery run" block of 20270227100000_seven_day_duty_delivery.sql (from `create or replace function
-- public.seven_day_deliver` through its `grant execute ... to service_role;`), i.e. the same function without the two `where id` lines.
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
