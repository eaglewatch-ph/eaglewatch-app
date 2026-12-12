-- 20261226100000_mcdo_franchise.sql
-- McDo franchise posts (PR A1). A McDonald's post marked FRANCHISE never sends its UIRs to McDo's corporate form: its reports leave the held / backlog / alert
-- numbers and sit in the new send state `skipped_franchise` (a record, exportable for the franchise owner; the list and export are PR A2). This file is the
-- database half: the two CHECK widenings, the reset trigger on mcdo_detachment_recon, the compare-and-set classification RPC, and the link / unlink copies that
-- keep a refused closed-store link from erasing a franchise decision.
--
-- DEPLOY: OWNER GO ONLY (never `supabase db push`; prod gets it through apply_migration after a dry run inside `begin; <this file>; rollback;`). The builder never applies
-- it. The app code of the same PR must not be deployed before it (it calls mcdo_change_classification and the 5-argument mcdo_unlink_store); the migration alone is
-- harmless to the currently deployed app (every existing answer key is unchanged; a franchise recon row cannot exist until the new app writes one).
-- ROLLBACK: docs/runbooks/2026-12-26-mcdo-franchise-rollback.sql (one transaction; the same file serves before and after first use; read its header first).
--
-- WHAT CHANGES, in order:
--   1. uir_mcdo_sends_state_check gains 'skipped_franchise'; mcdo_detachment_recon_classification_check gains 'franchise' (widenings only: every existing row stays valid).
--   2. mcdo_transition (20261210100000 body): 'skipped_franchise' is a valid target; ONE edit.
--   3. uir_mcdo_progress (20261119100400 body): the bl / nq / is_remaining exclusions; a franchise report is in no count.
--   4. trg_mcdo_recon_franchise_reset: AFTER INSERT OR DELETE OR UPDATE OF classification on mcdo_detachment_recon, FOR EACH ROW. When the classification
--      enters or leaves 'franchise' it calls invalidate_mcdo_sends for the post in the SAME transaction, so classify, change, unmark and the undo restore all
--      re-decide the post's unlocked reports with no app-side call that can fail silently. A franchise post is never linked: both link writers (mcdo_link_store,
--      mcdo_save_store) refuse it, so a link never deletes a franchise row. sent / uncertain / dispatching
--      reports keep their state (mcdo_row_locked); a claimed, not-yet-dispatching report is reset and its claim cleared, so mcdo_send_begin_attempt (which
--      needs state sending + the same claim_id + the same input_rev) returns null and nothing reaches McDo. A cascade delete of the post resets nothing.
--   5. mcdo_change_classification: the single compare-and-set entry (INVOKER, service_role only). mcdo_classify_detachment stays in place, unused (no drop here).
--   6. mcdo_link_store: the recon DELETE gains RETURNING and the ok answer gains `prior_recon` (null or {classification, note, reviewed_by, reviewed_at}).
--   7. mcdo_unlink_store: the 4-argument function is dropped and a 5-argument one created: `p_restore_recon jsonb default null`, accepted ONLY with the token undo
--      (p_expected_updated_at + a store, else bad_input and nothing written): when the token undo unlinks, the same transaction re-inserts the recon row
--      (ON CONFLICT DO NOTHING). An invalid classification raises and rolls the undo back with it.
--   8. mcdo_save_store (the Stores-page save): the 20261127100000 body plus a franchise check after the store UPDATE: a link to a franchise post is refused with
--      {status:'classified'} and nothing written (section 7b). Same signature; the rollback runbook restores the old body.
--
-- LOCK ORDER (20261210100000's L0-L7; every body here is checked against it). The recon writers already hold, in this order: mcdo_stores rows (id order) ->
-- the detachments row (FOR NO KEY UPDATE in mcdo_classify_detachment / mcdo_change_classification; a row UPDATE in mcdo_link_store and the code-sync triggers; an
-- explicit FOR NO KEY UPDATE in mcdo_unlink_store's restore branch, because its detachments update is conditional) -> the recon row. The trigger then calls
-- invalidate_mcdo_sends, which takes guard_uirs (L2 G, FOR SHARE) then uir_mcdo_sends (L3 S, FOR UPDATE) per UIR in ascending uir_id, then writes the chain marks
-- last (L6): detachments -> G -> S, the same order as detachments_resync_uir_client_id (20261210100000). No new cycle.
--
-- INVARIANTS the trigger relies on (F7; keep them true when changing a caller):
--   * the trigger flushes the chain marks mid-transaction (inside invalidate_mcdo_sends), which is safe only while the recon write is each caller's LAST
--     lock-taking statement; mcdo_link_store, mcdo_unlink_store (restore) and mcdo_change_classification have nothing after it that takes a lock.
--   * one statement touches ONE recon row. A multi-row statement would take G/S locks per row in heap order; the rollback runbook drops the trigger before its
--     single multi-row DELETE for that reason. PR B's roving-row removal (mcdo_roving_stores) must stay BEFORE the recon write.

-- 1. Bounded waits for every statement below (the two ALTERs take ACCESS EXCLUSIVE locks for an instant).
set local lock_timeout = '5s';

-- 2. The two CHECK widenings (names confirmed against the replayed schema: the Postgres defaults for the inline column checks). Existing rows stay valid.
alter table public.uir_mcdo_sends drop constraint if exists uir_mcdo_sends_state_check;
alter table public.uir_mcdo_sends add constraint uir_mcdo_sends_state_check
  check (state in ('received', 'held', 'skipped_repeat', 'skipped_duplicate', 'awaiting_ai', 'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed', 'skipped_franchise'));
alter table public.mcdo_detachment_recon drop constraint if exists mcdo_detachment_recon_classification_check;
alter table public.mcdo_detachment_recon add constraint mcdo_detachment_recon_classification_check
  check (classification in ('roving','non_store','no_store_found','franchise'));

-- 3. mcdo_transition: the 20261210100000 body, ONE edit ('skipped_franchise' joins the allowed target states). Grants restated.
-- transition (20261210100000 body, ONE edit: skipped_franchise is a valid target state).
create or replace function public.mcdo_transition(
  p_uir uuid, p_expected_state text[], p_expected_input_rev integer, p_to text, p_patch jsonb,
  p_actor uuid, p_source text, p_reason text
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r       public.uir_mcdo_sends%rowtype;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  if p_to not in ('received', 'held', 'skipped_repeat', 'skipped_duplicate', 'awaiting_ai', 'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed', 'skipped_franchise') then
    raise exception 'unknown state %', p_to;
  end if;
  if v_patch ->> 'override_mcdo_type' is not null then
    perform pg_advisory_xact_lock_shared(hashtextextended('mcdo_save_type_mapping', 0));
  end if;
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found then return false; end if;
  if p_expected_state is not null and not (r.state = any (p_expected_state)) then return false; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return false; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return false; end if;
  if r.state in ('sent', 'skipped_duplicate', 'uncertain') and not (r.state = any (coalesce(p_expected_state, '{}'::text[]))) then return false; end if;
  if v_patch ->> 'override_mcdo_type' is not null and exists (
       select 1 from public.guard_uirs g join public.mcdo_type_mappings m
         on m.our_colour = g.risk_category and m.our_type = public.mcdo_js_trim(g.incident_type)
      where g.id = p_uir and m.active and m.mcdo_type is not null) then
    v_patch := v_patch - 'override_mcdo_type' - 'override_by';
    if v_patch = '{}'::jsonb and r.state = p_to then return false; end if;
  end if;
  perform public.mcdo_patch_send(p_uir, p_to, v_patch);
  -- The hourly hold sweep re-checks unchanged holds and only stamps held_checked_at: no audit event for that (it would
  -- write one row per held UIR per hour). Any state change or any other patch key is audited.
  if r.state = p_to and (v_patch - 'held_checked_at') = '{}'::jsonb then
    return true;
  end if;
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, r.state, p_to, p_actor, p_source,
          jsonb_build_object('reason', p_reason, 'keys', (select coalesce(jsonb_agg(k), '[]'::jsonb) from jsonb_object_keys(v_patch) k)));
  return true;
end
$fn$;

revoke all on function public.mcdo_transition(uuid, text[], integer, text, jsonb, uuid, text, text) from public, anon, authenticated;
grant execute on function public.mcdo_transition(uuid, text[], integer, text, jsonb, uuid, text, text) to service_role;

-- 4. uir_mcdo_progress: the 20261119100400 body; the only edits are three exclusions of skipped_franchise (bl, nq, is_remaining): a franchise report is not
--    backlog work, not "remaining", and not part of any total. Grants restated.
create or replace function public.uir_mcdo_progress(p jsonb) returns jsonb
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
           (s.state not in ('sent', 'skipped_repeat', 'skipped_duplicate', 'not_eligible', 'skipped_franchise')) as is_remaining
      from public.uir_mcdo_sends s
      join public.guard_uirs g on g.id = s.uir_id
     where (v_det is null and v_store is null)
        or (v_det is not null and g.detachment_id = any (v_det))
        or (v_store is not null and g.store_id = any (v_store))
  ),
  bl as materialized (select * from sc where lane = 'backlog' and state not in ('not_eligible', 'skipped_franchise')),
  nq as materialized (select * from sc where lane = 'new' and state not in ('not_eligible', 'skipped_franchise')),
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

-- 5. The reset trigger. Entering or leaving franchise is an ordinary write to mcdo_detachment_recon; this trigger resets the post's unlocked sends in the
--    SAME transaction (the existing invalidate_mcdo_sends: every unlocked, non-not_eligible state -> received, chain marks flushed), so there is no state "classified
--    but never reset", and a failed reset raises and rolls the recon write back (a retry is safe). It fires for classify, change, the undo restore
--    (mcdo_unlink_store) and unmark alike; a Reconcile link or Stores-page save never deletes a franchise row (both refuse a franchise post). A cascade delete of the post
--    resets nothing (the post is gone). SECURITY DEFINER (repo decision D3, like the mcdo_stores / detachments sync triggers): the writer may be a session
--    role with no EXECUTE on the reset helpers; it is not callable by session roles.
create or replace function public.mcdo_recon_franchise_reset() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_old text;
  v_new text;
  v_det uuid;
begin
  v_old := case when TG_OP <> 'INSERT' then OLD.classification end;
  v_new := case when TG_OP <> 'DELETE' then NEW.classification end;
  if v_old is not distinct from v_new then return null; end if;
  if coalesce(v_old, '') <> 'franchise' and coalesce(v_new, '') <> 'franchise' then return null; end if;
  v_det := case when TG_OP = 'DELETE' then OLD.detachment_id else NEW.detachment_id end;
  -- the FK cascade of a deleted post: the detachments row is already gone, so there is nothing to reset
  if not exists (select 1 from public.detachments d where d.id = v_det) then return null; end if;
  perform public.invalidate_mcdo_sends(p_detachment_id => v_det, p_reason => 'franchise');
  return null;
end
$fn$;

revoke all on function public.mcdo_recon_franchise_reset() from public, anon, authenticated;

comment on function public.mcdo_recon_franchise_reset() is
  'Trigger function (20261226100000): when a McDonald''s post enters or leaves the franchise classification, resets the post''s unlocked sends (invalidate_mcdo_sends) in the same transaction as the recon write. SECURITY DEFINER, not executable by session roles.';

drop trigger if exists trg_mcdo_recon_franchise_reset on public.mcdo_detachment_recon;
create trigger trg_mcdo_recon_franchise_reset
  after insert or delete or update of classification on public.mcdo_detachment_recon
  for each row execute function public.mcdo_recon_franchise_reset();

-- 6. mcdo_change_classification: the ONE compare-and-set entry for classification changes (Reconcile queue, Reconcile change / return, the post form).
--    Modelled on mcdo_classify_detachment (which stays in place, unused): the detachments row is locked FOR NO KEY UPDATE first (conflicts with the link's
--    UPDATE of the row, not with the KEY SHARE locks the recon FK takes). Answers {status}: not_mcdo | stale (+ current) | linked | ok (+ changed).
--    The unchanged check runs BEFORE the delete branch (F8): null -> null is changed:false, never a false "changed" with an audit.
create or replace function public.mcdo_change_classification(
  p_detachment_id uuid, p_client_id uuid, p_expected text, p_to text, p_note text, p_reviewer uuid
) returns jsonb
language plpgsql volatile security invoker
set search_path = public, pg_temp
set lock_timeout = '5s'
as $fn$
declare
  v_client_id uuid;
  v_current text;
begin
  select d.client_id into v_client_id from public.detachments d where d.id = p_detachment_id for no key update;
  if not found or v_client_id is distinct from p_client_id then
    return jsonb_build_object('status', 'not_mcdo');
  end if;

  -- a fresh READ COMMITTED snapshot after the lock: a decision that committed while we waited is seen
  select r.classification into v_current from public.mcdo_detachment_recon r where r.detachment_id = p_detachment_id;
  if v_current is distinct from p_expected then
    return jsonb_build_object('status', 'stale', 'current', v_current);
  end if;
  if p_to is not distinct from v_current then
    return jsonb_build_object('status', 'ok', 'changed', false);
  end if;
  if p_to is null then
    delete from public.mcdo_detachment_recon where detachment_id = p_detachment_id;
    return jsonb_build_object('status', 'ok', 'changed', true);
  end if;
  if exists (select 1 from public.mcdo_stores s where s.detachment_id = p_detachment_id) then
    return jsonb_build_object('status', 'linked');
  end if;

  insert into public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at, updated_at)
  values (p_detachment_id, p_to, p_note, p_reviewer, now(), now())
  on conflict (detachment_id) do update
    set classification = excluded.classification,
        note = coalesce(excluded.note, public.mcdo_detachment_recon.note),
        reviewed_by = excluded.reviewed_by,
        reviewed_at = excluded.reviewed_at,
        updated_at = excluded.updated_at;
  return jsonb_build_object('status', 'ok', 'changed', true);
