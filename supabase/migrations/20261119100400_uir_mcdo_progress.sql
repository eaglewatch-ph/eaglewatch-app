-- UIR -> McDo form auto-send, backlog progress numbers (plan docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, Task 12;
-- spec D14 / section 6.5).
--
-- uir_mcdo_progress(p jsonb) returns jsonb, SECURITY DEFINER, service_role only. The page loader calls it with the service role
-- AFTER resolving the viewer's UIR scope in the app (fail closed); nothing here trusts a session role.
--
--   p.detachment_ids  uuid[]  \  scope of the counts. A UIR is in scope when its detachment is in detachment_ids OR its store is in
--   p.store_ids       uuid[]  /  store_ids (the same OR arms as the UIR read policies). Both absent / null = every UIR; an empty
--                                array on its own matches nothing (a viewer with no scope sees zeros). Anything but an array or
--                                null raises.
--
-- Result: { scoped: { backlog, newQueue, ai, newLane, doneUpTo, daily, heldByReason, byMonth, byColour, topStoresRemaining }, global: {...} }.
-- `global` is settings plus UNSCOPED counts (the pace and the finish estimate are properties of the whole sender, never of one
-- viewer's slice) and is never derived from the scoped CTE.
--
-- Definitions
--   * Days are PHT days: (x at time zone 'Asia/Manila')::date everywhere.
--   * Test attempts (uir_mcdo_attempts.target = 'test') are never counted; a test send never touches uir_mcdo_sends, and the only
--     attempt-based number (daily failures) reads target = 'mcdo' only.
--   * newQueue = the same counts as backlog over the NEW lane (the queue card adds the two lanes: one "waiting for McDo" total).
--   * backlog.total = backlog-lane rows that are still eligible (state <> 'not_eligible'); notEligibleAfterApproval is the count of
--     the rows that left the form's scope after approval and is NOT part of total. queued = queued + sending.
--     failed = state 'failed'. aiFailed = held rows carrying the hold reason 'ai_failed'.
--   * "done" rows = sent + skipped_repeat + skipped_duplicate. byMonth/byColour/topStores `remaining` = eligible backlog rows that
--     are none of sent / skipped_repeat / skipped_duplicate (held rows count as remaining: they still have to be dealt with).
--   * doneUpTo = the day before the earliest incident_day among backlog rows in received / awaiting_ai / queued / sending /
--     uncertain / failed. Held rows do not hold it back (they are shown as "N held, not counted"). null when no such row exists.
--   * newLane.avgMinutesApproveToSent = mean of (sent_at - created_at) in minutes over new-lane rows sent in the last 7 PHT days.
--     The send row is created at approval; re-approval after leaving scope is rare and only lengthens the figure.
--   * daily: 30 PHT days ending today, each { day, backlog, new, failed }: rows sent that day per lane, and finished `mcdo` attempts
--     of that day whose outcome was not 'sent' (rejected / throttled / uncertain).
--   * global.sendDaysPht = every PHT day with at least one backlog send (the sender's ramp day number counts the earlier ones);
--     global.backlogRemainingToSend = unscoped backlog rows still to send (received / awaiting_ai / queued / sending / failed),
--     the input of estimateFinish.
--   * global.oldestNewReadyAt / oldestBacklogTouchedAt / lastBacklogSentAt feed the shared stalled check (pace.ts stalledLanes, the same
--     one the sender watchdog runs): ready_at of the oldest sendable new-lane row, updated_at of the oldest sendable backlog row (sendable =
--     queued, ready_at reached, not backing off), and the latest backlog sent_at. null when there is none.
--
-- Rollback: drop function public.uir_mcdo_progress(jsonb); nothing else depends on it.

create function public.uir_mcdo_progress(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $fn$
declare
  v_today  date := (now() at time zone 'Asia/Manila')::date;
  v_det    uuid[];
  v_store  uuid[];
  v_scoped jsonb;
  v_global jsonb;
begin
  p := coalesce(p, '{}'::jsonb);
  if jsonb_typeof(p -> 'detachment_ids') not in ('array', 'null') and p -> 'detachment_ids' is not null then
    raise exception 'detachment_ids must be an array or null';
  end if;
  if jsonb_typeof(p -> 'store_ids') not in ('array', 'null') and p -> 'store_ids' is not null then
    raise exception 'store_ids must be an array or null';
  end if;
  if jsonb_typeof(p -> 'detachment_ids') = 'array' then
    select coalesce(array_agg(x::uuid), '{}'::uuid[]) into v_det from jsonb_array_elements_text(p -> 'detachment_ids') x;
  end if;
  if jsonb_typeof(p -> 'store_ids') = 'array' then
    select coalesce(array_agg(x::uuid), '{}'::uuid[]) into v_store from jsonb_array_elements_text(p -> 'store_ids') x;
  end if;

  with sc as materialized (
    select s.uir_id, s.lane, s.state, s.incident_day, s.sent_at, s.created_at, s.hold_reasons, s.ai_tidy,
           g.store_id, coalesce(g.risk_category, 'unknown') as colour,
           (s.sent_at at time zone 'Asia/Manila')::date as sent_day,
           (s.state not in ('sent', 'skipped_repeat', 'skipped_duplicate', 'not_eligible')) as is_remaining
      from public.uir_mcdo_sends s
      join public.guard_uirs g on g.id = s.uir_id
     where (v_det is null and v_store is null)
        or (v_det is not null and g.detachment_id = any (v_det))
        or (v_store is not null and g.store_id = any (v_store))
  ),
  bl as materialized (select * from sc where lane = 'backlog' and state <> 'not_eligible'),
  nq as materialized (select * from sc where lane = 'new' and state <> 'not_eligible'),
  days as (select d::date as day from generate_series(v_today - 29, v_today, interval '1 day') d),
  sent_by_day as (
    select sent_day as day, count(*) filter (where lane = 'backlog') as backlog, count(*) filter (where lane = 'new') as new
      from sc where state = 'sent' and sent_at is not null and sent_day >= v_today - 29 group by sent_day
  ),
  failed_by_day as (
    select (coalesce(a.finished_at, a.started_at) at time zone 'Asia/Manila')::date as day, count(*) as failed
      from public.uir_mcdo_attempts a
      join sc on sc.uir_id = a.uir_id
     where a.target = 'mcdo' and a.phase = 'replied' and a.outcome <> 'sent'
       and coalesce(a.finished_at, a.started_at) >= (v_today - 29)::timestamp at time zone 'Asia/Manila'
     group by 1
  )
  select jsonb_build_object(
    'backlog', (select jsonb_build_object(
        'total',                   count(*),
        'sent',                    count(*) filter (where state = 'sent'),
        'duplicate',               count(*) filter (where state = 'skipped_duplicate'),
        'repeat',                  count(*) filter (where state = 'skipped_repeat'),
        'held',                    count(*) filter (where state = 'held'),
        'queued',                  count(*) filter (where state in ('queued', 'sending')),
        'awaitingAi',              count(*) filter (where state = 'awaiting_ai'),
        'uncertain',               count(*) filter (where state = 'uncertain'),
        'failed',                  count(*) filter (where state = 'failed'),
        'notEligibleAfterApproval', (select count(*) from sc where lane = 'backlog' and state = 'not_eligible'))
      from bl),
    'newQueue', (select jsonb_build_object(
        'total',                   count(*),
        'sent',                    count(*) filter (where state = 'sent'),
        'duplicate',               count(*) filter (where state = 'skipped_duplicate'),
        'repeat',                  count(*) filter (where state = 'skipped_repeat'),
        'held',                    count(*) filter (where state = 'held'),
        'queued',                  count(*) filter (where state in ('queued', 'sending')),
        'awaitingAi',              count(*) filter (where state = 'awaiting_ai'),
        'uncertain',               count(*) filter (where state = 'uncertain'),
        'failed',                  count(*) filter (where state = 'failed'),
        'notEligibleAfterApproval', (select count(*) from sc where lane = 'new' and state = 'not_eligible'))
      from nq),
    'ai', (select jsonb_build_object(
        'tidied',     count(*) filter (where ai_tidy = 'applied'),
        'noFixes',    count(*) filter (where ai_tidy = 'no_fixes'),
        'awaitingAi', count(*) filter (where state = 'awaiting_ai'),
        'aiFailed',   count(*) filter (where state = 'held' and 'ai_failed' = any (hold_reasons)))
      from sc where state <> 'not_eligible'),
    'newLane', (select jsonb_build_object(
        'sentToday', count(*) filter (where sent_day = v_today),
        'sent7d',    count(*) filter (where sent_day > v_today - 7),
        'avgMinutesApproveToSent',
          round((avg(extract(epoch from (sent_at - created_at)) / 60.0) filter (where sent_day > v_today - 7))::numeric, 1))
      from sc where lane = 'new' and state = 'sent' and sent_at is not null),
    'doneUpTo', (select to_jsonb(min(incident_day) - 1) from bl
                  where state in ('received', 'awaiting_ai', 'queued', 'sending', 'uncertain', 'failed')),
    'daily', (select jsonb_agg(jsonb_build_object('day', d.day, 'backlog', coalesce(sd.backlog, 0), 'new', coalesce(sd.new, 0),
                                                  'failed', coalesce(fd.failed, 0)) order by d.day)
                from days d left join sent_by_day sd on sd.day = d.day left join failed_by_day fd on fd.day = d.day),
    'heldByReason', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', n) order by n desc, reason)
                                from (select r as reason, count(*) as n from bl, unnest(bl.hold_reasons) r where bl.state = 'held' group by r) h),
                             '[]'::jsonb),
    'byMonth', coalesce((select jsonb_agg(jsonb_build_object('month', month, 'sent', sent, 'remaining', remaining) order by month)
                           from (select to_char(incident_day, 'YYYY-MM') as month,
                                        count(*) filter (where state = 'sent') as sent,
                                        count(*) filter (where is_remaining) as remaining
                                   from bl group by 1) m), '[]'::jsonb),
    'byColour', coalesce((select jsonb_agg(jsonb_build_object('colour', colour, 'total', total, 'sent', sent, 'remaining', remaining)
                                           order by colour)
                            from (select colour, count(*) as total, count(*) filter (where state = 'sent') as sent,
                                         count(*) filter (where is_remaining) as remaining
                                    from bl group by colour) c), '[]'::jsonb),
    'topStoresRemaining', coalesce((select jsonb_agg(jsonb_build_object('storeId', store_id, 'name', name, 'remaining', remaining)
                                                      order by remaining desc, store_id)
                                      from (select t.store_id, st.name, t.remaining
                                              from (select store_id, count(*) as remaining from bl
                                                     where is_remaining and store_id is not null group by store_id
                                                     order by 2 desc, 1 limit 10) t
                                              left join public.stores st on st.id = t.store_id) top), '[]'::jsonb)
  ) into v_scoped;

  -- GLOBAL block: unscoped on purpose (reads uir_mcdo_sends / settings directly, never the scoped CTE above).
  select jsonb_build_object(
    'todayPht',               v_today,
    'backlogEnabled',         st.backlog_enabled,
    'newEnabled',             st.new_enabled,
    'backlogPaused',          st.backlog_paused,
    'backlogStartedOn',       st.backlog_started_on,
    'continueAt',             st.backlog_continue_at,
    'aiPaused',               st.ai_paused_at is not null,
    'aiPausedReason',         st.ai_paused_reason,
    'sendPaused',             st.send_paused_at is not null,
    'sendPausedReason',       st.send_paused_reason,
    'backoffUntil',           st.backoff_until,
    'importConfirmed',        st.import_confirmed_at is not null,
    'ramp',                   jsonb_build_object('day1', st.ramp_day1, 'days2to4', st.ramp_days2to4, 'after', st.ramp_after),
    'windowStart',            to_char(st.window_start, 'HH24:MI'),
    'windowEnd',              to_char(st.window_end, 'HH24:MI'),
    'newCapRun',              st.new_cap_run,
    'newCapDay',              st.new_cap_day,
    'formApproved',           t.approved_hash is not null,
    'formChanged',            t.approved_hash is not null and t.definition_hash is distinct from t.approved_hash,
    'sendDaysPht',            coalesce(g.send_days, '[]'::jsonb),
    'sentTodayBacklog',       coalesce(g.sent_today_backlog, 0),
    'sentTodayNew',           coalesce(g.sent_today_new, 0),
    'backlogRemainingToSend', coalesce(g.remaining_to_send, 0),
    'queuedNow',              coalesce(g.queued_now, 0),
    'lastSentAt',             g.last_sent_at,
    'oldestNewReadyAt',       g.oldest_new_ready_at,
    'oldestBacklogTouchedAt', g.oldest_backlog_touched_at,
    'lastBacklogSentAt',      g.last_backlog_sent_at
  ) into v_global
  from public.mcdo_form_settings st
  left join public.mcdo_form_targets t on t.target = 'mcdo'
  cross join lateral (
    select
      (select jsonb_agg(d order by d) from (select distinct (s.sent_at at time zone 'Asia/Manila')::date as d
                                              from public.uir_mcdo_sends s where s.lane = 'backlog' and s.sent_at is not null) x) as send_days,
      count(*) filter (where s.lane = 'backlog' and s.sent_at is not null and (s.sent_at at time zone 'Asia/Manila')::date = v_today) as sent_today_backlog,
      count(*) filter (where s.lane = 'new' and s.sent_at is not null and (s.sent_at at time zone 'Asia/Manila')::date = v_today) as sent_today_new,
      count(*) filter (where s.lane = 'backlog' and s.state in ('received', 'awaiting_ai', 'queued', 'sending', 'failed')) as remaining_to_send,
      count(*) filter (where s.state = 'queued') as queued_now,
      max(s.sent_at) as last_sent_at,
      max(s.sent_at) filter (where s.lane = 'backlog') as last_backlog_sent_at,
      min(s.ready_at) filter (where s.lane = 'new' and s.state = 'queued' and s.ready_at <= now()
                                and (s.next_attempt_at is null or s.next_attempt_at <= now())) as oldest_new_ready_at,
      (select o.updated_at from public.uir_mcdo_sends o
        where o.lane = 'backlog' and o.state = 'queued' and o.ready_at <= now() and (o.next_attempt_at is null or o.next_attempt_at <= now())
        order by o.ready_at, o.uir_id limit 1) as oldest_backlog_touched_at
    from public.uir_mcdo_sends s
  ) g;

  return jsonb_build_object('scoped', v_scoped, 'global', coalesce(v_global, '{}'::jsonb));
end
$fn$;

revoke all on function public.uir_mcdo_progress(jsonb) from public, anon, authenticated;
grant execute on function public.uir_mcdo_progress(jsonb) to service_role;
