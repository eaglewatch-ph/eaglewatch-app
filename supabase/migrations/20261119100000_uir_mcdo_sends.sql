-- UIR -> McDo form auto-send, data layer (plan docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, Task 2; spec D1-D20).
--
-- What this adds
--   * Tables: mcdo_form_settings (singleton), mcdo_form_targets, mcdo_type_mappings, uir_mcdo_sends (one row per McDo UIR),
--     uir_mcdo_attempts (immutable ledger of every POST), uir_mcdo_send_events (audit), mcdo_receipts (what is in McDo's form),
--     mcdo_chain_dirty, mcdo_trigger_errors, mcdo_form_imports, mcdo_form_import_rows.
--   * Trigger guard_uirs_mcdo_send_sync() on guard_uirs, which keeps uir_mcdo_sends in step with approvals and edits.
--   * RPCs the sender, classifier and admin screens call (service_role only): lease, claim, begin/finish attempt, test attempts,
--     recover, chain decisions, generic transition, invalidate, reconcile.
--   * RLS (admin tier, plus supervisors / scoped SAs on the four UIR-scoped tables), explicit grants, notification_registry rows.
--   * Backfill: McDo client resolved by NAME ('McDonalds'), one `received` backlog row per approved, non-deleted McDo UIR.
--
-- Nothing here sends anything: new_enabled and backlog_enabled start false. No McDo form id or URL appears in this file.
--
-- Decisions made while writing this (deviations from the plan text, all listed in the PR):
--   * chain_group = '<detachment_id>|<risk_category>|<incident_type>', set only when mcdo_type_mappings has an ACTIVE ONGOING row
--     for (risk_category, incident_type). The mapping seed (Task 3) must call invalidate_mcdo_sends() after seeding so existing rows
--     get their groups. mcdo_chain_dirty.generation comes from a sequence (strictly increasing across groups) instead of
--     "generation + 1": a deleted marker that is re-created would otherwise restart at 1 and could equal a row's old generation.
--   * mcdo_receipts keeps only `mcdo` target responses (test sends never write receipts); response_id is McDo's per-form integer
--     as text and is unique on its own, so no target column is needed.
--   * notification_registry.source only allows admin/personal/supervisor, so the kinds are source 'admin', key 'mcdo_form.<kind>'.
--   * mcdo_send_finish_attempt keeps the consecutive_failures / consecutive_uncertain counters (reset on sent); the sender decides
--     when to pause. It takes an optional retry time. mcdo_test_begin_attempt takes McDo's form id from env as an optional argument.
--   * Locked-row rule: a row is locked in sent / skipped_duplicate / uncertain, or with a dispatching `mcdo` attempt. Locked rows
--     only get edited_after_send / ineligible_after_send flags; ineligible_after_send follows eligibility (restore clears it).
--
-- Rollback (keeps all data; sending simply stops): turn both switches off in mcdo_form_settings and
--   drop trigger if exists trg_mcdo_send_sync on public.guard_uirs;
-- Never drop the tables: attempts and receipts are the only record of what McDo's form received.
--
-- DEPLOY (RLS + trigger on a hot table: owner go): dry-run on prod inside begin; ... rollback; then apply_migration; verify
-- has_table_privilege / relrowsecurity / the trigger exists / the singleton row and the backfilled row count.

-- =====================================================================================================================
-- 1. Tables
-- =====================================================================================================================

create table public.mcdo_form_settings (
  id                    boolean primary key default true check (id),
  mcdo_client_id        uuid references public.clients(id),
  new_enabled           boolean not null default false,
  new_enabled_at        timestamptz,
  new_enabled_by        uuid,
  new_cap_run           integer not null default 20  check (new_cap_run > 0),
  new_cap_day           integer not null default 400 check (new_cap_day > 0),
  backlog_enabled       boolean not null default false,
  backlog_enabled_by    uuid,
  backlog_started_on    date,
  backlog_continue_at   timestamptz,
  backlog_paused        boolean not null default false,
  ramp_day1             integer not null default 50  check (ramp_day1 > 0),
  ramp_days2to4         integer not null default 200 check (ramp_days2to4 > 0),
  ramp_after            integer not null default 600 check (ramp_after > 0),
  window_start          time not null default '07:00',
  window_end            time not null default '21:00',
  ai_paused_at          timestamptz,
  ai_paused_reason      text,
  send_paused_at        timestamptz,
  send_paused_reason    text,
  consecutive_failures  integer not null default 0,
  consecutive_uncertain integer not null default 0,
  consecutive_presend   integer not null default 0,  -- proven pre-send network failures in a row (backoff only; never a failure)
  backoff_until         timestamptz,
  mapping_version       integer not null default 1,
  import_confirmed_at   timestamptz,
  import_confirmed_by   uuid,
  lease_owner           uuid,
  lease_expires_at      timestamptz,
  updated_by            uuid,
  updated_at            timestamptz not null default now(),
  constraint mcdo_form_settings_window_ck check (window_start < window_end)
);

-- The McDo client is resolved by NAME (lib/mcdo-stores/constants.ts MCDO_CLIENT_NAME); null when there is not exactly one match
-- (a fresh local stack has none), and mcdo_reconcile() re-checks it daily.
insert into public.mcdo_form_settings (id, mcdo_client_id)
values (true, (select case when count(*) = 1 then (array_agg(c.id))[1] end from public.clients c where c.name = 'McDonalds'));

create table public.mcdo_form_targets (
  target          text primary key check (target in ('test', 'mcdo')),
  form_url        text,
  form_id         text,
  tenant_id       text,
  owner_id        text,
  definition      jsonb,
  definition_hash text,
  approved_hash   text,
  checked_at      timestamptz,
  updated_at      timestamptz not null default now(),
  -- The real McDo form address lives only in Production's environment, never in a row.
  constraint mcdo_form_targets_mcdo_no_url check (target <> 'mcdo' or form_url is null)
);
insert into public.mcdo_form_targets (target) values ('test'), ('mcdo');

create table public.mcdo_type_mappings (
  id          bigint generated always as identity primary key,
  our_colour  text not null check (our_colour in ('blue', 'red', 'orange', 'green')),
  our_type    text not null,
  mcdo_type   text,
  ongoing     boolean not null default false,
  active      boolean not null default true,
  note        text,
  updated_by  uuid,
  updated_at  timestamptz not null default now(),
  constraint mcdo_type_mappings_unique unique (our_colour, our_type)
);

create table public.uir_mcdo_sends (
  uir_id                 uuid primary key references public.guard_uirs(id) on delete restrict,
  lane                   text not null check (lane in ('new', 'backlog')),
  state                  text not null check (state in ('received', 'held', 'skipped_repeat', 'skipped_duplicate', 'awaiting_ai',
                                                         'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed')),
  input_rev              integer not null default 1,
  prepared_input_rev     integer,
  hold_reasons           text[] not null default '{}'
                           check (hold_reasons <@ array['held_type', 'no_classification', 'no_store_link', 'store_incomplete', 'store_closed',
                                                        'pc_not_in_form', 'form_changed', 'too_long', 'incident_time_suspect', 'ai_failed',
                                                        'incomplete_answers']::text[]),
  held_checked_at        timestamptz,
  incident_day           date not null,
  filed_at               timestamptz not null,
  chain_group            text,
  chain_generation       bigint,
  ready_at               timestamptz,
  approved_by            uuid,
  mcdo_status            text check (mcdo_status in ('FOR FOLLOW-UP', 'PROGRESS REPORT TO FOLLOW', 'CASE CLOSED')),
  status_source          text check (status_source in ('sa', 'rule')),
  override_mcdo_type     text,
  override_by            uuid,
  ai_suggested_type      text,
  -- Stamped just before the model is asked for a type suggestion: a held_type row without it was never asked (a run budget
  -- or deadline skipped it) and is asked by a later run; with it, a failed or empty answer is not retried hourly.
  ai_type_asked_at       timestamptz,
  ai_tidy                text check (ai_tidy in ('pending', 'applied', 'no_fixes')),
  ai_op_id               uuid,
  ai_failures            integer not null default 0,
  chain_first_uir_id     uuid,
  repeat_of_uir_id       uuid,
  is_update              boolean not null default false,
  force_send             boolean not null default false,
  mapping_version        integer,
  store_hash             text,
  definition_hash        text,
  response_id            text,
  sent_attempt_id        uuid,
  sent_at                timestamptz,
  duplicate_response_id  text,
  duplicate_cleared_by   uuid,
  claim_id               uuid,
  claimed_at             timestamptz,
  edited_after_send      boolean not null default false,
  ineligible_after_send  boolean not null default false,
  last_error_code        text,
  next_attempt_at        timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index uir_mcdo_sends_queue_idx on public.uir_mcdo_sends (state, lane, incident_day, filed_at, uir_id);
create index uir_mcdo_sends_chain_idx on public.uir_mcdo_sends (chain_group);
create index uir_mcdo_sends_held_idx  on public.uir_mcdo_sends (state, held_checked_at);
-- The deferred-suggestion query (load.ts deferredTypeSends): held rows never asked, oldest first. Partial, but not tiny: it also holds every row held for a non-type reason, whose ai_type_asked_at stays null; it still skips every row that is not held.
create index uir_mcdo_sends_deferred_type_idx on public.uir_mcdo_sends (created_at, uir_id) where state = 'held' and ai_type_asked_at is null;
create unique index uir_mcdo_sends_response_id_uq on public.uir_mcdo_sends (response_id) where response_id is not null;

create table public.uir_mcdo_attempts (
  id               uuid primary key default gen_random_uuid(),
  uir_id           uuid not null references public.guard_uirs(id) on delete restrict,
  target           text not null check (target in ('test', 'mcdo')),
  claim_id         uuid,
  lease_owner      uuid,
  input_rev        integer,
  payload          jsonb not null,
  payload_hash     text not null,
  definition_hash  text not null,
  mapping_version  integer,
  phase            text not null default 'dispatching' check (phase in ('dispatching', 'replied', 'abandoned')),
  outcome          text check (outcome in ('sent', 'rejected', 'throttled', 'uncertain', 'network_presend', 'form_closed')),
  http_status      integer,
  response_id      text,
  started_at       timestamptz not null default now(),
  finished_at      timestamptz,
  actor            uuid,
  constraint uir_mcdo_attempts_outcome_ck check ((phase = 'replied') = (outcome is not null))
);
create index uir_mcdo_attempts_uir_idx on public.uir_mcdo_attempts (uir_id, started_at);
create index uir_mcdo_attempts_open_idx on public.uir_mcdo_attempts (started_at) where phase = 'dispatching';
-- One unresolved McDo POST per UIR, and at most one `sent` reply per UIR: the database backstops the RPC checks.
create unique index uir_mcdo_attempts_one_dispatching_uq on public.uir_mcdo_attempts (uir_id) where target = 'mcdo' and phase = 'dispatching';
create unique index uir_mcdo_attempts_one_sent_uq        on public.uir_mcdo_attempts (uir_id) where target = 'mcdo' and outcome = 'sent';

create table public.uir_mcdo_send_events (
  id          bigint generated always as identity primary key,
  uir_id      uuid not null references public.guard_uirs(id) on delete restrict,
  from_state  text,
  to_state    text not null,
  actor       uuid,
  source      text not null check (source in ('trigger', 'classifier', 'ai', 'sender', 'sa', 'admin', 'import', 'sweep', 'reconcile')),
  detail      jsonb,
  created_at  timestamptz not null default now()
);
create index uir_mcdo_send_events_uir_idx on public.uir_mcdo_send_events (uir_id, id);

-- The single ledger of what is in McDo's form for which UIR (only `mcdo` target responses; test sends never write here).
create table public.mcdo_receipts (
  response_id  text primary key,
  uir_id       uuid not null unique references public.guard_uirs(id) on delete restrict,
  source       text not null check (source in ('sent', 'manual', 'duplicate', 'import_resolved')),
  created_at   timestamptz not null default now()
);

create sequence public.mcdo_chain_generation_seq;
create table public.mcdo_chain_dirty (
  chain_group  text primary key,
  generation   bigint not null,  -- set by mcdo_bump_chain_dirty() from mcdo_chain_generation_seq (no default: no session grant needed)
  dirtied_at   timestamptz not null default now()
);

create table public.mcdo_trigger_errors (
  id          bigint generated always as identity primary key,
  uir_id      uuid,
  sqlstate    text,
  created_at  timestamptz not null default now()
);

-- Matching fields only: the workbook is reduced in the browser, no narrative column ever reaches the server.
create table public.mcdo_form_imports (
  id            uuid primary key default gen_random_uuid(),
  filename      text not null,
  uploaded_by   uuid,
  status        text not null default 'loading' check (status in ('loading', 'finished', 'confirmed', 'discarded')),
  total_rows    integer not null default 0,
  summary       jsonb,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  confirmed_at  timestamptz,
  confirmed_by  uuid
);
create table public.mcdo_form_import_rows (
  id             bigint generated always as identity primary key,
  import_id      uuid not null references public.mcdo_form_imports(id) on delete cascade,
  response_id    text not null,
  store_number   text not null,
  date_reported  date,
  when_date      date,
  mcdo_type      text,
  agency         text not null,
  linked_uir_id  uuid,
  link_kind      text check (link_kind in ('duplicate', 'import_resolved', 'ours')),
  created_at     timestamptz not null default now(),
  constraint mcdo_form_import_rows_unique unique (import_id, response_id)
);
create unique index mcdo_form_import_rows_linked_uq on public.mcdo_form_import_rows (response_id) where linked_uir_id is not null;

-- =====================================================================================================================
-- 2. Append-only guards (attempts, receipts, events)
-- =====================================================================================================================

create function public.mcdo_attempts_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $fn$
begin
  if tg_op = 'DELETE' then
    raise exception 'uir_mcdo_attempts is append-only';
  end if;
  -- the one update that keeps the phase: a still-dispatching mcdo attempt records the response id of a 200 whose reply could not
  -- be written (mcdo_send_stash_response); nothing else on the row may change, and a stashed id never changes again
  if (old.phase = 'dispatching' and new.phase = 'dispatching') then
    if old.target = 'mcdo' and old.response_id is null and new.response_id is not null
       and (to_jsonb(old) - array['http_status', 'response_id']) is not distinct from (to_jsonb(new) - array['http_status', 'response_id']) then
      return new;
    end if;
    raise exception 'uir_mcdo_attempts: illegal phase change % -> %', old.phase, new.phase;
  end if;
  -- the only other legal updates: dispatching -> replied | abandoned, and abandoned -> replied (a late receipt)
  if (old.phase = 'dispatching' and new.phase in ('replied', 'abandoned')) or (old.phase = 'abandoned' and new.phase = 'replied') then
    if (to_jsonb(old) - array['phase', 'outcome', 'http_status', 'response_id', 'finished_at'])
       is distinct from (to_jsonb(new) - array['phase', 'outcome', 'http_status', 'response_id', 'finished_at']) then
      raise exception 'uir_mcdo_attempts: only the reply columns may change';
    end if;
    return new;
  end if;
  raise exception 'uir_mcdo_attempts: illegal phase change % -> %', old.phase, new.phase;
end
$fn$;
create trigger trg_mcdo_attempts_guard before update or delete on public.uir_mcdo_attempts
  for each row execute function public.mcdo_attempts_guard();

create function public.mcdo_forbid_change() returns trigger
language plpgsql set search_path = public, pg_temp as $fn$
begin
  raise exception '% is append-only', tg_table_name;
end
$fn$;
-- Receipts are append-only with exactly one exception: mcdo_clear_duplicate() may delete a receipt whose source is 'duplicate'
-- (it only recorded that McDo already held the report). The RPC sets a transaction-local flag naming the UIR just before the
-- delete and clears it right after; nothing else sets it, and every update and every other delete still fails.
create function public.mcdo_receipts_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $fn$
begin
  if tg_op = 'DELETE' and old.source = 'duplicate' and current_setting('mcdo.clearing_duplicate', true) = old.uir_id::text then
    return old;
  end if;
  raise exception '% is append-only', tg_table_name;
end
$fn$;
create trigger trg_mcdo_receipts_immutable before update or delete on public.mcdo_receipts
  for each row execute function public.mcdo_receipts_guard();
create trigger trg_mcdo_events_immutable before update or delete on public.uir_mcdo_send_events
  for each row execute function public.mcdo_forbid_change();

-- =====================================================================================================================
-- 3. Internal helpers (no session role calls these)
-- =====================================================================================================================

-- Strips exactly what JavaScript's String.prototype.trim strips (the app resolves a UIR's type with .trim(), lib/mcdo-form/mapping.ts),
-- which btrim() does not (it knows only the space). Every incident_type / mapping type comparison below goes through this.
create function public.mcdo_js_trim(p_text text) returns text
language sql immutable set search_path = public, pg_temp as $fn$
  select regexp_replace(p_text, '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g')
$fn$;

-- '<detachment>|<colour>|<type>' for an ongoing mapped type, else null. The type is the trimmed one, as the app resolves it.
create function public.mcdo_chain_group(p_detachment uuid, p_colour text, p_type text) returns text
language sql stable set search_path = public, pg_temp as $fn$
  select case when p_detachment is not null and exists (
    select 1 from public.mcdo_type_mappings m
     where m.our_colour = p_colour and m.our_type = public.mcdo_js_trim(p_type) and m.active and m.ongoing
  ) then p_detachment::text || '|' || p_colour || '|' || public.mcdo_js_trim(p_type) end
$fn$;

-- sent / skipped_duplicate / uncertain, or any row with an unresolved mcdo attempt.
create function public.mcdo_row_locked(p_uir uuid, p_state text) returns boolean
language sql stable set search_path = public, pg_temp as $fn$
  select p_state in ('sent', 'skipped_duplicate', 'uncertain') or exists (
    select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching')
$fn$;

-- SECURITY DEFINER: the sender, classifier and admin actions call this directly as service_role, which can only SELECT mcdo_chain_dirty.
create function public.mcdo_bump_chain_dirty(p_group text) returns void
language sql security definer set search_path = public, pg_temp as $fn$
  insert into public.mcdo_chain_dirty (chain_group, generation, dirtied_at)
  values (p_group, nextval('public.mcdo_chain_generation_seq'), now())
  on conflict (chain_group) do update set generation = excluded.generation, dirtied_at = now()
$fn$;

-- Applies a state-rules patch from the allowlist and moves the row to p_to. Locks nothing itself (callers hold the row lock).
create function public.mcdo_patch_send(p_uir uuid, p_to text, p_patch jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  k       text;
  v_sets  text := '';
  v_allow text[] := array['hold_reasons', 'held_checked_at', 'mcdo_status', 'status_source', 'override_mcdo_type', 'override_by',
    'ai_suggested_type', 'ai_type_asked_at', 'ai_tidy', 'ai_op_id', 'ai_failures', 'prepared_input_rev', 'chain_generation', 'chain_first_uir_id',
    'repeat_of_uir_id', 'is_update', 'force_send', 'mapping_version', 'store_hash', 'definition_hash', 'response_id', 'sent_at',
    'duplicate_response_id', 'duplicate_cleared_by', 'claim_id', 'claimed_at', 'next_attempt_at', 'last_error_code', 'ready_at', 'lane'];
begin
  for k in select jsonb_object_keys(coalesce(p_patch, '{}'::jsonb)) loop
    if not (k = any (v_allow)) then
      raise exception 'mcdo patch key not allowed: %', k;
    end if;
    v_sets := v_sets || format(', %I = p.%I', k, k);
  end loop;
  execute format(
    'update public.uir_mcdo_sends s set state = $2, updated_at = now()%s from jsonb_populate_record(null::public.uir_mcdo_sends, $1) p where s.uir_id = $3',
    v_sets) using coalesce(p_patch, '{}'::jsonb), p_to, p_uir;
end
$fn$;

-- The State rules of the plan, applied to one UIR from its CURRENT guard_uirs data. Called by the trigger, invalidate and reconcile.
-- Lock order: the caller holds the guard_uirs row; this takes the send row (FOR UPDATE), then settings (FOR SHARE), then marks chains.
-- Returns the new state when it changed an UNLOCKED row (or created one), else null (no row, locked row, nothing to do).
create function public.mcdo_apply_state_rules(
  p_uir uuid, p_source text, p_sent_changed boolean, p_type_changed boolean, p_force boolean, p_client uuid default null
) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  g          public.guard_uirs%rowtype;
  r          public.uir_mcdo_sends%rowtype;
  st         public.mcdo_form_settings%rowtype;
  v_has      boolean;
  v_client   uuid;
  v_elig     boolean;
  v_enter    boolean;
  v_day      date;
  v_group    text;
  v_op       text;
  v_ai_exc   boolean;
  v_lane     text;
  v_recon    boolean := (p_source = 'reconcile');
begin
  select * into g from public.guard_uirs where id = p_uir;
  if not found then return null; end if;

  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  v_has := found;
  if not v_has then
    -- plain read first: most guard_uirs edits are for other clients and must not take the settings lock
    select s.mcdo_client_id into v_client from public.mcdo_form_settings s;
    v_client := coalesce(p_client, v_client);
    if v_client is null or g.client_id is distinct from v_client then return null; end if;
  end if;

  select * into st from public.mcdo_form_settings for share;
  if not found then return null; end if;
  v_client := coalesce(p_client, st.mcdo_client_id);

  -- guard_uirs.client_id is nullable: a NULL must read as "not eligible", never as an unknown that skips an `if not (...)`
  v_elig := coalesce(v_client is not null and g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null, false);
  v_day := (g.incident_date at time zone 'Asia/Manila')::date;
  v_group := case when v_elig then public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type) end;

  if not v_has then
    if not v_elig then return null; end if;
    v_lane := case when st.new_enabled_at is not null
                    and (case when v_recon then coalesce(g.approved_at, g.created_at) else now() end) >= st.new_enabled_at
                   then 'new' else 'backlog' end;
    insert into public.uir_mcdo_sends (uir_id, lane, state, ready_at, approved_by, incident_day, filed_at, chain_group)
    values (p_uir, v_lane, 'received', case when v_recon then now() else now() + interval '60 seconds' end,
            case when v_recon then null else auth.uid() end, v_day, g.created_at, v_group);
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
    values (p_uir, null, 'received', auth.uid(), p_source, jsonb_build_object('lane', v_lane));
    if v_group is not null then perform public.mcdo_bump_chain_dirty(v_group); end if;
    return 'received';
  end if;

  -- Locked rows never move: flags only.
  if public.mcdo_row_locked(p_uir, r.state) then
    update public.uir_mcdo_sends
       set edited_after_send = edited_after_send or (p_sent_changed and not p_force),
           ineligible_after_send = not v_elig,
           updated_at = now()
     where uir_id = p_uir
       and (edited_after_send is distinct from (edited_after_send or (p_sent_changed and not p_force))
            or ineligible_after_send is distinct from (not v_elig));
    return null;
  end if;

  if not v_elig then
    if r.state = 'not_eligible' then return null; end if;
    update public.uir_mcdo_sends set
      state = 'not_eligible', input_rev = input_rev + 1, prepared_input_rev = null, hold_reasons = '{}', held_checked_at = null,
      chain_group = null, chain_generation = null, chain_first_uir_id = null, repeat_of_uir_id = null, is_update = false,
      ai_tidy = null, ai_op_id = null, ai_failures = 0, ai_suggested_type = null, ai_type_asked_at = null, claim_id = null, claimed_at = null,
      next_attempt_at = null, last_error_code = null, mapping_version = null, store_hash = null, definition_hash = null,
      updated_at = now()
     where uir_id = p_uir;
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source)
    values (p_uir, r.state, 'not_eligible', auth.uid(), p_source);
    if r.chain_group is not null then perform public.mcdo_bump_chain_dirty(r.chain_group); end if;
    return 'not_eligible';
  end if;

  v_enter := (r.state = 'not_eligible');
  v_op := nullif(current_setting('app.mcdo_presend_op', true), '');
  v_ai_exc := v_op is not null and r.ai_op_id is not null and r.ai_op_id::text = v_op and r.state = 'awaiting_ai'
              and not v_enter and not p_force;

  if v_ai_exc then
    -- the AI apply RPC edits the text itself: bump input_rev, keep the row where it is (the RPC queues it in the same transaction)
    update public.uir_mcdo_sends set input_rev = input_rev + 1, incident_day = v_day, filed_at = g.created_at, chain_group = v_group,
           updated_at = now()
     where uir_id = p_uir;
    return null;
  end if;

  if not (v_enter or p_force or p_sent_changed) then return null; end if;

  update public.uir_mcdo_sends set
    state = 'received', input_rev = input_rev + 1, prepared_input_rev = null, hold_reasons = '{}', held_checked_at = null,
    incident_day = v_day, filed_at = g.created_at, chain_group = v_group, chain_generation = null, chain_first_uir_id = null,
    repeat_of_uir_id = null, is_update = false, ai_tidy = null, ai_op_id = null, ai_failures = 0, ai_suggested_type = null, ai_type_asked_at = null,
    claim_id = null, claimed_at = null, next_attempt_at = null, last_error_code = null, mapping_version = null,
    store_hash = null, definition_hash = null,
    override_mcdo_type = case when p_type_changed then null else override_mcdo_type end,
    override_by        = case when p_type_changed then null else override_by end,
    ready_at    = case when v_enter then (case when v_recon then now() else now() + interval '60 seconds' end) else ready_at end,
    approved_by = case when v_enter then (case when v_recon then null else auth.uid() end) else approved_by end,
    lane        = case when v_enter and not v_recon then
                    (case when st.new_enabled_at is not null and now() >= st.new_enabled_at then 'new' else 'backlog' end)
                  else lane end,
    updated_at = now()
   where uir_id = p_uir;
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, r.state, 'received', auth.uid(), p_source, case when v_enter then jsonb_build_object('entering', true) end);

  if r.chain_group is not null then perform public.mcdo_bump_chain_dirty(r.chain_group); end if;
  if v_group is not null and v_group is distinct from r.chain_group then perform public.mcdo_bump_chain_dirty(v_group); end if;
  return 'received';
