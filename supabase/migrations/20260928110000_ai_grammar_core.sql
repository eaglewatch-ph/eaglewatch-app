-- supabase/migrations/20260928110000_ai_grammar_core.sql
--
-- AI grammar review, PR 2b core (spec §7, §17.4.5): service-role-only runs /
-- checks / rejections / apply-ops tables in their FINAL shape (2c only widens
-- a CHECK or replaces a function — never ALTERs a column here), commit-time
-- authority mirroring 2a's fixed guard_uirs policy, the one-transaction apply
-- RPC, bounded reads, the monthly usage aggregate, and AI provenance
-- (including ai_stage) in the history trigger. Nothing here is reachable by
-- anon/authenticated.

-- 1. Cost + ops ledger: one row per Claude call (review OR filing stage;
--    filing is 2c's job but the columns exist from day one).
create table if not exists public.ai_grammar_runs (
  id                  uuid primary key default gen_random_uuid(),
  kind                text not null check (kind in ('ci', 'uir')),
  report_id           uuid,
  model               text not null,
  field_count         int  not null default 0,
  input_tokens        int,
  output_tokens       int,
  cache_write_tokens  int,
  cache_read_tokens   int,
  cost_usd            numeric(10, 5),
  cost_uncertain      boolean not null default false,
  latency_ms          int,
  outcome             text not null check (outcome in ('pending', 'ok', 'error', 'refused', 'truncated')),
  error_code          text,
  requested_by        uuid,
  stage               text not null default 'review' check (stage in ('review', 'filing')),
  batch_id            uuid,
  sent_texts          jsonb,
  filing_token        uuid,
  created_at          timestamptz not null default now()
);
create index if not exists ai_grammar_runs_kind_created_idx on public.ai_grammar_runs (kind, created_at);
alter table public.ai_grammar_runs enable row level security;
-- table-grant-ok: ai_grammar_runs — cost/ops ledger written and read only by gated server actions via service_role.
revoke all on public.ai_grammar_runs from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_runs to service_role;

-- 2. Immutable model output = the cache. report_id/filing_token both nullable
--    (a filing check for a not-yet-saved report has no report_id — 2c),
--    kind CHECK stays ci/uir-only until 2c widens it.
create table if not exists public.ai_grammar_checks (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('ci', 'uir')),
  report_id       uuid,
  report_ref      text,
  filing_token    uuid,
  row_key         text,
  field           text not null,
  source_hash     text not null,
  original_text   text not null,
  suggested_text  text not null,
  drift_flags     text[] not null default '{}',
  categories      text[] not null default '{}',
  run_id          uuid not null references public.ai_grammar_runs (id),
  created_at      timestamptz not null default now(),
  constraint ai_grammar_checks_target_ck check (report_id is not null or filing_token is not null),
  constraint ai_grammar_checks_categories_ck check (
    categories <@ array['spelling','grammar','punctuation_capitalisation','taglish_translation','word_choice','clarity']::text[]),
  constraint ai_grammar_checks_field_ck check (
    (kind = 'ci'  and field in ('who_text','what_text','when_text','where_text','why_text','how_text',
                                'investigation_result','actions_taken','recommendation'))
    or
    (kind = 'uir' and field in ('who_text','what_text','where_text','why_text','how_text','actions_taken'))
  )
);
-- Review checks (filing_token is null): unique per (kind, report_id, field, source_hash).
create unique index if not exists ai_grammar_checks_review_key
  on public.ai_grammar_checks (kind, report_id, field, source_hash) where filing_token is null;
-- Filing checks (2c populates them): unique per (kind, filing_token, field, row_key, source_hash).
create unique index if not exists ai_grammar_checks_filing_key
  on public.ai_grammar_checks (kind, filing_token, field, coalesce(row_key, ''), source_hash) where filing_token is not null;
-- Lookup regardless of stage: ai_grammar_field_state and ai_grammar_batch_candidates
-- match a check by (kind, report_id, field, source_hash) with NO filing_token
-- predicate (a filing check matching the current text is reused at review), so
-- neither partial index above can serve them.
create index if not exists ai_grammar_checks_lookup
  on public.ai_grammar_checks (kind, report_id, field, source_hash);
alter table public.ai_grammar_checks enable row level security;
-- table-grant-ok: ai_grammar_checks — model output read and written only by gated server actions via service_role, and read by ai_grammar_apply / record_narrative_history.
revoke all on public.ai_grammar_checks from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_checks to service_role;

