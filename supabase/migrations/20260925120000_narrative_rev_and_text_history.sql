-- supabase/migrations/20260925120000_narrative_rev_and_text_history.sql
--
-- AI grammar review, PR 1 (spec §5.2, §7.1, §7.2): a database-controlled
-- narrative revision counter on both report tables, and an append-only history
-- of every narrative change. Live for every writer from this migration on,
-- independent of the AI feature switches.
--
-- Rollback (keeps all rows; suspends overwrite protection — reload open pages):
--   drop trigger if exists trg_narrative_history on public.sa_critical_incidents;
--   drop trigger if exists trg_narrative_history on public.guard_uirs;
--   drop trigger if exists trg_narrative_rev on public.sa_critical_incidents;
--   drop trigger if exists trg_narrative_rev on public.guard_uirs;

-- 1. The counter. Existing rows start at 0 (no backfill needed).
alter table public.sa_critical_incidents add column if not exists narrative_rev bigint not null default 0;
alter table public.guard_uirs            add column if not exists narrative_rev bigint not null default 0;

-- 2. The counter is database-controlled. Trigger args = the narrative columns
--    for that table. No WHEN clause on purpose: it must also run when a client
--    writes narrative_rev directly, so the write can be overridden.
create or replace function public.control_narrative_rev()
returns trigger
language plpgsql
set search_path = public
as $fn$
declare
  v_old jsonb;
  v_new jsonb;
  v_i   int;
begin
  if tg_op = 'INSERT' then
    new.narrative_rev := 0;
    return new;
  end if;
  v_old := to_jsonb(old);
  v_new := to_jsonb(new);
  for v_i in 0 .. tg_nargs - 1 loop
    if (v_old -> tg_argv[v_i]) is distinct from (v_new -> tg_argv[v_i]) then
      new.narrative_rev := old.narrative_rev + 1;
      return new;
    end if;
  end loop;
  new.narrative_rev := old.narrative_rev;
  return new;
end
$fn$;

revoke execute on function public.control_narrative_rev() from public, anon, authenticated;

drop trigger if exists trg_narrative_rev on public.sa_critical_incidents;
create trigger trg_narrative_rev
  before insert or update on public.sa_critical_incidents
  for each row execute function public.control_narrative_rev(
    'who_text', 'what_text', 'when_text', 'where_text', 'why_text', 'how_text',
    'investigation_result', 'actions_taken', 'recommendation');

drop trigger if exists trg_narrative_rev on public.guard_uirs;
create trigger trg_narrative_rev
  before insert or update on public.guard_uirs
  for each row execute function public.control_narrative_rev(
    'who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken');

-- 3. The history table. Service-role only; written by the trigger below.
create table if not exists public.report_text_history (
  id          bigint generated always as identity primary key,
  kind        text   not null check (kind in ('ci', 'uir')),
  report_id   uuid   not null,
  field       text   not null,
  old_text    text,
  new_text    text,
  new_hash    text,
  rev         bigint not null,
  source      text   not null default 'manual' check (source in ('manual', 'ai_approved', 'ai_edited')),
  check_id    uuid,
  op_id       uuid,
  actor       uuid,
  created_at  timestamptz not null default now(),
  constraint report_text_history_field_ck check (
    (kind = 'ci'  and field in ('who_text','what_text','when_text','where_text','why_text','how_text',
                                'investigation_result','actions_taken','recommendation'))
    or
    (kind = 'uir' and field in ('who_text','what_text','where_text','why_text','how_text','actions_taken'))
  )
);
create index if not exists report_text_history_report_idx
  on public.report_text_history (kind, report_id, field, id);

alter table public.report_text_history enable row level security;
-- table-grant-ok: report_text_history — written only by the SECURITY DEFINER trigger record_narrative_history(); read only by gated server actions through service_role. No session role may read or write it.
revoke all on public.report_text_history from anon, authenticated;
grant select, insert, update, delete on public.report_text_history to service_role;

-- 4. The history trigger (manual provenance only; PR 2 replaces the function
--    body to add AI provenance). Trigger args: kind, then the narrative columns.
create or replace function public.record_narrative_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_kind  text := tg_argv[0];
  v_old   jsonb := to_jsonb(old);
  v_new   jsonb := to_jsonb(new);
  v_field text;
  v_i     int;
begin
  for v_i in 1 .. tg_nargs - 1 loop
    v_field := tg_argv[v_i];
    continue when (v_old ->> v_field) is not distinct from (v_new ->> v_field);
    insert into public.report_text_history (kind, report_id, field, old_text, new_text, new_hash, rev, source, actor)
    values (
      v_kind, new.id, v_field, v_old ->> v_field, v_new ->> v_field,
      case when v_new ->> v_field is null then null
           else encode(sha256(convert_to(v_new ->> v_field, 'UTF8')), 'hex') end,
      new.narrative_rev, 'manual', auth.uid()
    );
  end loop;
  return null;
end
$fn$;

-- House rule for SECURITY DEFINER (scripts/check-trigger-rls-writes.mjs):
-- reachable only as a bound trigger, never called by a session.
revoke execute on function public.record_narrative_history() from public, anon, authenticated;
grant execute on function public.record_narrative_history() to service_role;

drop trigger if exists trg_narrative_history on public.sa_critical_incidents;
create trigger trg_narrative_history
  after update on public.sa_critical_incidents
  for each row
  when (old.who_text is distinct from new.who_text or old.what_text is distinct from new.what_text
     or old.when_text is distinct from new.when_text or old.where_text is distinct from new.where_text
     or old.why_text is distinct from new.why_text or old.how_text is distinct from new.how_text
     or old.investigation_result is distinct from new.investigation_result
     or old.actions_taken is distinct from new.actions_taken
     or old.recommendation is distinct from new.recommendation)
  execute function public.record_narrative_history(
    'ci', 'who_text', 'what_text', 'when_text', 'where_text', 'why_text', 'how_text',
    'investigation_result', 'actions_taken', 'recommendation');

drop trigger if exists trg_narrative_history on public.guard_uirs;
create trigger trg_narrative_history
  after update on public.guard_uirs
  for each row
  when (old.who_text is distinct from new.who_text or old.what_text is distinct from new.what_text
     or old.where_text is distinct from new.where_text or old.why_text is distinct from new.why_text
     or old.how_text is distinct from new.how_text or old.actions_taken is distinct from new.actions_taken)
  execute function public.record_narrative_history(
    'uir', 'who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken');