end
$fn$;

revoke execute on function public.mcdo_change_classification(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.mcdo_change_classification(uuid, uuid, text, text, text, uuid) to service_role;

comment on function public.mcdo_change_classification(uuid, uuid, text, text, text, uuid) is
  'Compare-and-set classification of a McDonald''s post (20261226100000): locks the detachments row, answers stale when the current classification is not p_expected, changed:false when nothing would change, deletes the row for p_to null, refuses a post with a linked store, else upserts. service_role only.';

-- 6b. mcdo_franchise_pending_sends: the sender's franchise sweep (lib/mcdo-form/load.ts franchiseCandidates) reads only the sends still owed a skip: state received / held, whose
--     effective post (coalesce(guard_uirs.detachment_id, stores.detachment_id), as invalidate_mcdo_sends resolves it) is classified franchise, ascending uir_id, capped
--     in the database, so the read grows with pending work and not with report history. STABLE, SECURITY INVOKER, service_role only.
create or replace function public.mcdo_franchise_pending_sends(p_limit integer)
returns setof public.uir_mcdo_sends
language sql stable security invoker
set search_path = public, pg_temp
as $fn$
  select s.*
    from public.uir_mcdo_sends s
    join public.guard_uirs g on g.id = s.uir_id
    left join public.stores st on st.id = g.store_id
   where s.state in ('received', 'held')
     and exists (select 1 from public.mcdo_detachment_recon r
                  where r.classification = 'franchise' and r.detachment_id = coalesce(g.detachment_id, st.detachment_id))
   order by s.uir_id
   limit greatest(coalesce(p_limit, 0), 0)
$fn$;

revoke all on function public.mcdo_franchise_pending_sends(integer) from public, anon, authenticated;
grant execute on function public.mcdo_franchise_pending_sends(integer) to service_role;

comment on function public.mcdo_franchise_pending_sends(integer) is
  'Franchise sweep read (20261226100000): received / held sends of reports whose effective post is classified franchise, ascending uir_id, at most p_limit rows. service_role only.';

-- 7. mcdo_link_store: the 20261216120000 body; the recon DELETE gains RETURNING and the ok answer gains prior_recon. A 4th defaulted parameter, p_expect_unclassified
--    (the Reconcile queue's links pass true; the import page's Done panel, which offers posts of any classification, passes false): with it, a post that already has
--    a recon row (any classification) is left untouched and answers {status:'classified'}; whatever the flag says, a post classified franchise is ALWAYS refused
--    the same way (the Done panel's list is a snapshot, so a confirm made after another operator marked the post franchise must not delete that decision);
--    with the flag false the other classifications (no_store_found, roving, non_store) are still replaced by the link. The check runs right after the link's own detachments UPDATE, which takes
--    the detachments row lock (after the store rows, where the writes always took it), so the check sees every classification committed while this call waited and
--    a later one waits on that lock; the refusal is a private exception that rolls the sub-block's writes back. A stale queue card can neither erase another
--    operator's franchise decision nor let its reports go out. The new parameter would leave the 3-argument function
--    beside it and make 3-argument calls ambiguous, so the old signature is DROPPED and the new one created (grants restated; 3-argument calls still resolve
--    through the default). SECURITY INVOKER, search_path and lock_timeout unchanged.
DROP FUNCTION public.mcdo_link_store(uuid, uuid, uuid);
CREATE FUNCTION public.mcdo_link_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid,
  p_expect_unclassified boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_store_code text;
  v_store_det uuid;
  v_cname text;
  v_link_token timestamptz;
  v_holder_code text;
  v_holder_name text;
  v_prior_cls text;
  v_prior_note text;
  v_prior_by uuid;
  v_prior_at timestamptz;
  v_prior_recon jsonb;
BEGIN
  -- Plain read, no lock: the detachments row is only locked after the store rows (see LOCK ORDER above).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- Lock every involved store row, in id order. A FOR loop, not SELECT INTO: INTO fetches one row and would lock only that one.
  FOR r IN
    SELECT s.id, s.store_code, s.detachment_id
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR s.detachment_id = p_detachment_id
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_store_code := r.store_code;
      v_store_det := r.detachment_id;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_store_det IS NOT NULL AND v_store_det IS DISTINCT FROM p_detachment_id THEN
    RETURN jsonb_build_object('status', 'store_taken');
  END IF;

  -- D13 (#2077): ALL the writes are one sub-block, so a unique violation on the 1:1 index rolls every one of them back. Another writer that put a
  -- DIFFERENT store on this detachment (mcdo_save_store moving a store onto it, uncommitted) is invisible to the lock statement above and to the
  -- unlink-others UPDATE below (READ COMMITTED snapshots); our link UPDATE then waits on the unique index and fails with 23505 when that writer
  -- commits. mcdo_save_store catches the same violation (D8): so do we, and answer the same refusal. The classified refusal (p_expect_unclassified) is
  -- raised from the same sub-block, after the detachments UPDATE, so it adds no lock wait before the unique-index wait above.
  BEGIN
  -- Move semantics: unlink any other store of this detachment, like mcdo_unlink_store (flag cleared only where it is still
    -- 'Eaglewatch'). Done before the link so the 1:1 partial unique index on detachment_id is never violated.
    UPDATE public.mcdo_stores
       SET detachment_id = NULL,
           agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
           updated_at = now()
     WHERE detachment_id = p_detachment_id AND id <> p_store_id;

    UPDATE public.mcdo_stores
       SET detachment_id = p_detachment_id, agency = 'Eaglewatch', updated_at = now()
     WHERE id = p_store_id;

    -- detachments has no updated_at.
    UPDATE public.detachments SET store_code = v_store_code WHERE id = p_detachment_id;

    -- The UPDATE above holds the detachments row lock, so a classification committed while this call waited is seen here (READ COMMITTED takes a fresh snapshot
    -- per statement) and one committing later waits on that lock. Refused: any classification when the caller expects an unclassified post (queue links), and a
    -- franchise post whatever the flag says (a franchise decision is never erased by a link). The private exception rolls every write of this block back.
    IF EXISTS (SELECT 1 FROM public.mcdo_detachment_recon rc
                WHERE rc.detachment_id = p_detachment_id AND (p_expect_unclassified OR rc.classification = 'franchise')) THEN
      RAISE EXCEPTION 'mcdo_link_store: post already classified';
    END IF;

    -- The recon row this link replaces is captured by the DELETE itself (RETURNING), under the locks this call already holds, so no read made earlier by
    -- the app can differ from what was deleted. A franchise row never reaches this DELETE (refused above), so the franchise trigger (trg_mcdo_recon_franchise_reset)
    -- does not fire on it; the DELETE is still the block's last lock-taking statement (F7).
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id
    RETURNING classification, note, reviewed_by, reviewed_at INTO v_prior_cls, v_prior_note, v_prior_by, v_prior_at;

  EXCEPTION
  WHEN raise_exception THEN
    -- Only this block's own refusal is answered; any other raise_exception (a trigger's) is a real error. Every write above was rolled back with the block:
    -- the post's recon row (any classification) is untouched.
    IF SQLERRM IS DISTINCT FROM 'mcdo_link_store: post already classified' THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object('status', 'classified');
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique violation is a real error
    END IF;
    -- Every write above was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- v_store_det is the store's link as read UNDER the row lock above: null when this call linked it, p_detachment_id when it was already linked
  -- to this detachment (a repeat or a concurrent identical link). The caller undoes a link only when this call made it (prior is null).
  -- link_token: the store row's updated_at after every write above (an after-trigger may have touched the row), read under the row lock still held, so it is
  -- the value this call left. mcdo_unlink_store(.., p_expected_updated_at) undoes only while the row still carries it.
  SELECT s.updated_at INTO v_link_token FROM public.mcdo_stores s WHERE s.id = p_store_id;
  -- prior_recon: null when the post had no recon row, else {classification, note, reviewed_by, reviewed_at}: what the closed-store compensation hands back to
  -- mcdo_unlink_store(.., p_restore_recon) so a refused link does not erase the post's earlier classification (a franchise row is never deleted by a link).
  v_prior_recon := CASE WHEN v_prior_cls IS NULL THEN NULL
                        ELSE jsonb_build_object('classification', v_prior_cls, 'note', v_prior_note, 'reviewed_by', v_prior_by, 'reviewed_at', v_prior_at) END;
  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code, 'prior_detachment_id', v_store_det, 'link_token', v_link_token, 'prior_recon', v_prior_recon);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid, boolean) TO service_role;