alter table public.report_text_history
  drop constraint if exists report_text_history_check_fk;
alter table public.report_text_history
  add constraint report_text_history_check_fk foreign key (check_id) references public.ai_grammar_checks (id);

-- 2b. Filing provenance on report_text_history (2c's recorder writes
--     'filing'; the v2 trigger below writes 'review' for marker-driven rows;
--     a manual save leaves it null).
alter table public.report_text_history
  add column if not exists ai_stage text check (ai_stage in ('review', 'filing'));

-- 3. Rejections (the only decision that does not change the report). Kept
--    keyed by check_id (one row per rejected check) — "per text, not per
--    check" (spec §17.4.5) is a READ-time property, computed by
--    ai_grammar_field_state below over every check sharing the same
--    (kind, report_id, field, source_hash), not a stored column.
create table if not exists public.ai_grammar_rejections (
  check_id    uuid primary key references public.ai_grammar_checks (id),
  decided_by  uuid not null,
  decided_at  timestamptz not null default now()
);
alter table public.ai_grammar_rejections enable row level security;
-- table-grant-ok: ai_grammar_rejections — written and read only by gated server actions via service_role.
revoke all on public.ai_grammar_rejections from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_rejections to service_role;

-- 4. Operation receipts (idempotent retry identity).
create table if not exists public.ai_grammar_apply_ops (
  op_id         uuid primary key,
  kind          text not null check (kind in ('ci', 'uir')),
  report_id     uuid not null,
  actor         uuid not null,
  expected_rev  bigint not null,
  fingerprint   text not null,
  new_rev       bigint not null,
  created_at    timestamptz not null default now()
);
alter table public.ai_grammar_apply_ops enable row level security;
-- table-grant-ok: ai_grammar_apply_ops — written by ai_grammar_apply and read by gated server actions via service_role.
revoke all on public.ai_grammar_apply_ops from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_apply_ops to service_role;

-- 5. Insert checks through one function (service role) — PostgREST's
--    `onConflict` cannot target a PARTIAL index's predicate, so the two
--    partial unique indexes above are only usable through explicit SQL.
create or replace function public.ai_grammar_insert_checks(p_rows jsonb)
returns setof uuid
language plpgsql
set search_path = public
as $fn$
declare
  v_row jsonb;
  v_id  uuid;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'ai_grammar_insert_checks: rows must be an array' using errcode = '22023';
  end if;
  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_id := null;
    if (v_row ->> 'filing_token') is null then
      insert into public.ai_grammar_checks
        (kind, report_id, report_ref, field, row_key, source_hash, original_text, suggested_text, drift_flags, categories, run_id)
      values
        (v_row ->> 'kind', nullif(v_row ->> 'report_id', '')::uuid, v_row ->> 'report_ref', v_row ->> 'field',
         v_row ->> 'row_key', v_row ->> 'source_hash', v_row ->> 'original_text', v_row ->> 'suggested_text',
         coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(v_row -> 'drift_flags', '[]'::jsonb)) x), '{}'),
         coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(v_row -> 'categories', '[]'::jsonb)) x), '{}'),
         (v_row ->> 'run_id')::uuid)
      on conflict (kind, report_id, field, source_hash) where filing_token is null do nothing
      returning id into v_id;
    else
      insert into public.ai_grammar_checks
        (kind, report_id, report_ref, filing_token, field, row_key, source_hash, original_text, suggested_text, drift_flags, categories, run_id)
      values
        (v_row ->> 'kind', nullif(v_row ->> 'report_id', '')::uuid, v_row ->> 'report_ref', (v_row ->> 'filing_token')::uuid,
         v_row ->> 'field', v_row ->> 'row_key', v_row ->> 'source_hash', v_row ->> 'original_text', v_row ->> 'suggested_text',
         coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(v_row -> 'drift_flags', '[]'::jsonb)) x), '{}'),
         coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(v_row -> 'categories', '[]'::jsonb)) x), '{}'),
         (v_row ->> 'run_id')::uuid)
      on conflict (kind, filing_token, field, coalesce(row_key, ''), source_hash) where filing_token is not null do nothing
      returning id into v_id;
    end if;
    if v_id is not null then return next v_id; end if;
  end loop;
  return;