end
$fn$;

-- =====================================================================================================================
-- 4. The guard_uirs trigger
-- =====================================================================================================================

create function public.guard_uirs_mcdo_send_sync() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_sent_changed boolean;
  v_type_changed boolean;
begin
  if tg_op = 'UPDATE' then
    -- the SENT fields (guard_id feeds REPORTED BY; submitted_by is not in the payload) + review_status + deleted_at; anything else (actions_taken, reviewer notes, ...) returns before any query
    if (old.who_text, old.what_text, old.when_text, old.where_text, old.why_text, old.how_text, old.risk_category, old.incident_type,
        old.store_id, old.detachment_id, old.incident_date, old.guard_id, old.client_id, old.review_status, old.deleted_at)
       is not distinct from
       (new.who_text, new.what_text, new.when_text, new.where_text, new.why_text, new.how_text, new.risk_category, new.incident_type,
        new.store_id, new.detachment_id, new.incident_date, new.guard_id, new.client_id, new.review_status, new.deleted_at) then
      return null;
    end if;
    v_sent_changed := (old.who_text, old.what_text, old.when_text, old.where_text, old.why_text, old.how_text, old.risk_category,
                       old.incident_type, old.store_id, old.detachment_id, old.incident_date, old.guard_id, old.client_id)
                      is distinct from
                      (new.who_text, new.what_text, new.when_text, new.where_text, new.why_text, new.how_text, new.risk_category,
                       new.incident_type, new.store_id, new.detachment_id, new.incident_date, new.guard_id, new.client_id);
    v_type_changed := (old.risk_category, old.incident_type) is distinct from (new.risk_category, new.incident_type);
  else
    v_sent_changed := true;
    v_type_changed := false;
  end if;

  -- An approval must never fail because of sending: a failure is recorded and the daily mcdo_reconcile() repairs it.
  begin
    perform public.mcdo_apply_state_rules(new.id, 'trigger', v_sent_changed, v_type_changed, false);
  exception when others then
    insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (new.id, sqlstate);
  end;
  return null;