COMMENT ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid, boolean) IS
  'Atomic McDonald''s store link (#2013): re-verify the target under a row lock, move any other store off the detachment, link, set detachments.store_code and clear the recon row in one transaction. Answers detachment_taken (writes nothing) when a concurrent save put another store on the detachment (#2077, D13). With p_expect_unclassified, answers classified (writes nothing) when the post has a recon row; a franchise post answers classified whatever the flag says. The ok answer carries prior_detachment_id (the store''s link before this call: null = this call linked it) and link_token (the store row''s updated_at after this call''s writes, for mcdo_unlink_store''s p_expected_updated_at), and prior_recon (the deleted recon row: classification, note, reviewed_by, reviewed_at, or null; mcdo_unlink_store''s p_restore_recon). A franchise post is refused, never linked: change or return it on Reconcile first. Locks mcdo_stores (id order) then detachments (mcdo_unlink_store''s order). service_role only.';

-- 7b. mcdo_save_store: the 20261127100000 body (the latest; 20261129100000 and 20261216120000 only mention it) plus ONE franchise check. The Stores-page save's
--    'Linked detachment' picker offers every McDonald's post, so a save could link a franchise post and its unconditional recon DELETE would erase the franchise
--    decision (the reset trigger then puts the post's skipped reports back to received, now with a corporate store, and they go out). The check runs after the
--    store UPDATE, whose code-sync trigger already holds the detachments row lock (the order mcdo_link_store uses), so it sees every classification committed while
--    this call waited and a later one waits on that lock. A real link (v_eff = 'link') to a franchise post raises a private exception that rolls the store write
--    back with its sub-block; the handler answers {status:'classified'} and nothing was written. The operator changes or returns the post on Reconcile first. Every
--    other classification (no_store_found, roving, non_store) keeps today's behaviour: the link clears the row. Signature, SECURITY INVOKER, search_path and
--    lock_timeout unchanged (grants restated).
CREATE OR REPLACE FUNCTION public.mcdo_save_store(
  p_store_id uuid,
  p_client_id uuid,
  p_fields jsonb,
  p_link text,
  p_detachment_id uuid,
  p_editor uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_fields jsonb := coalesce(p_fields, '{}'::jsonb);
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_cur_det uuid;
  v_cur_agency text;
  v_holder boolean := false;
  v_holder_code text;
  v_holder_name text;
  v_eff text;
  v_new_agency text;
  v_agency_changed boolean;
  v_final_det uuid;
  v_cname text;
BEGIN
  IF p_link IS NULL OR p_link NOT IN ('keep', 'link', 'unlink') OR (p_link = 'link' AND p_detachment_id IS NULL) THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  IF p_link = 'link' THEN
    -- Plain read, no lock: the detachments row is only locked (by the store trigger) after the store rows.
    SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
    IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
      RETURN jsonb_build_object('status', 'not_mcdo');
    END IF;
  END IF;

  -- Lock the edited store and (link only) the store currently on the target, in id order, in ONE statement (a FOR loop: SELECT INTO would
  -- lock only the first row).
  FOR r IN
    SELECT s.id, s.store_code, s.store_name, s.detachment_id, s.agency
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR (p_link = 'link' AND s.detachment_id = p_detachment_id)
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_cur_det := r.detachment_id;
      v_cur_agency := r.agency;
    ELSE
      v_holder := true;
      v_holder_code := r.store_code;
      v_holder_name := r.store_name;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_holder THEN
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END IF;

  -- A link to the detachment the store is already on is a fields-only save.
  v_eff := CASE WHEN p_link = 'link' AND v_cur_det IS NOT DISTINCT FROM p_detachment_id THEN 'keep' ELSE p_link END;

  v_new_agency := CASE
    WHEN v_fields ? 'agency' THEN v_fields ->> 'agency'
    WHEN v_eff = 'link' THEN 'Eaglewatch'
    WHEN v_eff = 'unlink' THEN CASE WHEN v_cur_agency = 'Eaglewatch' THEN NULL ELSE v_cur_agency END
    ELSE v_cur_agency
  END;
  v_agency_changed := NOT (v_fields ? 'agency') AND v_eff IN ('link', 'unlink') AND v_new_agency IS DISTINCT FROM v_cur_agency;
  v_final_det := CASE v_eff WHEN 'link' THEN p_detachment_id WHEN 'unlink' THEN NULL ELSE v_cur_det END;

  -- ONE store write; its trigger moves the copies. Another writer that put a DIFFERENT store on a free target between our read and our
  -- lock cannot be seen by the lock statement (a free detachment has no row to lock), so the 1:1 index is the arbiter (D8). The franchise
  -- refusal is raised from this same sub-block, after the store UPDATE, so the store write is rolled back with it.
  BEGIN
    UPDATE public.mcdo_stores SET
      store_name      = CASE WHEN v_fields ? 'store_name'  THEN v_fields ->> 'store_name'  ELSE store_name  END,
      region          = CASE WHEN v_fields ? 'region'      THEN v_fields ->> 'region'      ELSE region      END,
      pc              = CASE WHEN v_fields ? 'pc'          THEN v_fields ->> 'pc'          ELSE pc          END,
      om_name         = CASE WHEN v_fields ? 'om_name'     THEN v_fields ->> 'om_name'     ELSE om_name     END,
      om_phone        = CASE WHEN v_fields ? 'om_phone'    THEN v_fields ->> 'om_phone'    ELSE om_phone    END,
      om_email        = CASE WHEN v_fields ? 'om_email'    THEN v_fields ->> 'om_email'    ELSE om_email    END,
      oc_name         = CASE WHEN v_fields ? 'oc_name'     THEN v_fields ->> 'oc_name'     ELSE oc_name     END,
      oc_phone        = CASE WHEN v_fields ? 'oc_phone'    THEN v_fields ->> 'oc_phone'    ELSE oc_phone    END,
      oc_email        = CASE WHEN v_fields ? 'oc_email'    THEN v_fields ->> 'oc_email'    ELSE oc_email    END,
      rgm_name        = CASE WHEN v_fields ? 'rgm_name'    THEN v_fields ->> 'rgm_name'    ELSE rgm_name    END,
      rgm_contact     = CASE WHEN v_fields ? 'rgm_contact' THEN v_fields ->> 'rgm_contact' ELSE rgm_contact END,
      rgm_email       = CASE WHEN v_fields ? 'rgm_email'   THEN v_fields ->> 'rgm_email'   ELSE rgm_email   END,
      agency          = v_new_agency,
      detachment_id   = v_final_det,
      manually_edited = true,
      edited_by       = p_editor,
      edited_at       = now(),
      updated_at      = now()
    WHERE id = p_store_id;

    -- The store UPDATE's code-sync trigger holds the detachments row lock, so a classification committed while this call waited is seen here (a fresh READ
    -- COMMITTED snapshot per statement) and one committing later waits on that lock. A real link to a franchise post is refused: a franchise decision is never
    -- erased by a link. The private exception rolls the store write (and the trigger's copies) back with this block.
    IF v_eff = 'link' AND EXISTS (SELECT 1 FROM public.mcdo_detachment_recon rc
                                   WHERE rc.detachment_id = p_detachment_id AND rc.classification = 'franchise') THEN
      RAISE EXCEPTION 'mcdo_save_store: post is franchise';
    END IF;
  EXCEPTION
  WHEN raise_exception THEN
    -- Only this block's own refusal is answered; any other raise_exception (a trigger's) is a real error. Nothing was written.
    IF SQLERRM IS DISTINCT FROM 'mcdo_save_store: post is franchise' THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object('status', 'classified');
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique index (mcdo_stores_code_name_uq on a store_name patch) is a real error
    END IF;
    -- The update was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- A real link retires the "intentionally unlinked" classification (a no-op link, v_eff = keep, leaves it). A franchise row never gets here (refused above).
  IF v_eff = 'link' THEN
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'agency', v_new_agency,
    'detachment_id', v_final_det,
    'prior_detachment_id', v_cur_det,
    'agency_changed', v_agency_changed
  );
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) IS
  'McDonald''s Stores-page save in one transaction (#2012): fields + link keep/link/unlink + agency default, refuses a detachment that holds another store, clears the recon row on a real link. A link to a franchise post answers classified and writes nothing (change or return the post on Reconcile first). Locks mcdo_stores (id order) then, through the trigger, detachments. service_role only.';