end
$fn$;
revoke execute on function public.ai_grammar_insert_checks(jsonb) from public, anon, authenticated;
grant execute on function public.ai_grammar_insert_checks(jsonb) to service_role;

-- 6. Commit-time authority: the report tables' UPDATE policies re-stated for
--    an explicit actor. Called with the ROW's own columns in the apply
--    UPDATE's WHERE, so a concurrent reassignment/rescoping is re-checked
--    (EvalPlanQual). The UIR function mirrors 2a's FIXED policy: store branch
--    OR detachment branch (sa_store_assignments -> stores.detachment_id, and
--    detachment_supervisors with position = 'Security Assistant' — the same
--    two joins requireSaOrAdmin uses in lib/auth.ts, restated here for an
--    arbitrary actor rather than auth.uid()). If 2a's merged migration
--    exposes a reusable actor-parameterised detachment helper, prefer calling
--    it here instead of the inlined joins below and delete the duplication —
--    check `\df public.sa_uir_detachment_ids*` on the local stack first.
create or replace function public.ai_grammar_actor_can_update_ci(p_actor uuid, p_submitted_by uuid, p_assigned_to uuid)
returns boolean
language sql
stable
set search_path = public
as $fn$
  select coalesce(
    exists (select 1 from public.profiles pa where pa.id = p_actor and pa.status = 'active')
    and (coalesce(p_submitted_by = p_actor, false)
         or coalesce(p_assigned_to = p_actor, false)
         or coalesce((select p.roles from public.profiles p where p.id = p_actor) @> array['admin'::text], false)),
    false)
$fn$;

create or replace function public.ai_grammar_actor_can_update_uir(p_actor uuid, p_store_id uuid, p_detachment_id uuid)
returns boolean
language sql
stable
set search_path = public
as $fn$
  select coalesce(
    exists (select 1 from public.profiles pa where pa.id = p_actor and pa.status = 'active')
    and (
      coalesce((select p.roles from public.profiles p where p.id = p_actor) && array['supervisor'::text, 'admin'::text], false)
      or (
        coalesce((select p.roles from public.profiles p where p.id = p_actor) @> array['sa'::text], false)
        and (
          (p_store_id is not null and exists (
            select 1 from public.sa_store_assignments sa
              join public.employees e on e.id = sa.sa_id
             where e.user_id = p_actor and sa.store_id = p_store_id))
          or (p_detachment_id is not null and (
            exists (select 1 from public.sa_store_assignments sa2
                      join public.employees e2 on e2.id = sa2.sa_id
                      join public.stores st on st.id = sa2.store_id
                     where e2.user_id = p_actor and st.detachment_id = p_detachment_id)
            or exists (select 1 from public.detachment_supervisors ds
                         join public.employees e3 on e3.id = ds.employee_id
                        where e3.user_id = p_actor and ds.position = 'Security Assistant'
                          and ds.detachment_id = p_detachment_id)
          ))
        )
      )
    ),
    false)
$fn$;

revoke execute on function public.ai_grammar_actor_can_update_ci(uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ai_grammar_actor_can_update_ci(uuid, uuid, uuid) to service_role;
grant execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) to service_role;

-- 7. The apply RPC (spec §7.5). Service role only. Accepts a review check
--    (filing_token null) OR a BOUND filing check (report_id set AND
--    filing_token set — 2c's recorder leaves a "Keep mine" filing suggestion
--    in exactly this shape once it binds it to the report) — contract-v2 #2.
--    The lookup below filters on kind + report_id only, never on
--    filing_token IS NULL, so §17.5.4's "reviewer can later approve a filing
--    suggestion the writer kept" works through this same RPC. An UNBOUND
--    filing check (report_id still null) can never match report_id = p_report_id
--    and is therefore still unreachable here, which is correct — it is not
--    yet attached to any report for a reviewer to act on.
create or replace function public.ai_grammar_apply(
  p_kind text, p_report_id uuid, p_op_id uuid, p_actor uuid,
  p_expected_rev bigint, p_items jsonb, p_fingerprint text)
returns table (new_rev bigint, applied_at timestamptz)
language plpgsql
set search_path = public
as $fn$
declare
  v_op       record;
  v_item     jsonb;
  v_check    record;
  v_allowed  text[];
  v_table    text;
  v_state    text;
  v_auth     text;
  v_fields   jsonb := '{}'::jsonb;
  v_set      text := '';
  v_where    text := '';
  v_final    text;
  v_new_rev  bigint;
  v_now      timestamptz := now();