end
$fn$;

create trigger trg_mcdo_send_sync
  after insert or update on public.guard_uirs
  for each row execute function public.guard_uirs_mcdo_send_sync();

-- =====================================================================================================================
-- 5. Backfill: every approved, non-deleted McDo UIR belongs to the backlog (oldest incident day first is the sender's job)
-- =====================================================================================================================

insert into public.uir_mcdo_sends (uir_id, lane, state, ready_at, incident_day, filed_at)
select g.id, 'backlog', 'received', now(), (g.incident_date at time zone 'Asia/Manila')::date, g.created_at
  from public.guard_uirs g
  join public.mcdo_form_settings s on s.mcdo_client_id = g.client_id
 where g.review_status = 'approved' and g.deleted_at is null
on conflict (uir_id) do nothing;

-- =====================================================================================================================
-- 6. Sender RPCs (service_role only)
-- =====================================================================================================================

create function public.mcdo_send_lease_acquire(p_owner uuid, p_seconds integer) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare n integer;
begin
  update public.mcdo_form_settings
     set lease_owner = p_owner, lease_expires_at = now() + make_interval(secs => p_seconds)
   where lease_owner is null or lease_expires_at is null or lease_expires_at <= now() or lease_owner = p_owner;
  get diagnostics n = row_count;
  return n > 0;
end
$fn$;

create function public.mcdo_send_lease_renew(p_owner uuid, p_seconds integer) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare n integer;
begin
  update public.mcdo_form_settings
     set lease_expires_at = now() + make_interval(secs => p_seconds)
   where lease_owner = p_owner and lease_expires_at > now();
  get diagnostics n = row_count;
  return n > 0;
end
$fn$;

create function public.mcdo_send_lease_release(p_owner uuid) returns void
language sql security definer set search_path = public, pg_temp as $fn$
  update public.mcdo_form_settings set lease_owner = null, lease_expires_at = null where lease_owner = p_owner
$fn$;

-- One queued row, oldest incident day first, to `sending`. The lease is checked with a plain read (settings are locked after send rows).
create function public.mcdo_send_claim(p_lane text, p_owner uuid, p_claim uuid) returns setof public.uir_mcdo_sends
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_id   uuid;
  v_try  integer := 0;
  r      public.uir_mcdo_sends;
begin
  if p_lane not in ('new', 'backlog') then raise exception 'unknown lane %', p_lane; end if;
  if not exists (select 1 from public.mcdo_form_settings s where s.lease_owner = p_owner and s.lease_expires_at > now()) then
    return;
  end if;
  -- SKIP LOCKED + LIMIT 1 can return nothing when a concurrent claim flips the first candidate between scan and lock: look again.
  while v_try < 3 loop
    v_try := v_try + 1;
    select s.uir_id into v_id
      from public.uir_mcdo_sends s
     where s.state = 'queued' and s.lane = p_lane
       and (s.ready_at is null or s.ready_at <= now())
       and (s.next_attempt_at is null or s.next_attempt_at <= now())
     order by s.incident_day, s.filed_at, s.uir_id
     limit 1
       for update skip locked;
    if v_id is not null then
      update public.uir_mcdo_sends
         set state = 'sending', claim_id = p_claim, claimed_at = now(), updated_at = now()
       where uir_id = v_id and state = 'queued'
      returning * into r;
      insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source) values (v_id, 'queued', 'sending', 'sender');
      return next r;
      return;
    end if;
  end loop;
  return;
