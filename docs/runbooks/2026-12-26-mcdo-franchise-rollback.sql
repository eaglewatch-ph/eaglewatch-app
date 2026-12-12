-- docs/runbooks/2026-12-26-mcdo-franchise-rollback.sql
-- ROLLBACK of supabase/migrations/20261226100000_mcdo_franchise.sql. OWNER-RUN ONLY, on the owner's go; dry-run first inside `begin; <this file's body>; rollback;`.
-- Never `supabase db push`.
--
-- WHICH SECTION. Check first (two counts, read-only):
--   select count(*) from public.uir_mcdo_sends where state = 'skipped_franchise';
--   select count(*) from public.mcdo_detachment_recon where classification = 'franchise';
-- Both 0 (PRE-USE): steps 2-4 below find nothing and do nothing; the file is the plain structural revert (5), and the app may be reverted in either order.
-- Either count above 0 (POST-USE): an app-only revert is NOT safe. The old McdoSendChip switch has no case for skipped_franchise and returns undefined, which its
--   caller destructures (components/reports/McdoSendChip.tsx), and the old Reconcile code cannot read a franchise row. So the order is DB FIRST, then app, as ONE
--   quiesced transaction: pause the sender (mcdo_form_settings.send_paused_at, via the admin page) and make no Reconcile edits during the window, then run this
--   whole file (it is one transaction: begin ... commit). After the commit, Reconcile classify fails until the app is reverted (mcdo_change_classification is gone),
--   so revert the app IMMEDIATELY. The decisions survive in backups.mcdo_franchise_rollback_backup (kind 'recon' = the franchise recon rows, kind 'send' = the
--   skipped_franchise report ids); re-applying the migration and restoring those rows re-creates them.
--
-- WHAT IT DOES, in order:
--   1. DROP the reset trigger first (otherwise step 4's deletes would re-reset reports one row at a time, and the trigger function is going away anyway).
--   2. BACK UP the franchise recon rows and the skipped_franchise send ids into backups.mcdo_franchise_rollback_backup (the existing private `backups` schema:
--      no grants to anon / authenticated; it holds review metadata, so REVOKE ALL is restated on the table).
--   3. DELETE the franchise recon rows (one statement; no trigger now, so no per-row lock-order concern).
--   4. ONE invalidate_mcdo_sends(p_uir_ids => <the backed-up send ids>): it writes the audit events, flushes the chain marks, takes G then S in ascending order and
--      sends every unlocked report back to received, where the OLD classifier decides again (held: no store link, as before). No hand-written held / hold-reason guess.
--      A report that was sent / uncertain / dispatching is never in that list (it never became skipped_franchise).
--   5. STRUCTURAL REVERT: the two CHECKs back to their old value lists, mcdo_transition and uir_mcdo_progress back to their previous bodies, the 5-argument
--      mcdo_unlink_store replaced by the 4-argument one of 20261216120000, mcdo_link_store back to its 20261216120000 body, and the trigger function and
--      mcdo_change_classification dropped (grants restated for every function); mcdo_save_store back to its 20261127100000 body (the migration only added a
--      franchise check; same signature, so a plain CREATE OR REPLACE, grants restated).
--   6. ASSERT zero skipped_franchise sends and zero franchise recon rows; the CHECK constraints would refuse the old lists otherwise, and a raise rolls everything back.
begin;
set local lock_timeout = '5s';

-- 1.
drop trigger if exists trg_mcdo_recon_franchise_reset on public.mcdo_detachment_recon;

-- 2.
create schema if not exists backups;
revoke all on schema backups from public, anon, authenticated;
grant usage on schema backups to service_role;
create table if not exists backups.mcdo_franchise_rollback_backup (
  kind           text not null check (kind in ('recon', 'send')),
  backed_up_at   timestamptz not null,
  detachment_id  uuid,
  classification text,
  note           text,
  reviewed_by    uuid,
  reviewed_at    timestamptz,
  uir_id         uuid
);
revoke all on backups.mcdo_franchise_rollback_backup from public, anon, authenticated;
insert into backups.mcdo_franchise_rollback_backup (kind, backed_up_at, detachment_id, classification, note, reviewed_by, reviewed_at)
  select 'recon', now(), r.detachment_id, r.classification, r.note, r.reviewed_by, r.reviewed_at
    from public.mcdo_detachment_recon r where r.classification = 'franchise';
insert into backups.mcdo_franchise_rollback_backup (kind, backed_up_at, uir_id)
  select 'send', now(), s.uir_id from public.uir_mcdo_sends s where s.state = 'skipped_franchise';

-- 3.
delete from public.mcdo_detachment_recon where classification = 'franchise';

-- 4. (a no-op pre-use: an empty id list matches nothing)
select public.invalidate_mcdo_sends(
  p_uir_ids => coalesce((select array_agg(b.uir_id order by b.uir_id) from backups.mcdo_franchise_rollback_backup b where b.kind = 'send' and b.backed_up_at = now()), '{}'::uuid[]),
  p_reason => 'franchise_rollback');

-- 5. structural revert. The functions are the previous migrations' bodies, copied verbatim.
alter table public.uir_mcdo_sends drop constraint if exists uir_mcdo_sends_state_check;
alter table public.uir_mcdo_sends add constraint uir_mcdo_sends_state_check
  check (state in ('received', 'held', 'skipped_repeat', 'skipped_duplicate', 'awaiting_ai', 'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed'));
alter table public.mcdo_detachment_recon drop constraint if exists mcdo_detachment_recon_classification_check;
alter table public.mcdo_detachment_recon add constraint mcdo_detachment_recon_classification_check
  check (classification in ('roving','non_store','no_store_found'));

-- transition: the 20261210100000 body (R-e G key-share after the advisory line, before S).
create or replace function public.mcdo_transition(
  p_uir uuid, p_expected_state text[], p_expected_input_rev integer, p_to text, p_patch jsonb,
  p_actor uuid, p_source text, p_reason text
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r       public.uir_mcdo_sends%rowtype;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  if p_to not in ('received', 'held', 'skipped_repeat', 'skipped_duplicate', 'awaiting_ai', 'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed') then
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

drop function if exists public.mcdo_recon_franchise_reset();
drop function if exists public.mcdo_change_classification(uuid, uuid, text, text, text, uuid);
drop function if exists public.mcdo_franchise_pending_sends(integer);
-- mcdo_link_store gained a 4th parameter (p_expect_unclassified): drop that signature, the 3-argument body of 20261216120000 is re-created just below.
drop function if exists public.mcdo_link_store(uuid, uuid, uuid, boolean);

CREATE OR REPLACE FUNCTION public.mcdo_link_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid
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
  -- commits. mcdo_save_store catches the same violation (D8): so do we, and answer the same refusal.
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

    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;

  EXCEPTION WHEN unique_violation THEN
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
  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code, 'prior_detachment_id', v_store_det, 'link_token', v_link_token);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) IS
  'Atomic McDonald''s store link (#2013): re-verify the target under a row lock, move any other store off the detachment, link, set detachments.store_code and clear the recon row in one transaction. Answers detachment_taken (writes nothing) when a concurrent save put another store on the detachment (#2077, D13). The ok answer carries prior_detachment_id (the store''s link before this call: null = this call linked it) and link_token (the store row''s updated_at after this call''s writes, for mcdo_unlink_store''s p_expected_updated_at). Locks mcdo_stores (id order) then detachments (mcdo_unlink_store''s order). service_role only.';

drop function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb);

CREATE FUNCTION public.mcdo_unlink_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid DEFAULT NULL,
  p_expected_updated_at timestamptz DEFAULT NULL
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

  RETURN jsonb_build_object('status', 'ok', 'store_id', v_store_id, 'store_code', v_store_code);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz) IS
  'Atomic McDonald''s store unlink (#1984): unlink + clear the Eaglewatch agency flag + clear the matching detachments.store_code in one transaction. Locks mcdo_stores then detachments (linkOne''s order). Optional p_expected_updated_at (pair mode only; with no store: bad_input): unlinks only while the store row''s updated_at still equals it (mcdo_link_store''s link_token), else answers changed and writes nothing. service_role only.';

-- mcdo_save_store: back to its 20261127100000 body (the franchise migration added one franchise check; same signature, so CREATE OR REPLACE; grants restated).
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
  -- lock cannot be seen by the lock statement (a free detachment has no row to lock), so the 1:1 index is the arbiter (D8).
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
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique index (mcdo_stores_code_name_uq on a store_name patch) is a real error
    END IF;
    -- The update was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- A real link retires the "intentionally unlinked" classification (a no-op link, v_eff = keep, leaves it).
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
  'McDonald''s Stores-page save in one transaction (#2012): fields + link keep/link/unlink + agency default, refuses a detachment that holds another store, clears the recon row on a real link. Locks mcdo_stores (id order) then, through the trigger, detachments. service_role only.';

-- 6. assertion: nothing franchise is left (the CHECKs above would already have refused it); one catalog check that the old shapes are back.
do $verify_mcdo_franchise_rollback$
begin
  if exists (select 1 from public.uir_mcdo_sends where state = 'skipped_franchise') or exists (select 1 from public.mcdo_detachment_recon where classification = 'franchise') then
    raise exception 'mcdo franchise rollback: a skipped_franchise send or a franchise recon row is left; nothing was changed';
  end if;
  if to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)') is not null or to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz)') is null then
    raise exception 'mcdo franchise rollback: mcdo_unlink_store is not the 4-argument function';
  end if;
  if to_regprocedure('public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)') is not null or to_regprocedure('public.mcdo_recon_franchise_reset()') is not null
     or to_regprocedure('public.mcdo_link_store(uuid,uuid,uuid,boolean)') is not null or to_regprocedure('public.mcdo_franchise_pending_sends(integer)') is not null then
    raise exception 'mcdo franchise rollback: a franchise function is left';
  end if;
  if position('post is franchise' in (select prosrc from pg_proc where oid = 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)'::regprocedure)) > 0 then
    raise exception 'mcdo franchise rollback: mcdo_save_store still carries the franchise check';
  end if;
  if exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
              where p.oid in ('public.mcdo_transition(uuid,text[],integer,text,jsonb,uuid,text,text)'::regprocedure, 'public.uir_mcdo_progress(jsonb)'::regprocedure,
                              'public.mcdo_link_store(uuid,uuid,uuid)'::regprocedure, 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz)'::regprocedure)
                and (a.grantee = 0 or a.grantee in ('anon'::regrole::oid, 'authenticated'::regrole::oid))) then
    raise exception 'mcdo franchise rollback: a reverted function is executable by a session role';
  end if;
end $verify_mcdo_franchise_rollback$;

commit;