begin
  if p_kind = 'ci' then
    v_table   := 'sa_critical_incidents';
    v_allowed := array['who_text','what_text','when_text','where_text','why_text','how_text',
                       'investigation_result','actions_taken','recommendation'];
    v_state   := 'status = ''resolved''';
    v_auth    := format('public.ai_grammar_actor_can_update_ci(%L::uuid, submitted_by, assigned_to)', p_actor);
  elsif p_kind = 'uir' then
    v_table   := 'guard_uirs';
    v_allowed := array['who_text','what_text','where_text','why_text','how_text','actions_taken'];
    v_state   := 'review_status = ''pending''';
    v_auth    := format('public.ai_grammar_actor_can_update_uir(%L::uuid, store_id, detachment_id)', p_actor);
  else
    raise exception 'ai_grammar_apply: unknown kind %', p_kind using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('ai_grammar_op:' || p_op_id::text));
  select * into v_op from public.ai_grammar_apply_ops o where o.op_id = p_op_id;
  if found then
    if v_op.kind <> p_kind or v_op.report_id <> p_report_id or v_op.actor <> p_actor or v_op.fingerprint <> p_fingerprint then
      raise exception 'ai_grammar_apply: operation % reused with a different request', p_op_id using errcode = '22023';
    end if;
    return query select v_op.new_rev, v_op.created_at;
    return;
  end if;

  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'ai_grammar_apply: items must be a non-empty array' using errcode = '22023';
  end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    select c.field, c.original_text, c.suggested_text into v_check
      from public.ai_grammar_checks c
     where c.id = (v_item ->> 'check_id')::uuid and c.kind = p_kind and c.report_id = p_report_id;
    if not found then
      raise exception 'ai_grammar_apply: check % is not a review check for this report', v_item ->> 'check_id' using errcode = '22023';
    end if;
    if not (v_check.field = any (v_allowed)) then
      raise exception 'ai_grammar_apply: field % not allowed', v_check.field using errcode = '22023';
    end if;
    if v_fields ? v_check.field then
      raise exception 'ai_grammar_apply: field % listed twice', v_check.field using errcode = '22023';
    end if;
    v_final := v_item ->> 'final_text';
    if v_final is null or v_final = '' then
      raise exception 'ai_grammar_apply: empty final text for %', v_check.field using errcode = '22023';
    end if;
    if v_final = v_check.original_text then
      raise exception 'ai_grammar_apply: final text equals the original for % — record a rejection', v_check.field using errcode = '22023';
    end if;
    v_fields := v_fields || jsonb_build_object(v_check.field, jsonb_build_object(
      'check_id', v_item ->> 'check_id',
      'source', case when v_final = v_check.suggested_text then 'ai_approved' else 'ai_edited' end,
      'final_hash', encode(sha256(convert_to(v_final, 'UTF8')), 'hex')));
    v_set   := v_set   || case when v_set = '' then '' else ', ' end || format('%I = %L', v_check.field, v_final);
    v_where := v_where || format(' and %I is not distinct from %L', v_check.field, v_check.original_text);
  end loop;

  perform set_config('ai_grammar.apply', jsonb_build_object(
    'v', 1, 'kind', p_kind, 'report_id', p_report_id, 'op_id', p_op_id, 'actor', p_actor,
    'fields', v_fields)::text, true);

  execute format(
    'update public.%I set %s where id = %L and deleted_at is null and %s and %s and narrative_rev = %s%s returning narrative_rev',
    v_table, v_set, p_report_id, v_state, v_auth, p_expected_rev, v_where)
  into v_new_rev;

  perform set_config('ai_grammar.apply', '', true);

  if v_new_rev is null then
    return;
  end if;

  insert into public.ai_grammar_apply_ops (op_id, kind, report_id, actor, expected_rev, fingerprint, new_rev, created_at)
  values (p_op_id, p_kind, p_report_id, p_actor, p_expected_rev, p_fingerprint, v_new_rev, v_now);
  return query select v_new_rev, v_now;
end
$fn$;

