-- supabase/migrations/20261204100000_ai_grammar_key_slot_order.sql
--
-- AI grammar: an admin-chosen "use first" order for the two Anthropic accounts (owner request 2026-11-15). Until now slot 1
-- (ANTHROPIC_API_KEY) was always tried first and slot 2 was only the fallback; the Settings tab can now put Account 2 first
-- (and rename each account). The reservation RPCs from 20261119100200 already take the caller's preference order in p_slots,
-- so nothing there is replaced: the app reads this order and passes it in.
--
-- Design: a `priority` column on ai_grammar_key_slots (1 = used first, 2 = fallback). It is unique (so the two rows always
-- hold 1 and 2 exactly once) and the unique constraint is DEFERRABLE INITIALLY IMMEDIATE, which Postgres checks at the end
-- of the statement rather than per row, so ONE update can swap the two values. PostgREST cannot express "set row A to 2 and
-- row B to 1" in a single call, hence the one small function below; the swap is atomic and a half-applied order is impossible.
-- Chosen over a single "first slot" setting row because the order then lives beside the label/cap/enabled of the account it
-- describes and reads with the same query and the same RLS (admin tier reads, service role writes).
--
-- DEPLOY: additive. Existing rows are backfilled priority = slot, which is exactly today's behaviour (slot 1 first). The app
-- falls back to "1 then 2" when the column cannot be read, so code deployed before this migration behaves as before.
--
-- Renaming (same PR): the two accounts must keep distinct names. The app checks the other account's name before the update,
-- but two admins renaming at once could both pass that read, so a unique index on the normalised label (case-insensitive,
-- edge spaces ignored) is the atomic backstop; the app maps its 23505 to the same "already has that name" message. The default
-- labels ('Account 1', 'Account 2') are distinct, so it applies cleanly.
--
-- Rollback (keeps all data): drop function if exists public.ai_grammar_set_first_slot(smallint, uuid);
--   drop index if exists public.ai_grammar_key_slots_label_key;
--   alter table public.ai_grammar_key_slots drop column priority;   -- the app then reads "1 then 2" again.

alter table public.ai_grammar_key_slots add column priority smallint;
update public.ai_grammar_key_slots set priority = slot where priority is null;
alter table public.ai_grammar_key_slots alter column priority set not null;
alter table public.ai_grammar_key_slots
  add constraint ai_grammar_key_slots_priority_check check (priority in (1, 2));
alter table public.ai_grammar_key_slots
  add constraint ai_grammar_key_slots_priority_key unique (priority) deferrable initially immediate;

create unique index ai_grammar_key_slots_label_key on public.ai_grammar_key_slots (lower(btrim(label)));

-- Grants are unchanged in spirit: the table-level SELECT for authenticated (with the admin-tier policy) already covers the
-- new column, and service_role keeps its table-level write grant.

-- Makes p_slot the account used first and the other one the fallback, in ONE statement (both rows swap together; the
-- deferrable unique constraint is checked when the statement ends). True when the order changed, false when p_slot was
-- already first. SECURITY INVOKER; the service role is the only caller.
create or replace function public.ai_grammar_set_first_slot(p_slot smallint, p_user uuid)
returns boolean
language plpgsql
set search_path = public
as $fn$
declare
  v_n int;
begin
  if p_slot is null or p_slot not in (1, 2) then
    raise exception 'ai_grammar_set_first_slot: slot must be 1 or 2' using errcode = '22023';
  end if;
  update public.ai_grammar_key_slots
     set priority = case when slot = p_slot then 1 else 2 end::smallint,
         updated_by = p_user,
         updated_at = now()
   where priority is distinct from (case when slot = p_slot then 1 else 2 end)::smallint;
  get diagnostics v_n = row_count;
  return v_n > 0;
end
$fn$;
revoke execute on function public.ai_grammar_set_first_slot(smallint, uuid) from public, anon, authenticated;
grant execute on function public.ai_grammar_set_first_slot(smallint, uuid) to service_role;