end
$fn$;

-- The re-check before every POST. Locks: UIR FOR SHARE -> send row FOR UPDATE -> settings FOR SHARE -> dirty marker (plain read).
-- Returns the new attempt id, or null when anything changed since the row was claimed.
create function public.mcdo_send_begin_attempt(
  p_uir uuid, p_owner uuid, p_claim uuid, p_input_rev integer, p_payload jsonb, p_payload_hash text,
  p_definition_hash text, p_mapping_version integer, p_store_hash text
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  g         public.guard_uirs%rowtype;
  r         public.uir_mcdo_sends%rowtype;
  st        public.mcdo_form_settings%rowtype;
  v_hash    text;
  v_id      uuid;
begin
  select * into g from public.guard_uirs where id = p_uir for share;
  if not found then return null; end if;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found then return null; end if;
  select * into st from public.mcdo_form_settings for share;
  if not found then return null; end if;

  if st.lease_owner is distinct from p_owner or st.lease_expires_at is null or st.lease_expires_at <= now() then return null; end if;
  if r.state <> 'sending' or r.claim_id is distinct from p_claim or r.input_rev <> p_input_rev then return null; end if;
  if (st.mcdo_client_id is not null and g.client_id = st.mcdo_client_id and g.review_status = 'approved' and g.deleted_at is null) is not true then
    return null;
  end if;
  if r.lane = 'new' then
    if not st.new_enabled then return null; end if;
  else
    if not st.backlog_enabled or st.backlog_paused then return null; end if;
  end if;
  if st.send_paused_at is not null or st.ai_paused_at is not null then return null; end if;
  if st.backoff_until is not null and st.backoff_until > now() then return null; end if;
  if p_mapping_version is distinct from st.mapping_version then return null; end if;
  -- the row was classified under an older mapping
  if r.mapping_version is distinct from st.mapping_version then return null; end if;
  if r.store_hash is distinct from p_store_hash then return null; end if;
  select t.approved_hash into v_hash from public.mcdo_form_targets t where t.target = 'mcdo';
  if v_hash is null or p_definition_hash is distinct from v_hash then return null; end if;
  if r.chain_group is not null and exists (
       select 1 from public.mcdo_chain_dirty d where d.chain_group = r.chain_group and d.generation > coalesce(r.chain_generation, -1)) then
    return null;
  end if;
  if exists (select 1 from public.mcdo_receipts m where m.uir_id = p_uir) then return null; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return null; end if;

  begin
    insert into public.uir_mcdo_attempts (uir_id, target, claim_id, lease_owner, input_rev, payload, payload_hash, definition_hash, mapping_version, phase)
    values (p_uir, 'mcdo', p_claim, p_owner, p_input_rev, p_payload, p_payload_hash, p_definition_hash, p_mapping_version, 'dispatching')
    returning id into v_id;
  exception when unique_violation then
    return null;
  end;
  return v_id;
end
$fn$;

-- Resolves an attempt once. sent -> row sent + receipt; uncertain -> row uncertain; rejected / throttled -> row queued with a retry
-- time (counted as a failure); network_presend (proven pre-send failure) / form_closed (form not accepting responses) -> row queued
-- with a retry time and NO counter change. A late `sent` on an abandoned attempt moves an `uncertain` row to sent. Keeps the consecutive counters (the sender decides
-- when to pause). Lock order: send row, then the attempt, then settings.
create function public.mcdo_send_finish_attempt(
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

-- A 200 whose reply could not be written (the finish call failed): keep the response id on the still-dispatching mcdo attempt so the
-- next recovery resolves the row as sent instead of uncertain. Touches nothing else. Lock order: send row, then the attempt.
create function public.mcdo_send_stash_response(p_attempt uuid, p_response_id text, p_http_status integer) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uir  uuid;
  c      integer;
begin
  if coalesce(p_response_id, '') = '' then raise exception 'a stashed response needs the response id'; end if;
  select uir_id into v_uir from public.uir_mcdo_attempts where id = p_attempt and target = 'mcdo';
  if not found then return false; end if;
  perform 1 from public.uir_mcdo_sends where uir_id = v_uir for update;
  update public.uir_mcdo_attempts set response_id = p_response_id, http_status = p_http_status
   where id = p_attempt and target = 'mcdo' and phase = 'dispatching' and response_id is null;
  get diagnostics c = row_count;
  return c > 0;
end
$fn$;

-- Test sends: no dependency on, and no change to, the send row. Refuses unless the test target has a form id different from McDo's.
create function public.mcdo_test_begin_attempt(
  p_uir uuid, p_actor uuid, p_payload jsonb, p_payload_hash text, p_definition_hash text, p_mcdo_form_id text default null
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_test  text;
  v_mcdo  text;
  v_id    uuid;
begin
  select t.form_id into v_test from public.mcdo_form_targets t where t.target = 'test';
  select t.form_id into v_mcdo from public.mcdo_form_targets t where t.target = 'mcdo';
  if coalesce(v_test, '') = '' then return null; end if;
  if v_test = p_mcdo_form_id or v_test = v_mcdo then return null; end if;
  if not exists (select 1 from public.guard_uirs g where g.id = p_uir) then return null; end if;
  insert into public.uir_mcdo_attempts (uir_id, target, payload, payload_hash, definition_hash, phase, actor)
  values (p_uir, 'test', p_payload, p_payload_hash, p_definition_hash, 'dispatching', p_actor)
  returning id into v_id;
  return v_id;
end
$fn$;

create function public.mcdo_test_finish_attempt(p_attempt uuid, p_outcome text, p_http_status integer, p_response_id text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare a public.uir_mcdo_attempts%rowtype;
begin
  if p_outcome not in ('sent', 'rejected', 'throttled', 'uncertain') then raise exception 'unknown outcome %', p_outcome; end if;
  select * into a from public.uir_mcdo_attempts where id = p_attempt and target = 'test' for update;
  if not found or a.phase = 'replied' then return false; end if;
  update public.uir_mcdo_attempts
     set phase = 'replied', outcome = p_outcome, http_status = p_http_status, response_id = p_response_id, finished_at = now()
   where id = p_attempt;
  return true;
end
$fn$;

-- Run first by every sender run. p_stale_seconds = 2 x the lease. Returns how many rows / attempts it resolved. A stale mcdo attempt
-- with a stashed response id (see mcdo_send_stash_response) is resolved as sent, like finish_attempt; without one its row is uncertain.
create function public.mcdo_send_recover(p_stale_seconds integer) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_cut  timestamptz := now() - make_interval(secs => p_stale_seconds);
  v_n    integer := 0;
  rec    record;
  c      integer;
begin
  -- a stale unresolved attempt is abandoned; for mcdo its row becomes uncertain (never auto-resent), or sent when a response id was stashed
  for rec in
    select a.id, a.uir_id, a.target, a.response_id, a.http_status from public.uir_mcdo_attempts a
     where a.phase = 'dispatching' and a.started_at < v_cut order by a.started_at, a.id
  loop
    if rec.target = 'mcdo' then
      perform 1 from public.uir_mcdo_sends s where s.uir_id = rec.uir_id for update skip locked;
      if not found then continue; end if;
      if coalesce(rec.response_id, '') <> '' then
        -- One row per sub-transaction: a response id that is already another UIR's (a mistyped manual id, say) must park THIS row,
        -- not roll back the whole sweep (the sender calls this first in every run).
        begin
          update public.uir_mcdo_attempts
             set phase = 'replied', outcome = 'sent', finished_at = now()
           where id = rec.id and phase = 'dispatching';
          get diagnostics c = row_count;
          if c > 0 then
            insert into public.mcdo_receipts (response_id, uir_id, source) values (rec.response_id, rec.uir_id, 'sent') on conflict do nothing;
            if not exists (select 1 from public.mcdo_receipts m where m.response_id = rec.response_id and m.uir_id = rec.uir_id) then
              raise exception 'response id belongs to another receipt' using errcode = 'unique_violation';
            end if;
            update public.mcdo_form_settings set consecutive_failures = 0, consecutive_uncertain = 0, consecutive_presend = 0 where id;
            update public.uir_mcdo_sends
               set state = 'sent', response_id = rec.response_id, sent_attempt_id = rec.id, sent_at = now(), claim_id = null,
                   claimed_at = null, last_error_code = null, next_attempt_at = null, updated_at = now()
             where uir_id = rec.uir_id and state in ('sending', 'uncertain');
            insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
            values (rec.uir_id, 'sending', 'sent', 'sweep', jsonb_build_object('attempt', rec.id, 'stashed_response', true));
            v_n := v_n + 1;
          end if;
        exception when unique_violation then
          update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id = rec.id and phase = 'dispatching';
          update public.uir_mcdo_sends set state = 'uncertain', claim_id = null, claimed_at = null, last_error_code = 'response_id_conflict', updated_at = now()
           where uir_id = rec.uir_id and state = 'sending';
          insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
          values (rec.uir_id, 'sending', 'uncertain', 'sweep', jsonb_build_object('attempt', rec.id, 'response_id_conflict', true));
          raise notice 'mcdo_send_recover: response id % of UIR % is already in use, parked as uncertain', rec.response_id, rec.uir_id;
          v_n := v_n + 1;
        end;
        continue;
      end if;
      update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id = rec.id and phase = 'dispatching';
      get diagnostics c = row_count;
      if c > 0 then
        update public.uir_mcdo_sends set state = 'uncertain', claim_id = null, claimed_at = null, last_error_code = 'abandoned', updated_at = now()
         where uir_id = rec.uir_id and state = 'sending';
        insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
        values (rec.uir_id, 'sending', 'uncertain', 'sweep', jsonb_build_object('attempt', rec.id));
        v_n := v_n + 1;
      end if;
    else
      update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id = rec.id and phase = 'dispatching';
      get diagnostics c = row_count;
      v_n := v_n + c;
    end if;
  end loop;

  -- a stale claim with no unresolved attempt goes back to the queue
  for rec in
    select s.uir_id from public.uir_mcdo_sends s
     where s.state = 'sending' and s.claimed_at < v_cut
       and not exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = s.uir_id and a.target = 'mcdo' and a.phase = 'dispatching')
     order by s.uir_id
  loop
    perform 1 from public.uir_mcdo_sends s where s.uir_id = rec.uir_id and s.state = 'sending' and s.claimed_at < v_cut for update skip locked;
    if not found then continue; end if;
    update public.uir_mcdo_sends set state = 'queued', claim_id = null, claimed_at = null, updated_at = now() where uir_id = rec.uir_id;
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source) values (rec.uir_id, 'sending', 'queued', 'sweep');
    v_n := v_n + 1;
  end loop;
  return v_n;
end
$fn$;

-- =====================================================================================================================
-- 7. Classifier / admin RPCs (service_role only)
-- =====================================================================================================================

-- p_decisions: [{uir_id, expected_state, expected_input_rev, to_state?, patch?}]. Unlocked rows at the expected (state, input_rev)
-- only. The marker is deleted only if it is still at p_generation; a newer generation stays for the next classification.
create function public.mcdo_apply_chain_decisions(p_group text, p_generation bigint, p_decisions jsonb) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  d     jsonb;
  r     public.uir_mcdo_sends%rowtype;
  v_to  text;
  v_n   integer := 0;
begin
  for d in select e from jsonb_array_elements(coalesce(p_decisions, '[]'::jsonb)) e order by e ->> 'uir_id' loop
    select * into r from public.uir_mcdo_sends where uir_id = (d ->> 'uir_id')::uuid for update;
    if not found then continue; end if;
    if r.state is distinct from (d ->> 'expected_state') or r.input_rev is distinct from (d ->> 'expected_input_rev')::integer then continue; end if;
    if public.mcdo_row_locked(r.uir_id, r.state) then continue; end if;
    v_to := coalesce(d ->> 'to_state', r.state);
    if v_to in ('sending', 'sent', 'uncertain', 'skipped_duplicate', 'not_eligible') then
      raise exception 'a chain decision cannot move a row to %', v_to;
    end if;
    perform public.mcdo_patch_send(r.uir_id, v_to, coalesce(d -> 'patch', '{}'::jsonb) || jsonb_build_object('chain_generation', p_generation));
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
    values (r.uir_id, r.state, v_to, 'classifier', jsonb_build_object('chain_group', p_group, 'generation', p_generation));
    v_n := v_n + 1;
  end loop;
  delete from public.mcdo_chain_dirty where chain_group = p_group and generation = p_generation;
  return v_n;
end
$fn$;

-- The one generic, locked, audited transition. A locked row moves only when p_expected_state names its state; a row with an
-- unresolved attempt never moves here (finish / recover own those).
-- An override_mcdo_type in the patch beats the admin's mapping, so it is stored only while the UIR's (trimmed) type has no ACTIVE
-- mapping; otherwise the override (and override_by) is dropped and the rest of the patch (the SA's status) still lands. The check
-- runs after a shared hold on the mapping-save advisory lock (taken BEFORE the row lock, the saver's order), so a save in flight
-- commits first and this reads its result.
create function public.mcdo_transition(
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

-- Admin actions on locked rows (the app's clearDuplicate / resolveUncertain). Each runs in one transaction: guard_uirs key-share,
-- then the send row FOR UPDATE; the state, the receipt and the event land together or not at all. Returns a result code:
-- 'ok', 'stale' (no row / wrong state / wrong input_rev / a mcdo attempt is dispatching), or a refusal named below.

-- skipped_duplicate -> received. The receipt that recorded the duplicate goes; a receipt of any other source refuses the call.
create function public.mcdo_clear_duplicate(p_uir uuid, p_expected_input_rev integer, p_actor uuid, p_reason text, p_source text) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r         public.uir_mcdo_sends%rowtype;
  v_source  text;
  v_removed boolean := false;
begin
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> 'skipped_duplicate' then return 'stale'; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return 'stale'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'stale'; end if;

  select source into v_source from public.mcdo_receipts where uir_id = p_uir;
  if found then
    if v_source <> 'duplicate' then return 'receipt_not_duplicate'; end if;
    perform set_config('mcdo.clearing_duplicate', p_uir::text, true);
    delete from public.mcdo_receipts where uir_id = p_uir and source = 'duplicate';
    perform set_config('mcdo.clearing_duplicate', '', true);
    v_removed := true;
  end if;

  perform public.mcdo_patch_send(p_uir, 'received', jsonb_build_object('duplicate_cleared_by', p_actor, 'duplicate_response_id', null));
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, 'skipped_duplicate', 'received', p_actor, p_source,
          jsonb_build_object('reason', 'clear_duplicate: ' || coalesce(p_reason, ''), 'receipt_removed', v_removed,
                             'keys', jsonb_build_array('duplicate_cleared_by', 'duplicate_response_id')));
  return 'ok';
end
$fn$;

-- uncertain -> sent with a manual receipt. Refuses ('response_in_use') a response id already held by another UIR or when this
-- UIR already has a receipt ('receipt_exists'), and a malformed id ('invalid_response_id'); nothing changes in any refusal.
create function public.mcdo_resolve_uncertain_sent(p_uir uuid, p_expected_input_rev integer, p_response_id text, p_actor uuid, p_source text) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare r public.uir_mcdo_sends%rowtype;
begin
  if p_response_id is null or p_response_id !~ '^[0-9]{1,12}$' then return 'invalid_response_id'; end if;
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> 'uncertain' then return 'stale'; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return 'stale'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'stale'; end if;

  if exists (select 1 from public.mcdo_receipts where uir_id = p_uir) then return 'receipt_exists'; end if;
  if exists (select 1 from public.mcdo_receipts where response_id = p_response_id)
     or exists (select 1 from public.uir_mcdo_sends where response_id = p_response_id and uir_id <> p_uir) then
    return 'response_in_use';
  end if;

  perform public.mcdo_patch_send(p_uir, 'sent', jsonb_build_object('response_id', p_response_id, 'sent_at', now()));
  insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, p_uir, 'manual');
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, 'uncertain', 'sent', p_actor, p_source,
          jsonb_build_object('reason', 'uncertain_resolved_sent', 'keys', jsonb_build_array('response_id', 'sent_at')));
  return 'ok';
end
$fn$;

-- Workbook import (the app's applyImport), one matched UIR per call. Everything the match changes lands in ONE transaction: the
-- state, the receipt, the import-row link, the chain-dirty mark and the event; a crash can no longer leave a skipped_duplicate /
-- sent row without its receipt. Lock order: guard_uirs key-share, the send row FOR UPDATE, the import row.
--   an unlocked row (received / held / skipped_repeat / awaiting_ai / queued / failed) -> skipped_duplicate + duplicate_response_id
--     + receipt 'duplicate'; an uncertain row -> sent + response_id + sent_at + receipt 'import_resolved'.
-- Returns 'ok', 'stale' (no row / not in p_expected_state / wrong input_rev / a mcdo attempt is dispatching; a locked sent,
-- skipped_duplicate or sending row is therefore never touched), or a refusal: 'receipt_exists' (this UIR already has a receipt),
-- 'response_in_use' (the response id is in another receipt, on another send row or linked by an import row), 'unknown_import_row'
-- (no row for p_import_id + p_response_id). Nothing changes in any refusal or stale call.
create function public.mcdo_import_apply_match(
  p_uir uuid, p_expected_state text, p_expected_input_rev integer, p_response_id text, p_import_id uuid, p_actor uuid, p_source text
) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r         public.uir_mcdo_sends%rowtype;
  v_resolve boolean;
  v_kind    text;
begin
  if p_response_id is null or p_response_id = '' then return 'unknown_import_row'; end if;
  if p_expected_state is null or p_expected_state not in ('received', 'held', 'skipped_repeat', 'awaiting_ai', 'queued', 'failed', 'uncertain') then
    return 'stale';
  end if;
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> p_expected_state then return 'stale'; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return 'stale'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'stale'; end if;

  if exists (select 1 from public.mcdo_receipts where uir_id = p_uir) then return 'receipt_exists'; end if;
  if exists (select 1 from public.mcdo_receipts where response_id = p_response_id)
     or exists (select 1 from public.uir_mcdo_sends where uir_id <> p_uir and (response_id = p_response_id or duplicate_response_id = p_response_id))
     or exists (select 1 from public.mcdo_form_import_rows where response_id = p_response_id and linked_uir_id is not null) then
    return 'response_in_use';
  end if;
  perform 1 from public.mcdo_form_import_rows where import_id = p_import_id and response_id = p_response_id for update;
  if not found then return 'unknown_import_row'; end if;

  v_resolve := (r.state = 'uncertain');
  v_kind := case when v_resolve then 'import_resolved' else 'duplicate' end;
  if v_resolve then
    perform public.mcdo_patch_send(p_uir, 'sent', jsonb_build_object('response_id', p_response_id, 'sent_at', now()));
  else
    perform public.mcdo_patch_send(p_uir, 'skipped_duplicate', jsonb_build_object('duplicate_response_id', p_response_id));
  end if;
  insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, p_uir, v_kind);
  update public.mcdo_form_import_rows set linked_uir_id = p_uir, link_kind = v_kind where import_id = p_import_id and response_id = p_response_id;
  if r.chain_group is not null then perform public.mcdo_bump_chain_dirty(r.chain_group); end if;
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, r.state, case when v_resolve then 'sent' else 'skipped_duplicate' end, p_actor, p_source,
          jsonb_build_object('reason', v_kind, 'keys', case when v_resolve then jsonb_build_array('response_id', 'sent_at')
                                                            else jsonb_build_array('duplicate_response_id') end));
  return 'ok';
end
$fn$;

-- Store / mapping / definition / approval-choice changes: unlocked rows go back to `received` with input_rev + 1, chain groups
-- recomputed and both old and new groups dirtied. All-null arguments = every unlocked row (the mapping seed uses this).
create function public.invalidate_mcdo_sends(
  p_uir_ids uuid[] default null, p_detachment_id uuid default null, p_our_type text default null, p_reason text default null
) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  rec  record;
  v_n  integer := 0;
begin
  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
     where s.state <> 'not_eligible'
       and (p_uir_ids is null or s.uir_id = any (p_uir_ids))
       and (p_detachment_id is null or g.detachment_id = p_detachment_id)
       and (p_our_type is null or public.mcdo_js_trim(g.incident_type) = public.mcdo_js_trim(p_our_type))
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for share;
    if public.mcdo_apply_state_rules(rec.uir_id, 'sweep', false, false, true) is not null then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end
$fn$;

-- The admin mapping save as ONE transaction: the mapping row, the unlocked reports of that type sent back through the classifier, and
-- the mapping_version bump all commit together, so a sender can never pass mcdo_send_begin_attempt on the old version once the mapping
-- is changed (and never sees a new mapping with an old version). Lock order matches the sender's (send rows first, settings last,
-- exclusively): a begin that already holds its send row finishes first (the row then counts as dispatching and is left alone, like
-- any POST already begun); a begin that arrives later waits for this commit and re-reads the new state. Concurrent saves are
-- serialised by an advisory lock so two savers never upgrade the settings lock against each other. p_id null inserts (a duplicate
-- raises 23505); a given p_id updates that row only (no such row raises P0002). Returns the new mapping_version. Any failure raises,
-- and the whole save rolls back. service_role only (the admin action has already checked the caller).
-- The bump is global, so it would make EVERY queued row fail the version check in begin_attempt (each dropped back to received, five
-- per run, halving throughput for the whole queue). Rows of OTHER types are unaffected by this mapping, so they are re-stamped to the
-- new version in the same transaction. The settings row is already share-locked by then (invalidate's state rules take it), so this
-- is not ahead of the settings lock; lock order tracked in #2007 / #2016. Types are compared trimmed, as the app resolves them. Only
-- awaiting_ai / queued / sending rows move; the changed type is never re-stamped (its rows went back through the classifier above, and a
-- claimed one must still fail its begin).
create function public.mcdo_save_type_mapping(
  p_id bigint, p_colour text, p_type text, p_mcdo_type text, p_ongoing boolean, p_active boolean, p_actor uuid
) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_colour  text := p_colour;
  v_type    text := p_type;
  v_version integer;
  v_cur     integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('mcdo_save_type_mapping', 0));
  if p_id is null then
    insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active, updated_by, updated_at)
    values (p_colour, p_type, p_mcdo_type, p_ongoing, p_active, p_actor, now());
  else
    update public.mcdo_type_mappings
       set mcdo_type = p_mcdo_type, ongoing = p_ongoing, active = p_active, updated_by = p_actor, updated_at = now()
     where id = p_id
    returning our_colour, our_type into v_colour, v_type;
    if not found then
      raise exception 'mcdo mapping % not found', p_id using errcode = 'P0002';
    end if;
  end if;
  perform public.invalidate_mcdo_sends(null, null, v_type, 'mapping_changed');
  -- a plain read: only this function (serialised by the advisory lock above) moves the version
  select mapping_version into v_cur from public.mcdo_form_settings where id;
  if v_cur is null then
    raise exception 'mcdo settings row missing' using errcode = 'P0002';
  end if;
  -- updated_at is left alone: it is the watchdogs' progress clock, and a version stamp is no progress
  update public.uir_mcdo_sends s set mapping_version = v_cur + 1
    from public.guard_uirs g
   where g.id = s.uir_id and s.mapping_version = v_cur and s.state in ('awaiting_ai', 'queued', 'sending')
     and public.mcdo_js_trim(g.incident_type) is distinct from public.mcdo_js_trim(v_type);
  update public.mcdo_form_settings set mapping_version = mapping_version + 1, updated_by = p_actor, updated_at = now()
   where id returning mapping_version into v_version;
  if v_version is null then
    raise exception 'mcdo settings row missing' using errcode = 'P0002';
  end if;
  return v_version;
