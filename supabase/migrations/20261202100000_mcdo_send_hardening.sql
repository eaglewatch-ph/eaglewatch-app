-- McDo auto-send hardening (#2075 #2090 #2038), three function changes:
--
-- 1. invalidate_mcdo_sends resolves a UIR's detachment as coalesce(guard_uirs.detachment_id, stores.detachment_id), the same way the sender
--    does (lib/mcdo-form/load.ts), so a link on the reconcile page re-checks a UIR filed with a store but no detachment of its own (#2075).
-- 2. mcdo_send_finish_attempt pauses sending itself when an uncertain reply makes the streak reach 2, in the same transaction as the counter
--    (#2090). Chosen over a run-start gate on the counter: the pause is atomic with the count it depends on, so there is no window in which
--    the streak is at the threshold with sending on (a gate leaves one run's worth of posts between the failure and the next gate), and no
--    caller can forget it. The sender keeps its own pause call as a harmless second writer.
-- 3. mcdo_held_counts_by_detachment: the reconcile page's "held, not linked" counts as one grouped query instead of paging every held row
--    through the app on each server-action render (#2038). Same detachment resolution as (1).
--
-- Bodies are copied from 20261119100000_uir_mcdo_sends.sql (the only migration defining them) with the edits above and nothing else; every
-- SET clause is carried (search_path = public, pg_temp). CREATE OR REPLACE keeps the grants; they are restated so the file is self-proving.

create or replace function public.invalidate_mcdo_sends(
  p_uir_ids uuid[] default null, p_detachment_id uuid default null, p_our_type text default null, p_reason text default null
) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  rec  record;
  v_n  integer := 0;
begin
  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
      left join public.stores st on st.id = g.store_id
     where s.state <> 'not_eligible'
       and (p_uir_ids is null or s.uir_id = any (p_uir_ids))
       and (p_detachment_id is null or coalesce(g.detachment_id, st.detachment_id) = p_detachment_id)
       and (p_our_type is null or public.mcdo_js_trim(g.incident_type) = public.mcdo_js_trim(p_our_type))
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for share;
    if public.mcdo_apply_state_rules(rec.uir_id, 'sweep', false, false, true) is not null then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end
$fn$;

create or replace function public.mcdo_send_finish_attempt(
  p_attempt uuid, p_outcome text, p_http_status integer, p_response_id text, p_next_attempt_at timestamptz default null
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  a      public.uir_mcdo_attempts%rowtype;
  r      public.uir_mcdo_sends%rowtype;
  v_uir  uuid;
  v_has  boolean;
begin
  if p_outcome not in ('sent', 'rejected', 'throttled', 'uncertain', 'network_presend', 'form_closed') then raise exception 'unknown outcome %', p_outcome; end if;
  if p_outcome = 'sent' and coalesce(p_response_id, '') = '' then raise exception 'a sent outcome needs the response id'; end if;

  select uir_id into v_uir from public.uir_mcdo_attempts where id = p_attempt and target = 'mcdo';
  if not found then return false; end if;
  select * into r from public.uir_mcdo_sends where uir_id = v_uir for update;
  v_has := found;
  select * into a from public.uir_mcdo_attempts where id = p_attempt for update;

  if a.phase = 'replied' then return false; end if;

  if a.phase = 'abandoned' then
    if p_outcome <> 'sent' then return false; end if;
    update public.uir_mcdo_attempts
       set phase = 'replied', outcome = 'sent', http_status = p_http_status, response_id = p_response_id, finished_at = now()
     where id = p_attempt;
    insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, v_uir, 'sent') on conflict do nothing;
    if v_has and r.state = 'uncertain' then
      update public.uir_mcdo_sends
         set state = 'sent', response_id = p_response_id, sent_attempt_id = p_attempt, sent_at = now(), claim_id = null,
             claimed_at = null, last_error_code = null, updated_at = now()
       where uir_id = v_uir;
      insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
      values (v_uir, 'uncertain', 'sent', 'sender', jsonb_build_object('late_receipt', true));
    end if;
    return true;
  end if;

  -- dispatching
  update public.uir_mcdo_attempts
     set phase = 'replied', outcome = p_outcome, http_status = p_http_status, response_id = p_response_id, finished_at = now()
   where id = p_attempt;

  if p_outcome = 'sent' then
    insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, v_uir, 'sent');
    update public.mcdo_form_settings set consecutive_failures = 0, consecutive_uncertain = 0, consecutive_presend = 0 where id;
  elsif p_outcome = 'uncertain' then
    update public.mcdo_form_settings set consecutive_uncertain = consecutive_uncertain + 1, consecutive_presend = 0 where id;
    -- The pause rides in the SAME transaction as the counter (#2090): the sender used to pause in a second call, and a failure of that call (or of
    -- the notice before it) left the streak at the threshold with sending still on. Keep the threshold equal to UNCERTAIN_PAUSE_AT in
    -- lib/mcdo-form/sender.ts (a test compares the two). First writer wins: an existing pause keeps its own reason and time.
    update public.mcdo_form_settings
       set send_paused_at = now(), send_paused_reason = 'uncertain_streak', updated_at = now()
     where id and send_paused_at is null and consecutive_uncertain >= 2;
  elsif p_outcome = 'network_presend' then
    -- nothing reached the form: neither a failure nor an uncertain reply; only the backoff streak grows
    update public.mcdo_form_settings set consecutive_presend = consecutive_presend + 1 where id;
  elsif p_outcome = 'form_closed' then
    null; -- nothing reached the form either
  else
    update public.mcdo_form_settings set consecutive_failures = consecutive_failures + 1, consecutive_presend = 0 where id;
  end if;

  if v_has then
    if p_outcome = 'sent' then
      update public.uir_mcdo_sends
         set state = 'sent', response_id = p_response_id, sent_attempt_id = p_attempt, sent_at = now(), claim_id = null,
             claimed_at = null, last_error_code = null, next_attempt_at = null, updated_at = now()
       where uir_id = v_uir;
    elsif p_outcome = 'uncertain' then
      update public.uir_mcdo_sends
         set state = 'uncertain', claim_id = null, claimed_at = null, last_error_code = 'uncertain', updated_at = now()
       where uir_id = v_uir;
    else
      update public.uir_mcdo_sends
         set state = 'queued', claim_id = null, claimed_at = null,
             last_error_code = p_outcome || ':' || coalesce(p_http_status::text, ''),
             next_attempt_at = coalesce(p_next_attempt_at, now() + interval '1 minute'), updated_at = now()
       where uir_id = v_uir;
    end if;
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
    values (v_uir, r.state, (select state from public.uir_mcdo_sends where uir_id = v_uir), 'sender', jsonb_build_object('outcome', p_outcome));
  end if;
  return true;
end
$fn$;

-- Held, approved UIRs that wait for a store link, per detachment, as ONE jsonb object {detachment_id: count} (service_role only; the reconcile
-- page reads it through the admin client). One value, not a set of rows, so PostgREST's 1,000-row cap can never truncate it.
create function public.mcdo_held_counts_by_detachment() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $fn$
  select coalesce(jsonb_object_agg(t.det_id::text, t.held), '{}'::jsonb)
    from (select coalesce(g.detachment_id, st.detachment_id) as det_id, count(*)::integer as held
            from public.uir_mcdo_sends s
            join public.guard_uirs g on g.id = s.uir_id
            left join public.stores st on st.id = g.store_id
           where s.state = 'held' and s.hold_reasons @> array['no_store_link']
             and coalesce(g.detachment_id, st.detachment_id) is not null
           group by 1) t
$fn$;

revoke all on function public.invalidate_mcdo_sends(uuid[], uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_send_finish_attempt(uuid, text, integer, text, timestamptz) from public, anon, authenticated;
revoke all on function public.mcdo_held_counts_by_detachment() from public, anon, authenticated;
grant execute on function public.invalidate_mcdo_sends(uuid[], uuid, text, text) to service_role;
grant execute on function public.mcdo_send_finish_attempt(uuid, text, integer, text, timestamptz) to service_role;
grant execute on function public.mcdo_held_counts_by_detachment() to service_role;
