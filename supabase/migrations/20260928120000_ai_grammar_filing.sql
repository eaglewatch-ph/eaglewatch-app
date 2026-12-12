-- supabase/migrations/20260928120000_ai_grammar_filing.sql
--
-- AI grammar review, PR 2c (spec §17.5): widens PR 2b's kind/field CHECKs from
-- {ci,uir} to the five kinds, seeds the five filing switch rows, adds the
-- filing-token/decision tables and the ai_grammar_record_filing RPC, and
-- create-or-replaces ai_grammar_field_state to add writer_kept.
--
-- Rollback: this migration adds no data path that fires while every filing
-- switch is Off, but ai_grammar_field_state is REPLACED in place (Step 6) and
-- the review reader depends on the replacement, so the order below is load-
-- bearing — reverting Step 6 first, before dropping anything it reads, is
-- what keeps review reads working during the rollback window:
--   1. Restore 2b's exact ai_grammar_field_state body (the body in
--      supabase/migrations/20260928110000_ai_grammar_core.sql, byte-
--      identical `create or replace` — writer_kept hard-coded back to
--      `false`) BEFORE dropping ai_grammar_filing_decisions. Doing this step
--      out of order leaves the review reader calling a function that
--      references a table that no longer exists. Codex P2 finding 1: restore
--      2b's exact ai_grammar_insert_checks body (from the same 2b migration,
--      supabase/migrations/20260928110000_ai_grammar_core.sql) in the SAME
--      breath, for the SAME reason — its filing branch now reads
--      ai_grammar_filing_tokens, which step 5 below drops.
--   2. `delete from ai_grammar_switches where key in ('ci_filing',
--      'uir_filing','ias_filing','inspection_filing','dar_filing');` — drop
--      the five filing switch rows this migration seeded.
--   3. `drop index report_text_history_filing_check_id_key;`
--   4. `drop function ai_grammar_record_filing(text,text,uuid,uuid,jsonb,jsonb,jsonb);`
--   5. `drop table ai_grammar_filing_decisions; drop table ai_grammar_filing_tokens;`
--   6. `alter table ai_grammar_runs drop column if exists report_ref;` — only
--      if Step 2b above added it (check the live catalog first: if a later
--      2b revision already carried report_ref, do not drop a column 2b owns).
--   7. Re-narrow the kind/field CHECKs back to {ci,uir} — **only if** no row
--      of the new kinds (ias/inspection/dar) exists in ai_grammar_runs /
--      ai_grammar_checks and no row with a non-null report_ref exists;
--      otherwise the narrower CHECK itself fails to add (existing rows
--      violate it) and the correct move is to leave the wider CHECK in place
--      rather than delete data to force a rollback through. This is not
--      expected to be needed before PR 3 ships, since nothing writes a
--      filing row while every switch is off — but PR 2c's own SQL proof
--      (`scripts/test_ai_grammar_filing.sql`) inserts rows of every kind
--      into the LOCAL stack only, so this precondition is about prod, not
--      about why the proof itself has rows.

-- 1. Helper: drop every CHECK constraint that covers a given column, by
--    inspecting conkey rather than guessing a name. Self-dropped at the end
--    of this migration — it is a migration-time tool, not a runtime object.
create or replace function public._ai_grammar_migration_drop_checks(p_table regclass, p_column text)
returns void
language plpgsql
set search_path = public
as $fn$
declare
  v_attnum smallint;
  c record;
begin
  select attnum into v_attnum from pg_attribute
    where attrelid = p_table and attname = p_column and not attisdropped;
  if v_attnum is null then return; end if;
  for c in
    select con.conname from pg_constraint con
    where con.conrelid = p_table and con.contype = 'c' and v_attnum = any(con.conkey)
  loop
    execute format('alter table %s drop constraint %I', p_table, c.conname);
  end loop;
end
$fn$;
revoke execute on function public._ai_grammar_migration_drop_checks(regclass, text) from public, anon, authenticated;