end
$fn$;

-- Daily repair: missing rows, rows whose eligibility disagrees with their UIR, and the McDo client id (re-resolved by name).
-- The client update comes LAST so this function never holds the settings row exclusively while it waits for send rows.
create function public.mcdo_reconcile() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_count    integer;
  v_found    uuid;
  v_current  uuid;
  v_client   uuid;
  v_changed  boolean := false;
  v_ins      integer := 0;
  v_ne       integer := 0;
  v_rec      integer := 0;
  v_flag     integer := 0;
  rec        record;
begin
  select count(*), (array_agg(c.id))[1] into v_count, v_found from public.clients c where c.name = 'McDonalds';
  select s.mcdo_client_id into v_current from public.mcdo_form_settings s;
  v_client := case when v_count = 1 then v_found else v_current end;
  if v_client is null then
    return jsonb_build_object('inserted', 0, 'to_not_eligible', 0, 'to_received', 0, 'flagged_locked', 0, 'client_changed', false, 'client_unresolved', true);
  end if;

  for rec in
    select g.id from public.guard_uirs g
     where g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null
       and not exists (select 1 from public.uir_mcdo_sends s where s.uir_id = g.id)
     order by g.id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.id for update skip locked;
    if not found then continue; end if;
    if public.mcdo_apply_state_rules(rec.id, 'reconcile', false, false, false, v_client) is not null then v_ins := v_ins + 1; end if;
  end loop;

  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
     where s.state not in ('not_eligible', 'sent', 'skipped_duplicate', 'uncertain')
       and (g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null) is not true
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for update skip locked;
    if not found then continue; end if;
    if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_ne := v_ne + 1; end if;
  end loop;

  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
     where s.state = 'not_eligible' and g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for update skip locked;
    if not found then continue; end if;
    if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_rec := v_rec + 1; end if;
  end loop;

  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
     where s.state in ('sent', 'skipped_duplicate', 'uncertain', 'sending')
       and s.ineligible_after_send is distinct from ((g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null) is not true)
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for update skip locked;
    if not found then continue; end if;
    perform public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client);
    v_flag := v_flag + 1;
  end loop;

  if v_count = 1 and v_found is distinct from v_current then
    update public.mcdo_form_settings set mcdo_client_id = v_found, updated_at = now() where id;
    v_changed := true;
  end if;
  return jsonb_build_object('inserted', v_ins, 'to_not_eligible', v_ne, 'to_received', v_rec, 'flagged_locked', v_flag,
                            'client_changed', v_changed, 'client_unresolved', v_count <> 1);