revoke execute on function public.ai_grammar_apply(text, uuid, uuid, uuid, bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_apply(text, uuid, uuid, uuid, bigint, jsonb, text) to service_role;

-- 8. Monthly usage (SQL aggregate — avoids the 1,000-row PostgREST cap).
create or replace function public.ai_grammar_month_usage(p_from timestamptz, p_to timestamptz)
returns table (kind text, checks bigint, cost_usd numeric)
language sql
stable
set search_path = public
as $fn$
  select r.kind, count(*)::bigint, coalesce(sum(r.cost_usd), 0)::numeric
    from public.ai_grammar_runs r
   where r.created_at >= p_from and r.created_at < p_to
   group by r.kind
$fn$;
revoke execute on function public.ai_grammar_month_usage(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.ai_grammar_month_usage(timestamptz, timestamptz) to service_role;

-- 9. Bounded reads. field_state: for each requested (report, field, current
--    hash), the CURRENT check (review-stage preferred, else the newest
--    filing-stage one — future-proofs 2c's filing checks even though none
--    exist until then), whether it (or ANY check sharing the same
--    kind/report/field/hash — "per text, not per check") was rejected, the
--    field's latest history row, and writer_kept (hardcoded false here; 2c
--    `create or replace`s this function to add the real decisions join).
create or replace function public.ai_grammar_field_state(p_kind text, p_items jsonb)
returns table (report_id uuid, field text, check_id uuid, source_hash text, original_text text,
               suggested_text text, drift_flags text[], categories text[], rejected boolean,
               latest_hash text, latest_source text, writer_kept boolean)
language sql
stable
set search_path = public
as $fn$
  select i.report_id, i.field, c.id, c.source_hash, c.original_text, c.suggested_text, c.drift_flags, c.categories,
         exists (
           select 1 from public.ai_grammar_checks c2
             join public.ai_grammar_rejections rj2 on rj2.check_id = c2.id
            where c2.kind = p_kind and c2.report_id = i.report_id and c2.field = i.field and c2.source_hash = i.hash
         ),
         h.new_hash, h.source,
         false
    from jsonb_to_recordset(coalesce(p_items, '[]'::jsonb)) as i(report_id uuid, field text, hash text)
    left join lateral (
      select c3.id, c3.source_hash, c3.original_text, c3.suggested_text, c3.drift_flags, c3.categories
        from public.ai_grammar_checks c3
       where c3.kind = p_kind and c3.report_id = i.report_id and c3.field = i.field and c3.source_hash = i.hash
       order by (c3.filing_token is null) desc, c3.created_at desc
       limit 1
    ) c on true
    left join lateral (
      select x.new_hash, x.source from public.report_text_history x
       where x.kind = p_kind and x.report_id = i.report_id and x.field = i.field
       order by x.id desc limit 1) h on true
$fn$;

-- history: per field, the original text (old_text of the first change) and
-- the latest 20 changes, NEWEST FIRST (entries[0] is the most recent row),
-- each carrying ai_stage. (P2-17: the outer jsonb_agg must re-assert
-- `order by e.id desc` — the inner `order by h.id desc limit 20` only picks
-- which 20 rows survive, it does not bind the outer aggregate's order.)
create or replace function public.ai_grammar_history(p_kind text, p_report_id uuid)
returns table (field text, original_text text, entries jsonb)
language sql
stable
set search_path = public
as $fn$
  select f.field,
         (select h.old_text from public.report_text_history h
           where h.kind = p_kind and h.report_id = p_report_id and h.field = f.field
           order by h.id asc limit 1),
         (select coalesce(jsonb_agg(jsonb_build_object('source', e.source, 'actor', e.actor,
                                                       'created_at', e.created_at, 'new_text', e.new_text,
                                                       'ai_stage', e.ai_stage) order by e.id desc), '[]'::jsonb)
            from (select h.id, h.source, h.actor, h.created_at, h.new_text, h.ai_stage from public.report_text_history h
                   where h.kind = p_kind and h.report_id = p_report_id and h.field = f.field
                   order by h.id desc limit 20) e)
    from (select distinct x.field from public.report_text_history x
           where x.kind = p_kind and x.report_id = p_report_id) f
$fn$;

revoke execute on function public.ai_grammar_field_state(text, jsonb) from public, anon, authenticated;
revoke execute on function public.ai_grammar_history(text, uuid) from public, anon, authenticated;
grant execute on function public.ai_grammar_field_state(text, jsonb) to service_role;
grant execute on function public.ai_grammar_history(text, uuid) to service_role;

-- 10. History trigger v2: AI provenance including ai_stage, validated
--     fail-closed (spec §7.1, §7.5, §17.4.5). Marker-driven rows (i.e. every
--     row this trigger writes for an ai_grammar_apply call) are always
--     ai_stage = 'review' — the apply RPC only ever runs at review time; 2c's
--     ai_grammar_record_filing writes ai_stage = 'filing' directly, bypassing
--     this trigger's marker path entirely (it is not a report UPDATE).
create or replace function public.record_narrative_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_kind    text  := tg_argv[0];
  v_old     jsonb := to_jsonb(old);
  v_new     jsonb := to_jsonb(new);
  v_raw     text  := current_setting('ai_grammar.apply', true);
  v_marker  jsonb;
  v_mf      jsonb;
  v_field   text;
  v_i       int;
  v_hash    text;
  v_source  text;
  v_check   uuid;
  v_orig    text;
  v_sugg    text;
  v_op      uuid;
  v_actor   uuid;
  v_named   int := 0;
begin
  if v_raw is not null and v_raw <> '' then
    if coalesce(auth.role(), '') <> 'service_role' then
      raise exception 'record_narrative_history: AI provenance marker set outside the service role'
        using errcode = '42501';
    end if;
    begin
      v_marker := v_raw::jsonb;
    exception when others then
      raise exception 'record_narrative_history: malformed marker' using errcode = '22023';
    end;
    if (v_marker ->> 'v') is distinct from '1'
       or v_marker ->> 'kind' is null or v_marker ->> 'report_id' is null
       or v_marker ->> 'op_id' is null or v_marker ->> 'actor' is null
       or jsonb_typeof(v_marker -> 'fields') is distinct from 'object' then
      raise exception 'record_narrative_history: incomplete marker' using errcode = '22023';
    end if;
    if v_marker ->> 'kind' <> v_kind or (v_marker ->> 'report_id')::uuid <> new.id then
      raise exception 'record_narrative_history: marker bound to a different report' using errcode = '22023';
    end if;
    v_op    := (v_marker ->> 'op_id')::uuid;
    v_actor := (v_marker ->> 'actor')::uuid;
  end if;

  for v_i in 1 .. tg_nargs - 1 loop
    v_field := tg_argv[v_i];
    continue when (v_old ->> v_field) is not distinct from (v_new ->> v_field);
    v_hash := case when v_new ->> v_field is null then null
                   else encode(sha256(convert_to(v_new ->> v_field, 'UTF8')), 'hex') end;
    v_source := 'manual';
    v_check  := null;

    if v_marker is not null then
      v_mf := v_marker -> 'fields' -> v_field;
      if v_mf is null then
        raise exception 'record_narrative_history: % changed but is not named in the marker', v_field using errcode = '22023';
      end if;
      v_check := (v_mf ->> 'check_id')::uuid;
      -- contract-v2 #2: accept a review check (filing_token null) OR a BOUND
      -- filing check (report_id set AND filing_token set) — never require
      -- filing_token IS NULL, or a reviewer's later approval of a writer's
      -- "Keep mine" filing suggestion would be rejected here.
      select c.original_text, c.suggested_text into v_orig, v_sugg
        from public.ai_grammar_checks c
       where c.id = v_check and c.kind = v_kind and c.report_id = new.id and c.field = v_field;
      if not found
         or v_orig is distinct from (v_old ->> v_field)
         or v_hash is distinct from (v_mf ->> 'final_hash') then
        raise exception 'record_narrative_history: marker does not match the stored check for %', v_field using errcode = '22023';
      end if;
      v_source := case when v_hash = encode(sha256(convert_to(v_sugg, 'UTF8')), 'hex') then 'ai_approved' else 'ai_edited' end;
      v_named  := v_named + 1;
    end if;

    insert into public.report_text_history (kind, report_id, field, old_text, new_text, new_hash, rev, source, check_id, op_id, actor, ai_stage)
    values (v_kind, new.id, v_field, v_old ->> v_field, v_new ->> v_field, v_hash, new.narrative_rev,
            v_source, v_check, v_op, coalesce(v_actor, auth.uid()),
            case when v_marker is not null then 'review' else null end);
  end loop;

  if v_marker is not null and v_named <> (select count(*) from jsonb_object_keys(v_marker -> 'fields')) then
    raise exception 'record_narrative_history: marker names a field that did not change' using errcode = '22023';
  end if;
  return null;
end
$fn$;

revoke execute on function public.record_narrative_history() from public, anon, authenticated;
grant execute on function public.record_narrative_history() to service_role;