-- 2. ai_grammar_runs.kind → five kinds (runs have no per-kind field list).
select public._ai_grammar_migration_drop_checks('public.ai_grammar_runs', 'kind');
alter table public.ai_grammar_runs
  add constraint ai_grammar_runs_kind_check
  check (kind in ('ci','uir','ias','inspection','dar'));

-- 2b. 2b's ai_grammar_runs ships only a nullable report_id (spec §17.4.5); a
--     filing run for IAS/inspection/DAR has no report_id at all, so this PR
--     adds the matching nullable report_ref, bound by ai_grammar_record_filing
--     alongside ai_grammar_checks.report_ref (spec §17.5.3 step 4: "Binds the
--     token's filing checks and runs"). `add column if not exists` is a no-op
--     if a later 2b revision already added it — verify against the live
--     `\d ai_grammar_runs` before applying and drop this statement if so.
alter table public.ai_grammar_runs add column if not exists report_ref text null;

-- 3. ai_grammar_checks.kind + .field → one combined per-kind constraint
--    (2b's shape per spec §17.4.5: kind and field are checked together).
select public._ai_grammar_migration_drop_checks('public.ai_grammar_checks', 'kind');
select public._ai_grammar_migration_drop_checks('public.ai_grammar_checks', 'field');
alter table public.ai_grammar_checks
  add constraint ai_grammar_checks_kind_field_check
  check (
    (kind = 'ci' and field in ('who_text','what_text','when_text','where_text','why_text','how_text',
       'investigation_result','actions_taken','recommendation'))
    or (kind = 'uir' and field in ('who_text','what_text','where_text','why_text','how_text','actions_taken'))
    or (kind = 'ias' and field in ('deviation','incident_who','incident_what','incident_where','incident_why'))
    or (kind = 'inspection' and field in ('rm_mic_concerns','sa_recommendation'))
    or (kind = 'dar' and field in ('entry_notes','unmanned_reason','handover_notes'))
  );

drop function public._ai_grammar_migration_drop_checks(regclass, text);

-- 4. ai_grammar_switches.key → seven keys. Same drop-by-column approach
--    (recreate the helper briefly, or inline the same query — kept inline
--    here since it's the last use in this migration).
do $$
declare v_attnum smallint; c record;
begin
  select attnum into v_attnum from pg_attribute
    where attrelid = 'public.ai_grammar_switches'::regclass and attname = 'key' and not attisdropped;
  for c in
    select con.conname from pg_constraint con
    where con.conrelid = 'public.ai_grammar_switches'::regclass and con.contype = 'c'
      and v_attnum = any(con.conkey)
  loop
    execute format('alter table public.ai_grammar_switches drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.ai_grammar_switches
  add constraint ai_grammar_switches_key_check
  check (key in ('ci_review','uir_review','ci_filing','uir_filing','ias_filing','inspection_filing','dar_filing'));

insert into public.ai_grammar_switches (key, mode)
values ('ci_filing','off'), ('uir_filing','off'), ('ias_filing','off'),
       ('inspection_filing','off'), ('dar_filing','off')
on conflict (key) do nothing;

create table if not exists public.ai_grammar_filing_tokens (
  token uuid primary key,
  kind text not null,
  actor uuid not null,
  report_id uuid null,
  report_ref text null,
  bound_at timestamptz not null default now()
);
alter table public.ai_grammar_filing_tokens enable row level security;
-- table-grant-ok: ai_grammar_filing_tokens — written only by ai_grammar_record_filing (service_role); read only by gated server actions via the admin client.
grant select, insert, update, delete on public.ai_grammar_filing_tokens to service_role;
revoke all on public.ai_grammar_filing_tokens from anon, authenticated;

create table if not exists public.ai_grammar_filing_decisions (
  id bigint generated always as identity primary key,
  check_id uuid not null references public.ai_grammar_checks(id),
  kind text not null,
  filing_token uuid not null references public.ai_grammar_filing_tokens(token),
  decided_by uuid not null,
  choice text not null check (choice in ('use','edit','keep','superseded')),
  final_text text,
  final_hash text,
  history_written boolean not null default false,
  created_at timestamptz not null default now(),
  unique (filing_token, check_id)
);
alter table public.ai_grammar_filing_decisions enable row level security;
-- table-grant-ok: ai_grammar_filing_decisions — written only by ai_grammar_record_filing (service_role); read only by gated server actions via the admin client.
grant select, insert, update, delete on public.ai_grammar_filing_decisions to service_role;
revoke all on public.ai_grammar_filing_decisions from anon, authenticated;

-- Only one filing-stage history row can ever exist per check (spec §17.5.3
-- step 5's protection against a double-write on a retried recorder call).
create unique index if not exists report_text_history_filing_check_id_key
  on public.report_text_history (check_id) where ai_stage = 'filing';

-- 5. ai_grammar_field_state v2 (spec §17.5.4): writer_kept from the decisions table.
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
         exists (
           select 1 from public.ai_grammar_filing_decisions d
            where d.check_id = c.id and d.choice = 'keep'
         )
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

-- 6. The atomic recorder (spec §17.5.3 steps 1–5).
create or replace function public.ai_grammar_record_filing(
  p_kind text,
  p_surface text,
  p_actor uuid,
  p_token uuid,
  p_target jsonb,
  p_saved jsonb,
  p_decisions jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_report_id  uuid := case when p_target ? 'reportId' then (p_target->>'reportId')::uuid else null end;
  v_report_ref text := case when p_target ? 'reportRef' then p_target->>'reportRef' else null end;
  v_target_rev bigint := case when p_target ? 'narrativeRev' then (p_target->>'narrativeRev')::bigint else null end;
  v_existing   record;
  v_dec        jsonb;
  v_check      record;
  v_choice     text;
  v_key        text;
  v_final_text text;
  v_claim      text;
  v_final_hash text;
  v_history_written boolean;
  v_rev        bigint;
  v_col_ok     boolean;
  v_decisions  jsonb := '[]'::jsonb;
  v_dropped    jsonb := '[]'::jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception 'ai_grammar_record_filing: service_role only';
  end if;

  -- Step 1: idempotency + binding, serialized per token. Codex P2 finding 1
  -- names this exact lock key: 'ai_grammar_filing:' || token, namespaced so
  -- it can never collide with an unrelated advisory lock elsewhere in the
  -- schema that happens to hash the same token value. Task C1 Step 7b's
  -- `create or replace` of ai_grammar_insert_checks takes the SAME lock for
  -- filing rows, which is what makes a token's "bound / not yet bound" state
  -- change atomically with respect to a concurrent insert for that token.
  perform pg_advisory_xact_lock(hashtext('ai_grammar_filing:' || p_token::text));

  select * into v_existing from public.ai_grammar_filing_tokens where token = p_token;
  if not found then
    insert into public.ai_grammar_filing_tokens (token, kind, actor, report_id, report_ref)
    values (p_token, p_kind, p_actor, v_report_id, v_report_ref);

    -- Bind the actor's UNBOUND runs/checks for this token to the real target.
    -- This is the ONLY place report_id/report_ref is ever set on a filing run
    -- or check, and it fires exactly once per token (this whole branch is the
    -- "token not yet seen" branch — a replay never re-enters it). A model
    -- result that is still in flight when the writer files (Task C3 inserts
    -- it with insertChecks after this call has already returned) lands with
    -- filing_token = p_token but report_id/report_ref still null, and it is
    -- never retroactively bound: it is simply never shown to a reviewer, and
    -- the cost is at most one wasted model call (spec §17.5.3 step 4;
    -- contract-v2 item 4).
    -- Both UPDATEs are scoped to p_kind (Codex recheck finding 2): a token is
    -- client-minted, so one UUID reused across checks for two different
    -- report kinds must bind ONLY the kind being filed — the other kind's
    -- rows stay unbound (never shown), rather than acquiring this report's
    -- target and becoming permanently misassociated provenance. The receipt
    -- row above records a single kind, so binding must match it.
    update public.ai_grammar_runs
       set report_id = v_report_id, report_ref = v_report_ref
     where filing_token = p_token and kind = p_kind and requested_by = p_actor
       and report_id is null and report_ref is null;

    update public.ai_grammar_checks c
       set report_id = v_report_id, report_ref = v_report_ref
      from public.ai_grammar_runs r
     where c.run_id = r.id
       and c.filing_token = p_token
       and c.kind = p_kind
       and r.filing_token = p_token
       and r.kind = p_kind
       and r.requested_by = p_actor
       and c.report_id is null and c.report_ref is null;
  else
    if v_existing.kind is distinct from p_kind
       or v_existing.report_id is distinct from v_report_id
       or v_existing.report_ref is distinct from v_report_ref
       or v_existing.actor is distinct from p_actor then
      raise exception 'ai_grammar_record_filing: token % already bound to a different target', p_token;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object(
      'checkId', check_id, 'choice', choice, 'historyWritten', history_written
    )), '[]'::jsonb) into v_decisions
    from public.ai_grammar_filing_decisions where filing_token = p_token;
    return jsonb_build_object('token', p_token, 'replay', true, 'decisions', v_decisions, 'dropped', '[]'::jsonb);
  end if;

  -- Steps 2–5: per decision (the checks looked up below are now bound, from
  -- the update above, so a reviewer's apply RPC and ai_grammar_field_state
  -- can find them by report_id/report_ref immediately after this call
  -- returns — that is the fix for P1-1).
  for v_dec in select * from jsonb_array_elements(p_decisions)
  loop
    select agc.id, agc.kind, agc.filing_token, agc.field, agc.row_key,
           agc.original_text, agc.suggested_text, agr.requested_by
      into v_check
    from public.ai_grammar_checks agc
    join public.ai_grammar_runs agr on agr.id = agc.run_id
    where agc.id = (v_dec->>'checkId')::uuid and agc.filing_token is not null;

    if not found
       or v_check.kind is distinct from p_kind
       or v_check.filing_token is distinct from p_token
       or v_check.requested_by is distinct from p_actor then
      v_dropped := v_dropped || jsonb_build_object('checkId', v_dec->>'checkId', 'reason', 'not_owned');
      continue;
    end if;

    v_key := case when v_check.row_key is not null then v_check.field || ':' || v_check.row_key else v_check.field end;
    v_final_text := p_saved ->> v_key;       -- what the save action actually wrote (server-side)
    v_claim := v_dec ->> 'finalText';        -- what the writer approved in the step (client)

    -- The claim is only ever COMPARED, never stored as the saved value: an edit
    -- counts only when the saved text equals the text the writer approved; saved
    -- text that matches neither the suggestion, the original nor the claim means
    -- the writer changed it after deciding (spec §17.5.3 step 3).
    -- P2-6: 'use' requires the APPROVED text to match too, not just the
    -- saved text matching the suggestion — otherwise a saved text that
    -- happens to equal the suggestion gets labelled "accepted" even when the
    -- writer approved something else (spec §17.5.3 step 3's equality rule
    -- applies to use exactly the same way it applies to edit). 'keep' is
    -- unchanged: saved = original needs no separate approval to be a keep.
    v_choice := case
      when v_final_text is null then 'superseded'
      when v_final_text = v_check.suggested_text and v_claim is not null and v_final_text = v_claim then 'use'
      when v_final_text = v_check.original_text then 'keep'
      when v_claim is not null and v_final_text = v_claim then 'edit'
      else 'superseded'
    end;
    v_final_hash := encode(sha256(convert_to(coalesce(v_final_text, ''), 'UTF8')), 'hex');

    insert into public.ai_grammar_filing_decisions
      (check_id, kind, filing_token, decided_by, choice, final_text, final_hash, history_written)
    values (v_check.id, p_kind, p_token, p_actor, v_choice, v_final_text, v_final_hash, false)
    on conflict (filing_token, check_id) do nothing;

    v_history_written := false;

    if p_kind in ('ci','uir') and v_choice in ('use','edit') and v_report_id is not null and v_target_rev is not null then
      if p_kind = 'ci' then
        select narrative_rev into v_rev from public.sa_critical_incidents where id = v_report_id for update;
      else
        select narrative_rev into v_rev from public.guard_uirs where id = v_report_id for update;
      end if;

      if v_rev is not null and v_rev = v_target_rev then
        if p_kind = 'ci' then
          execute format('select %I = $1 from public.sa_critical_incidents where id = $2', v_check.field)
            into v_col_ok using v_final_text, v_report_id;
        else
          execute format('select %I = $1 from public.guard_uirs where id = $2', v_check.field)
            into v_col_ok using v_final_text, v_report_id;
        end if;
        if v_col_ok then
          insert into public.report_text_history
            (kind, report_id, field, old_text, new_text, new_hash, rev, source, check_id, actor, ai_stage)
          values (p_kind, v_report_id, v_check.field, v_check.original_text, v_final_text, v_final_hash, v_rev,
                  case when v_choice = 'use' then 'ai_approved' else 'ai_edited' end,
                  v_check.id, p_actor, 'filing')
          on conflict do nothing;
          v_history_written := true;
        end if;
      end if;
    end if;

    update public.ai_grammar_filing_decisions set history_written = v_history_written
      where filing_token = p_token and check_id = v_check.id;

    v_decisions := v_decisions || jsonb_build_object('checkId', v_check.id, 'choice', v_choice, 'historyWritten', v_history_written);
  end loop;

  return jsonb_build_object('token', p_token, 'replay', false, 'decisions', v_decisions, 'dropped', v_dropped);
end
$fn$;

revoke execute on function public.ai_grammar_record_filing(text,text,uuid,uuid,jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.ai_grammar_record_filing(text,text,uuid,uuid,jsonb,jsonb,jsonb) to service_role;

-- 7. Codex P2 finding 1 / contract-v2 item 4: ai_grammar_insert_checks now
--    serializes a filing-row insert against ai_grammar_record_filing for the
--    SAME token, using the identical advisory-lock key, and forces a
--    late-arriving filing check unbound if the token turns out to already be
--    bound. 2b's body (docs/superpowers/plans/2026-09-28-ai-grammar-pr2b-core.md
--    lines 950–993) copied verbatim below except the `else` (filing) branch.
create or replace function public.ai_grammar_insert_checks(p_rows jsonb)
returns setof uuid
language plpgsql
set search_path = public
as $fn$
declare
  v_row jsonb;
  v_id  uuid;
  v_token uuid;
  v_bound boolean;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'ai_grammar_insert_checks: rows must be an array' using errcode = '22023';
  end if;
  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_id := null;
    v_token := nullif(v_row ->> 'filing_token', '')::uuid;
    if v_token is null then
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
      -- Serialize against ai_grammar_record_filing for THIS token before
      -- deciding whether the row lands bound or unbound. If the recorder
      -- currently holds this token's lock, this call blocks here until it
      -- commits; if it hasn't run yet, this proceeds immediately and the
      -- recorder's own binding UPDATE (which takes the same lock) picks the
      -- freshly-inserted row up right after.
      perform pg_advisory_xact_lock(hashtext('ai_grammar_filing:' || v_token::text));
      select exists(select 1 from public.ai_grammar_filing_tokens where token = v_token) into v_bound;

      insert into public.ai_grammar_checks
        (kind, report_id, report_ref, filing_token, field, row_key, source_hash, original_text, suggested_text, drift_flags, categories, run_id)
      values
        (v_row ->> 'kind',
         -- Already bound ⇒ this is a late result the writer already filed
         -- without: force unbound regardless of what the caller sent (Task
         -- C3 always sends null here anyway; this is the defensive floor).
         case when v_bound then null else nullif(v_row ->> 'report_id', '')::uuid end,
         case when v_bound then null else v_row ->> 'report_ref' end,
         v_token,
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