-- 8. mcdo_unlink_store: a 5th defaulted parameter would leave the 4-argument function beside it and make every 4-argument call ambiguous, so the 4-argument
--    one is DROPPED and the 5-argument one created (grants restated for the new signature; 3- and 4-argument calls keep resolving through the defaults).
drop function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz);

CREATE FUNCTION public.mcdo_unlink_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid DEFAULT NULL,
  p_expected_updated_at timestamptz DEFAULT NULL,
  p_restore_recon jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
  v_store_id uuid;
  v_store_code text;
  v_updated_at timestamptz;
BEGIN
  IF p_expected_updated_at IS NOT NULL AND p_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;
  -- p_restore_recon is the token undo's compensation only (pair mode + token): without both it is refused and nothing is written.
  IF p_restore_recon IS NOT NULL AND (p_expected_updated_at IS NULL OR p_store_id IS NULL OR jsonb_typeof(p_restore_recon) <> 'object') THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  -- Plain read, no lock: the detachments row is only locked after the store row (see LOCK ORDER in 20261124100000).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- The store row, locked FIRST. Pair mode names the store; detachment mode finds it through the 1:1 partial unique index.
  -- Either way the WHERE is re-checked after any wait, so a store moved meanwhile matches nothing (and updated_at is the value after that wait).
  SELECT s.id, s.store_code, s.updated_at INTO v_store_id, v_store_code, v_updated_at
    FROM public.mcdo_stores s
   WHERE s.detachment_id = p_detachment_id
     AND (p_store_id IS NULL OR s.id = p_store_id)
   FOR UPDATE;
  IF v_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_linked');
  END IF;

  -- The guard: the pair is linked but the row was written since the caller's link (unlinked and linked again by someone else, or edited): not ours to undo.
  IF p_expected_updated_at IS NOT NULL AND v_updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  -- Unlink + drop the Eaglewatch flag the link set (never any other agency). The row is locked, so reading agency here is race-free.
  UPDATE public.mcdo_stores
     SET detachment_id = NULL,
         agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
         updated_at = now()
   WHERE id = v_store_id;

  -- detachments has no updated_at. Only the code this store set; a different (or already null) code is left alone.
  UPDATE public.detachments SET store_code = NULL
   WHERE id = p_detachment_id AND store_code = v_store_code;

  -- Restore the recon row the refused link deleted (mcdo_link_store's prior_recon), in THIS transaction. The detachments update above is conditional (only a
  -- code this store set), so the lock is taken explicitly: FOR NO KEY UPDATE, the strength mcdo_change_classification holds, BEFORE the
  -- insert (F7). Order stays mcdo_stores -> detachments -> (trigger) guard_uirs -> sends. The insert fires trg_mcdo_recon_franchise_reset, so a restored
  -- franchise row resets the post's unlocked sends here. An invalid classification raises (23514) and the whole undo rolls back with it. ON CONFLICT DO
  -- NOTHING: a row that already exists is a newer decision and is kept.
  IF p_restore_recon IS NOT NULL THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
    INSERT INTO public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at)
    VALUES (p_detachment_id, p_restore_recon ->> 'classification', p_restore_recon ->> 'note',
            nullif(p_restore_recon ->> 'reviewed_by', '')::uuid, coalesce(nullif(p_restore_recon ->> 'reviewed_at', '')::timestamptz, now()))
    ON CONFLICT (detachment_id) DO NOTHING;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'store_id', v_store_id, 'store_code', v_store_code);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) TO service_role;