end
$fn$;

-- =====================================================================================================================
-- 8. Function grants: nothing for PUBLIC, anon or authenticated; the sender and admin actions use the service role.
-- =====================================================================================================================

revoke all on function public.mcdo_attempts_guard() from public, anon, authenticated;
revoke all on function public.mcdo_forbid_change() from public, anon, authenticated;
revoke all on function public.mcdo_receipts_guard() from public, anon, authenticated;
revoke all on function public.mcdo_js_trim(text) from public, anon, authenticated;
revoke all on function public.mcdo_chain_group(uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_row_locked(uuid, text) from public, anon, authenticated;
revoke all on function public.mcdo_bump_chain_dirty(text) from public, anon, authenticated;
revoke all on function public.mcdo_patch_send(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_send_sync() from public, anon, authenticated;
revoke all on function public.mcdo_send_lease_acquire(uuid, integer) from public, anon, authenticated;
revoke all on function public.mcdo_send_lease_renew(uuid, integer) from public, anon, authenticated;
revoke all on function public.mcdo_send_lease_release(uuid) from public, anon, authenticated;
revoke all on function public.mcdo_send_claim(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_send_begin_attempt(uuid, uuid, uuid, integer, jsonb, text, text, integer, text) from public, anon, authenticated;
revoke all on function public.mcdo_send_finish_attempt(uuid, text, integer, text, timestamptz) from public, anon, authenticated;
revoke all on function public.mcdo_send_stash_response(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.mcdo_test_begin_attempt(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_test_finish_attempt(uuid, text, integer, text) from public, anon, authenticated;
revoke all on function public.mcdo_send_recover(integer) from public, anon, authenticated;
revoke all on function public.mcdo_apply_chain_decisions(text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.mcdo_transition(uuid, text[], integer, text, jsonb, uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_clear_duplicate(uuid, integer, uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_resolve_uncertain_sent(uuid, integer, text, uuid, text) from public, anon, authenticated;
revoke all on function public.mcdo_import_apply_match(uuid, text, integer, text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.invalidate_mcdo_sends(uuid[], uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_reconcile() from public, anon, authenticated;

grant execute on function public.mcdo_attempts_guard() to service_role;
grant execute on function public.mcdo_forbid_change() to service_role;
grant execute on function public.mcdo_receipts_guard() to service_role;
grant execute on function public.mcdo_js_trim(text) to service_role;
grant execute on function public.mcdo_chain_group(uuid, text, text) to service_role;
grant execute on function public.mcdo_row_locked(uuid, text) to service_role;
grant execute on function public.mcdo_bump_chain_dirty(text) to service_role;
grant execute on function public.mcdo_patch_send(uuid, text, jsonb) to service_role;
grant execute on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) to service_role;
grant execute on function public.guard_uirs_mcdo_send_sync() to service_role;
grant execute on function public.mcdo_send_lease_acquire(uuid, integer) to service_role;
grant execute on function public.mcdo_send_lease_renew(uuid, integer) to service_role;
grant execute on function public.mcdo_send_lease_release(uuid) to service_role;
grant execute on function public.mcdo_send_claim(text, uuid, uuid) to service_role;
grant execute on function public.mcdo_send_begin_attempt(uuid, uuid, uuid, integer, jsonb, text, text, integer, text) to service_role;
grant execute on function public.mcdo_send_finish_attempt(uuid, text, integer, text, timestamptz) to service_role;
grant execute on function public.mcdo_send_stash_response(uuid, text, integer) to service_role;
grant execute on function public.mcdo_test_begin_attempt(uuid, uuid, jsonb, text, text, text) to service_role;
grant execute on function public.mcdo_test_finish_attempt(uuid, text, integer, text) to service_role;
grant execute on function public.mcdo_send_recover(integer) to service_role;
grant execute on function public.mcdo_apply_chain_decisions(text, bigint, jsonb) to service_role;
grant execute on function public.mcdo_transition(uuid, text[], integer, text, jsonb, uuid, text, text) to service_role;
grant execute on function public.mcdo_clear_duplicate(uuid, integer, uuid, text, text) to service_role;
grant execute on function public.mcdo_resolve_uncertain_sent(uuid, integer, text, uuid, text) to service_role;
grant execute on function public.mcdo_import_apply_match(uuid, text, integer, text, uuid, uuid, text) to service_role;
grant execute on function public.invalidate_mcdo_sends(uuid[], uuid, text, text) to service_role;
grant execute on function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid) to service_role;
grant execute on function public.mcdo_reconcile() to service_role;

-- =====================================================================================================================
-- 9. Table grants and RLS
-- =====================================================================================================================

-- The chain sequence is used only by SECURITY DEFINER functions and the column default under service_role / the owner.
revoke all on sequence public.mcdo_chain_generation_seq from public, anon, authenticated;
grant usage, select on sequence public.mcdo_chain_generation_seq to service_role;

alter table public.mcdo_form_settings     enable row level security;
alter table public.mcdo_form_targets      enable row level security;
alter table public.mcdo_type_mappings     enable row level security;
alter table public.uir_mcdo_sends         enable row level security;
alter table public.uir_mcdo_attempts      enable row level security;
alter table public.uir_mcdo_send_events   enable row level security;
alter table public.mcdo_receipts          enable row level security;
alter table public.mcdo_chain_dirty       enable row level security;
alter table public.mcdo_trigger_errors    enable row level security;
alter table public.mcdo_form_imports      enable row level security;
alter table public.mcdo_form_import_rows  enable row level security;

-- Session roles: SELECT only (behind the policies below). service_role: only what the app writes directly; every send-row,
-- attempt and chain write goes through the RPCs above.
revoke all on public.mcdo_form_settings, public.mcdo_form_targets, public.mcdo_type_mappings, public.uir_mcdo_sends,
  public.uir_mcdo_attempts, public.uir_mcdo_send_events, public.mcdo_receipts, public.mcdo_chain_dirty, public.mcdo_trigger_errors,
  public.mcdo_form_imports, public.mcdo_form_import_rows from public, anon, authenticated, service_role;
grant select on public.mcdo_form_settings, public.mcdo_form_targets, public.mcdo_type_mappings, public.uir_mcdo_sends,
  public.uir_mcdo_attempts, public.uir_mcdo_send_events, public.mcdo_receipts, public.mcdo_chain_dirty, public.mcdo_trigger_errors,
  public.mcdo_form_imports, public.mcdo_form_import_rows to authenticated;

grant select, update on public.mcdo_form_settings to service_role;
grant select, insert, update on public.mcdo_form_targets to service_role;
grant select, insert, update on public.mcdo_type_mappings to service_role;
grant select on public.uir_mcdo_sends to service_role;
grant select on public.uir_mcdo_attempts to service_role;
grant select, insert on public.uir_mcdo_send_events to service_role;
grant select, insert on public.mcdo_receipts to service_role;
grant select on public.mcdo_chain_dirty to service_role;
grant select on public.mcdo_trigger_errors to service_role;
grant select, insert, update on public.mcdo_form_imports to service_role;
grant select, insert, update, delete on public.mcdo_form_import_rows to service_role;
-- identity columns need no sequence grants (Postgres does not check the sequence behind GENERATED ... AS IDENTITY).

-- Admin-tier SELECT on the seven admin-only tables.
create policy "mcdo_form_settings: admin read" on public.mcdo_form_settings as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
create policy "mcdo_form_targets: admin read" on public.mcdo_form_targets as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
create policy "mcdo_type_mappings: admin read" on public.mcdo_type_mappings as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
create policy "mcdo_chain_dirty: admin read" on public.mcdo_chain_dirty as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
create policy "mcdo_trigger_errors: admin read" on public.mcdo_trigger_errors as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
create policy "mcdo_form_imports: admin read" on public.mcdo_form_imports as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
create policy "mcdo_form_import_rows: admin read" on public.mcdo_form_import_rows as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));

-- The four UIR-scoped tables: admin tier, or a supervisor / SA whose scope covers the UIR. The staff arms are the supervisor and
-- SA arms of "guard_uirs: read scoped" (20261008150100_sa_uir_alias_repair.sql), never submitted_by, and the UIR must also be
-- visible to the caller through guard_uirs' own RLS.
create policy "uir_mcdo_sends: scoped read" on public.uir_mcdo_sends as permissive for select to authenticated
  using ((select public.is_active_user()) and (
    (select public.is_admin_tier())
    or exists (
      select 1 from public.guard_uirs g
       where g.id = uir_mcdo_sends.uir_id and (
         (select roles from public.profiles where id = (select auth.uid())) && array['supervisor']::text[]
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.store_id is not null
             and g.store_id in (select sa.store_id from public.sa_store_assignments sa join public.employees e on e.id = sa.sa_id
                                 where e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids)))
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.detachment_id is not null
             and g.detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[]))))));

create policy "uir_mcdo_attempts: scoped read" on public.uir_mcdo_attempts as permissive for select to authenticated
  using ((select public.is_active_user()) and (
    (select public.is_admin_tier())
    or exists (
      select 1 from public.guard_uirs g
       where g.id = uir_mcdo_attempts.uir_id and (
         (select roles from public.profiles where id = (select auth.uid())) && array['supervisor']::text[]
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.store_id is not null
             and g.store_id in (select sa.store_id from public.sa_store_assignments sa join public.employees e on e.id = sa.sa_id
                                 where e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids)))
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.detachment_id is not null
             and g.detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[]))))));

create policy "uir_mcdo_send_events: scoped read" on public.uir_mcdo_send_events as permissive for select to authenticated
  using ((select public.is_active_user()) and (
    (select public.is_admin_tier())
    or exists (
      select 1 from public.guard_uirs g
       where g.id = uir_mcdo_send_events.uir_id and (
         (select roles from public.profiles where id = (select auth.uid())) && array['supervisor']::text[]
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.store_id is not null
             and g.store_id in (select sa.store_id from public.sa_store_assignments sa join public.employees e on e.id = sa.sa_id
                                 where e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids)))
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.detachment_id is not null
             and g.detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[]))))));

create policy "mcdo_receipts: scoped read" on public.mcdo_receipts as permissive for select to authenticated
  using ((select public.is_active_user()) and (
    (select public.is_admin_tier())
    or exists (
      select 1 from public.guard_uirs g
       where g.id = mcdo_receipts.uir_id and (
         (select roles from public.profiles where id = (select auth.uid())) && array['supervisor']::text[]
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.store_id is not null
             and g.store_id in (select sa.store_id from public.sa_store_assignments sa join public.employees e on e.id = sa.sa_id
                                 where e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids)))
         or ((select roles from public.profiles where id = (select auth.uid())) @> array['sa']::text[] and g.detachment_id is not null
             and g.detachment_id = any ((select public.sa_uir_detachment_ids())::uuid[]))))));