COMMENT ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) IS
  'Atomic McDonald''s store unlink (#1984): unlink + clear the Eaglewatch agency flag + clear the matching detachments.store_code in one transaction. Locks mcdo_stores then detachments (linkOne''s order). Optional p_expected_updated_at (pair mode only; with no store: bad_input): unlinks only while the store row''s updated_at still equals it (mcdo_link_store''s link_token), else answers changed and writes nothing. Optional p_restore_recon (token undo only, else bad_input): the recon row mcdo_link_store deleted (its prior_recon), re-inserted in the same transaction (ON CONFLICT DO NOTHING); the franchise trigger then resets the post''s sends. service_role only.';

-- 9. Postconditions (catalog only, replay-safe).
do $verify_mcdo_franchise$
declare
  problems text[] := array[]::text[];
  f regprocedure;
  v_cfg text[];
  fns constant text[] := array[
    'public.mcdo_transition(uuid,text[],integer,text,jsonb,uuid,text,text)', 'public.uir_mcdo_progress(jsonb)', 'public.mcdo_recon_franchise_reset()',
    'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)', 'public.mcdo_link_store(uuid,uuid,uuid,boolean)',
    'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'public.mcdo_franchise_pending_sends(integer)', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)'];
  x text;
begin
  foreach x in array fns loop
    f := x::regprocedure;
    if has_function_privilege('anon', f, 'EXECUTE') then problems := problems || (x || ' is executable by anon'); end if;
    if has_function_privilege('authenticated', f, 'EXECUTE') then problems := problems || (x || ' is executable by authenticated'); end if;
    if exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = f and a.grantee = 0) then
      problems := problems || (x || ' is executable by PUBLIC');
    end if;
    select proconfig into v_cfg from pg_proc where oid = f;
    if v_cfg is null or not exists (select 1 from unnest(v_cfg) c where c like 'search_path=%') then problems := problems || (x || ' has no pinned search_path'); end if;
  end loop;
  if not has_function_privilege('service_role', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)'::regprocedure, 'EXECUTE') then problems := problems || 'mcdo_change_classification: service_role cannot execute'::text; end if;
  if not has_function_privilege('service_role', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure, 'EXECUTE') then problems := problems || 'mcdo_unlink_store: service_role cannot execute'::text; end if;
  if not (select prosecdef from pg_proc where oid = 'public.mcdo_recon_franchise_reset()'::regprocedure) then problems := problems || 'the reset trigger function is not SECURITY DEFINER'::text; end if;
  if (select prosecdef from pg_proc where oid = 'public.mcdo_link_store(uuid,uuid,uuid,boolean)'::regprocedure) then problems := problems || 'mcdo_link_store must stay SECURITY INVOKER'::text; end if;
  if (select prosecdef from pg_proc where oid = 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure) then problems := problems || 'mcdo_unlink_store must stay SECURITY INVOKER'::text; end if;
  if (select prosecdef from pg_proc where oid = 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)'::regprocedure) then problems := problems || 'mcdo_save_store must stay SECURITY INVOKER'::text; end if;
  if position('post is franchise' in (select prosrc from pg_proc where oid = 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)'::regprocedure)) = 0 then problems := problems || 'mcdo_save_store lacks the franchise check'::text; end if;
  if (select count(*) from pg_proc where proname = 'mcdo_unlink_store' and pronamespace = 'public'::regnamespace) <> 1 then problems := problems || 'mcdo_unlink_store must have exactly one overload'::text; end if;
  if position('prior_recon' in (select prosrc from pg_proc where oid = 'public.mcdo_link_store(uuid,uuid,uuid,boolean)'::regprocedure)) = 0 then problems := problems || 'mcdo_link_store does not answer prior_recon'::text; end if;
  if position('p_restore_recon' in (select prosrc from pg_proc where oid = 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure)) = 0 then problems := problems || 'mcdo_unlink_store lacks p_restore_recon'::text; end if;
  if position('skipped_franchise' in (select prosrc from pg_proc where oid = 'public.mcdo_transition(uuid,text[],integer,text,jsonb,uuid,text,text)'::regprocedure)) = 0 then problems := problems || 'mcdo_transition does not accept skipped_franchise'::text; end if;
  if position('skipped_franchise' in (select prosrc from pg_proc where oid = 'public.uir_mcdo_progress(jsonb)'::regprocedure)) = 0 then problems := problems || 'uir_mcdo_progress does not exclude skipped_franchise'::text; end if;
  if position('skipped_franchise' in (select pg_get_constraintdef(oid) from pg_constraint where conname = 'uir_mcdo_sends_state_check' and conrelid = 'public.uir_mcdo_sends'::regclass)) = 0 then problems := problems || 'the state CHECK does not allow skipped_franchise'::text; end if;
  if position('franchise' in (select pg_get_constraintdef(oid) from pg_constraint where conname = 'mcdo_detachment_recon_classification_check' and conrelid = 'public.mcdo_detachment_recon'::regclass)) = 0 then problems := problems || 'the classification CHECK does not allow franchise'::text; end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.mcdo_detachment_recon'::regclass and t.tgname = 'trg_mcdo_recon_franchise_reset' and not t.tgisinternal and t.tgenabled = 'O') then
    problems := problems || 'the franchise reset trigger is missing or disabled'::text;
  end if;
  if array_length(problems, 1) > 0 then
    raise exception 'mcdo_franchise postcondition failed: %', array_to_string(problems, '; ');
  end if;
end $verify_mcdo_franchise$;