-- =====================================================================================================================
-- 10. Admin notices (registry source is 'admin'; the kinds are namespaced 'mcdo_form.*'). DATA ONLY; the audience mirror is
--     lib/notifications/__fixtures__/registry-audience.json and the hrefs are in lib/notifications/admin-notification-href.ts.
-- =====================================================================================================================

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'mcdo_form.form_changed', 'McDo form changed',
   'McDo''s form no longer matches what EagleWatch sends (a question or choice changed, or the form stopped accepting responses). Sending is stopped until an admin reviews it.',
   'McDo form sending', 'critical', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.send_failing', 'McDo sending is failing',
   'McDo''s form keeps refusing or failing our sends. Sending is paused or backing off; check the McDo sending page.',
   'McDo form sending', 'high', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.ai_unavailable', 'McDo sending paused: AI tidy-up unavailable',
   'The AI tidy-up before sending is down, failing or over its monthly cap, so all McDo sending is paused. An admin resumes it by hand.',
   'McDo form sending', 'high', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.uncertain', 'A UIR may or may not have reached McDo',
   'A send timed out or got an unusable reply, so it was not repeated. Check it against the next McDo workbook import or confirm it by hand.',
   'McDo form sending', 'medium', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.canary_ready', 'McDo backlog day 1 is done',
   'The first backlog day has been sent. Check McDo''s form and press continue on the McDo sending page.',
   'McDo form sending', 'medium', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.stalled', 'McDo sending has stalled',
   'Queued UIRs are waiting and nothing has been sent for a while although sending is switched on.',
   'McDo form sending', 'high', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.new_cap_reached', 'New-UIR sending cap reached',
   'More new UIRs than the safety cap allows were approved in a short time, so sending is paused. Check for a runaway before resuming.',
   'McDo form sending', 'high', true, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'mcdo_form.reconcile_repaired', 'McDo sending data repaired',
   'The daily check found UIRs whose sending record was missing or out of step and repaired them.',
   'McDo form sending', 'medium', false, true, array['in_app','email'], true, '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12')
on conflict (source, key) do nothing;
