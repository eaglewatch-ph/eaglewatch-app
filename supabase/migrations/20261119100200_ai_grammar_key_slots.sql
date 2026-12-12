-- supabase/migrations/20261119100200_ai_grammar_key_slots.sql
--
-- AI grammar: two Anthropic API keys ("Account 1" / "Account 2"), a monthly cap per key and an automatic switch
-- (plan docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, Task 17; spec D18). The AI budget is $400 a month: two
-- Claude Max accounts, each with $200 of API credit. Keys live ONLY in Vercel env (ANTHROPIC_API_KEY, ANTHROPIC_API_KEY_2);
-- nothing here stores a key, a secret or an account email.
--
-- DEPLOY: additive. The code only calls the slotted RPCs and writes key_slot when ANTHROPIC_API_KEY_2 is set, so a single-key
-- install behaves exactly as before whether or not this migration has been applied. Apply it before setting the second key.
-- The app-wide cap (ai_grammar_budget.cap_usd) is NOT touched here: raising it to $400 is a separate owner decision.
--
-- What this adds
--   1. ai_grammar_key_slots: one row per slot (1, 2) with label, monthly cap (default $200), enabled flag and the
--      exhausted state. Admin tier can read it; only the service role writes.
--   2. ai_grammar_runs.key_slot / ai_grammar_batches.key_slot (1 | 2, default 1). Rows written while the old per-kind UIR
--      key was in use (api_key = 'uir') are backfilled to slot 2: they were billed to the second account.
--   3. Reservation against a slot's cap INSIDE the existing budget-row lock. The existing ai_grammar_reserve and
--      ai_grammar_reserve_review are NOT replaced (their SET clauses, return types and grants stay byte-identical); two new
--      wrappers take the same lock, choose the first usable slot whose month spend + the estimate stays within its cap,
--      delegate the app-wide admission to the existing function and stamp key_slot on the runs they created.
--   4. ai_grammar_key_slot_mark_exhausted (atomic, says whether THIS call newly marked the slot, so the caller notifies once),
--      ai_grammar_move_run_slot (failover: move a pending run to the other slot if that slot's cap allows it) and
--      ai_grammar_slot_spend (month spend per slot).
--   5. notification_registry row ai_grammar.key_exhausted.
--
-- Month rollover needs no job: a slot counts as exhausted only while month_resets_on (the 1st of the next PHT month) is
-- still in the future, and spend is summed per PHT month.
--
-- Rollback (keeps all data): the code ignores everything here when ANTHROPIC_API_KEY_2 is unset. Nothing to undo for that;
-- drop function if exists public.ai_grammar_reserve_slotted(text, uuid, jsonb, boolean, smallint[]) etc. only if you remove the feature.

-- =====================================================================================================================
-- 1. Slots
-- =====================================================================================================================
create table if not exists public.ai_grammar_key_slots (
  slot             smallint primary key check (slot in (1, 2)),
  label            text not null check (length(label) between 1 and 40),
  cap_usd          numeric(10, 2) not null default 200 check (cap_usd >= 0),
  enabled          boolean not null default true,
  exhausted_at     timestamptz,
  -- constant codes only, never provider text: credit_exhausted | auth | billing_denied | manual
  exhausted_reason text check (exhausted_reason is null or exhausted_reason in ('credit_exhausted', 'auth', 'billing_denied', 'manual')),
  month_resets_on  date,
  updated_by       uuid,
  updated_at       timestamptz not null default now()
);
insert into public.ai_grammar_key_slots (slot, label) values (1, 'Account 1'), (2, 'Account 2') on conflict (slot) do nothing;

alter table public.ai_grammar_key_slots enable row level security;
revoke all on public.ai_grammar_key_slots from public, anon, authenticated;
grant select on public.ai_grammar_key_slots to authenticated;
grant select, insert, update, delete on public.ai_grammar_key_slots to service_role;

create policy "ai_grammar_key_slots: admin read" on public.ai_grammar_key_slots as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));

-- =====================================================================================================================
-- 2. Slot on runs and batches
-- =====================================================================================================================
alter table public.ai_grammar_runs
  add column if not exists key_slot smallint not null default 1 constraint ai_grammar_runs_key_slot_check check (key_slot in (1, 2));
alter table public.ai_grammar_batches
  add column if not exists key_slot smallint not null default 1 constraint ai_grammar_batches_key_slot_check check (key_slot in (1, 2));

update public.ai_grammar_runs set key_slot = 2 where api_key = 'uir' and key_slot <> 2;
update public.ai_grammar_batches b set key_slot = 2
 where key_slot <> 2 and exists (select 1 from public.ai_grammar_runs r where r.batch_id = b.id and r.api_key = 'uir');

create index if not exists ai_grammar_runs_key_slot_created_idx on public.ai_grammar_runs (key_slot, created_at);

-- =====================================================================================================================
-- 3. Helpers (SECURITY INVOKER; service role only)
-- =====================================================================================================================
-- Month spend per slot for [p_from, p_to): reserved estimates (pending) and final costs both live in cost_usd.
create or replace function public.ai_grammar_slot_spend(p_from timestamptz, p_to timestamptz)
returns table (slot smallint, spend_usd numeric)
language sql
stable
set search_path = public
as $fn$
  select r.key_slot, coalesce(sum(r.cost_usd), 0)
    from public.ai_grammar_runs r
   where r.created_at >= p_from and r.created_at < p_to
   group by r.key_slot
$fn$;
revoke execute on function public.ai_grammar_slot_spend(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.ai_grammar_slot_spend(timestamptz, timestamptz) to service_role;

-- The first slot in p_slots (caller's preference order) that is enabled, not exhausted this PHT month and whose month spend
-- plus p_est stays within its cap; NULL when none. Callers hold the budget-row lock, so the spend read cannot race a reservation.
create or replace function public.ai_grammar_pick_slot(p_slots smallint[], p_est numeric)
returns smallint
language plpgsql
set search_path = public
as $fn$
declare
  v_from  timestamptz;
  v_to    timestamptz;
  v_today date := (now() at time zone 'Asia/Manila')::date;
  v_s     smallint;
  v_row   public.ai_grammar_key_slots;
  v_spend numeric;
begin
  select month_from, month_to into v_from, v_to from public.ai_grammar_pht_month_bounds();
  foreach v_s in array coalesce(p_slots, '{}'::smallint[]) loop
    select * into v_row from public.ai_grammar_key_slots where slot = v_s;
    continue when not found or not v_row.enabled;
    continue when v_row.exhausted_at is not null and coalesce(v_row.month_resets_on > v_today, true);
    select coalesce(sum(cost_usd), 0) into v_spend
      from public.ai_grammar_runs where key_slot = v_s and created_at >= v_from and created_at < v_to;
    if v_spend + p_est <= v_row.cap_usd then return v_s; end if;
  end loop;
  return null;
end
$fn$;
revoke execute on function public.ai_grammar_pick_slot(smallint[], numeric) from public, anon, authenticated;
grant execute on function public.ai_grammar_pick_slot(smallint[], numeric) to service_role;

-- =====================================================================================================================
-- 4. Slotted reservations
-- =====================================================================================================================
-- Same contract as ai_grammar_reserve plus p_slots (preference order) and a key_slot column on every admitted row.
-- p_partial=false: all items go on ONE slot (the first that fits the total). p_partial=true (the overnight batch, one
-- Anthropic batch = one key): the first slot with any room, then oldest-first while the slot's cap and the app-wide cap allow.
create or replace function public.ai_grammar_reserve_slotted(
  p_stage text, p_actor uuid, p_items jsonb, p_slots smallint[], p_partial boolean default false)
returns table (idx int, run_id uuid, key_slot smallint)
language plpgsql
set search_path = public
as $fn$
declare
  v_item    jsonb;
  v_i       int := 0;
  v_est     numeric;
  v_total   numeric := 0;
  v_slot    smallint;
  v_running numeric := 0;
  v_from    timestamptz;
  v_to      timestamptz;
  v_spend   numeric;
  v_cap     numeric;
  v_row     record;
begin
  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'ai_grammar_reserve_slotted: items must be an array' using errcode = '22023';
  end if;
  if p_slots is null or cardinality(p_slots) = 0 or exists (select 1 from unnest(p_slots) s where s not in (1, 2)) then
    raise exception 'ai_grammar_reserve_slotted: slots must be a non-empty list of 1 and 2' using errcode = '22023';
  end if;
  -- The same lock ai_grammar_reserve takes first: every reservation, slotted or not, is serialised on it.
  perform 1 from public.ai_grammar_budget b where b.id = true for update;

  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item -> 'estimated_cost_usd') is distinct from 'number' or (v_item ->> 'estimated_cost_usd')::numeric < 0 then
      raise exception 'ai_grammar_reserve_slotted: item % has no valid estimated_cost_usd', v_i using errcode = '22023';
    end if;
    v_total := v_total + (v_item ->> 'estimated_cost_usd')::numeric;
    v_i := v_i + 1;
  end loop;
  v_i := 0;

  if not p_partial then
    v_slot := public.ai_grammar_pick_slot(p_slots, v_total);
    if v_slot is null then return; end if;  -- no slot has room: nothing reserved (the caller reads this as paused)
    for v_row in select q.idx as qidx, q.run_id as qrun from public.ai_grammar_reserve(p_stage, p_actor, p_items, false) q loop
      update public.ai_grammar_runs set key_slot = v_slot where id = v_row.qrun;
      idx := v_row.qidx; run_id := v_row.qrun; key_slot := v_slot; return next;
    end loop;
    return;
  end if;

  -- A slot that cannot admit even the cheapest item is skipped (a nearly spent slot must not hide a slot with room).
  declare
    v_try smallint;
    v_min numeric;
    v_any boolean;
  begin
    select min((value ->> 'estimated_cost_usd')::numeric) into v_min from jsonb_array_elements(p_items);
    if v_min is null then return; end if;
    foreach v_try in array p_slots loop
      v_slot := public.ai_grammar_pick_slot(array[v_try]::smallint[], v_min);
      continue when v_slot is null;
      select cap_usd into v_cap from public.ai_grammar_key_slots where slot = v_slot;
      select month_from, month_to into v_from, v_to from public.ai_grammar_pht_month_bounds();
      select coalesce(sum(cost_usd), 0) into v_spend
        from public.ai_grammar_runs r where r.key_slot = v_slot and r.created_at >= v_from and r.created_at < v_to;
      v_i := 0;
      v_running := 0;
      v_any := false;
      for v_item in select value from jsonb_array_elements(p_items) loop
        v_est := (v_item ->> 'estimated_cost_usd')::numeric;
        if v_spend + v_running + v_est <= v_cap then
          for v_row in select q.run_id as qrun from public.ai_grammar_reserve(p_stage, p_actor, jsonb_build_array(v_item), false) q loop
            update public.ai_grammar_runs set key_slot = v_slot where id = v_row.qrun;
            idx := v_i; run_id := v_row.qrun; key_slot := v_slot; return next;
            v_running := v_running + v_est;
            v_any := true;
          end loop;
        end if;
        v_i := v_i + 1;
      end loop;
      if v_any then return; end if;
    end loop;
  end;
  return;
end
$fn$;
revoke execute on function public.ai_grammar_reserve_slotted(text, uuid, jsonb, smallint[], boolean) from public, anon, authenticated;
grant execute on function public.ai_grammar_reserve_slotted(text, uuid, jsonb, smallint[], boolean) to service_role;

-- A live reviewer's primary reservation (see ai_grammar_reserve_review) on a slot. The in-flight and already-checked
-- answers keep their precedence: the existing function runs first; when it reserved a run but no slot has room, that run
-- (created in THIS transaction) is deleted and the answer becomes 'paused'.
create or replace function public.ai_grammar_reserve_review_slotted(
  p_actor uuid, p_item jsonb, p_slots smallint[], p_inflight_seconds int default 90)
returns table (status text, run_id uuid, key_slot smallint)
language plpgsql
set search_path = public
as $fn$
declare
  v_slot smallint;
  v_row  record;
begin
  if p_slots is null or cardinality(p_slots) = 0 or exists (select 1 from unnest(p_slots) s where s not in (1, 2)) then
    raise exception 'ai_grammar_reserve_review_slotted: slots must be a non-empty list of 1 and 2' using errcode = '22023';
  end if;
  if jsonb_typeof(p_item -> 'estimated_cost_usd') is distinct from 'number' or (p_item ->> 'estimated_cost_usd')::numeric < 0 then
    raise exception 'ai_grammar_reserve_review_slotted: item has no valid estimated_cost_usd' using errcode = '22023';
  end if;
  perform 1 from public.ai_grammar_budget b where b.id = true for update;
  v_slot := public.ai_grammar_pick_slot(p_slots, (p_item ->> 'estimated_cost_usd')::numeric);

  for v_row in select q.status as qstatus, q.run_id as qrun from public.ai_grammar_reserve_review(p_actor, p_item, p_inflight_seconds) q loop
    if v_row.qstatus = 'reserved' and v_slot is null then
      delete from public.ai_grammar_runs where id = v_row.qrun;
      status := 'paused'; run_id := null; key_slot := null; return next;
    elsif v_row.qstatus = 'reserved' then
      update public.ai_grammar_runs set key_slot = v_slot where id = v_row.qrun;
      status := 'reserved'; run_id := v_row.qrun; key_slot := v_slot; return next;
    else
      status := v_row.qstatus; run_id := v_row.qrun; key_slot := null; return next;
    end if;
  end loop;
  return;
end
$fn$;
revoke execute on function public.ai_grammar_reserve_review_slotted(uuid, jsonb, smallint[], int) from public, anon, authenticated;
grant execute on function public.ai_grammar_reserve_review_slotted(uuid, jsonb, smallint[], int) to service_role;

-- Failover: move a still-pending run to p_to when that slot has room for the run's reserved cost. True when moved.
-- api_key is kept in step ('main' = slot 1, 'uir' = slot 2) so the per-key metrics keep working.
create or replace function public.ai_grammar_move_run_slot(p_run uuid, p_to smallint)
returns boolean
language plpgsql
set search_path = public
as $fn$
declare
  v_run public.ai_grammar_runs;
begin
  if p_to not in (1, 2) then
    raise exception 'ai_grammar_move_run_slot: slot must be 1 or 2' using errcode = '22023';
  end if;
  perform 1 from public.ai_grammar_budget b where b.id = true for update;
  select * into v_run from public.ai_grammar_runs where id = p_run and outcome = 'pending';
  if not found or v_run.key_slot = p_to then return false; end if;
  -- the run's own estimate is already counted on its current slot; room on the target means spend + estimate <= cap
  if public.ai_grammar_pick_slot(array[p_to]::smallint[], coalesce(v_run.cost_usd, 0)) is null then return false; end if;
  update public.ai_grammar_runs
     set key_slot = p_to, api_key = case p_to when 1 then 'main' else 'uir' end
   where id = p_run;
  return true;
end
$fn$;
revoke execute on function public.ai_grammar_move_run_slot(uuid, smallint) from public, anon, authenticated;
grant execute on function public.ai_grammar_move_run_slot(uuid, smallint) to service_role;

-- Marks a slot exhausted until the 1st of next month (PHT). True only for the call that newly marked it: the caller
-- sends the admin notice on true, so a burst of failing calls notifies once.
create or replace function public.ai_grammar_key_slot_mark_exhausted(p_slot smallint, p_reason text)
returns boolean
language plpgsql
set search_path = public
as $fn$
declare
  v_today date := (now() at time zone 'Asia/Manila')::date;
  v_resets date;
  v_n int;
begin
  if p_reason not in ('credit_exhausted', 'auth', 'billing_denied', 'manual') then
    raise exception 'ai_grammar_key_slot_mark_exhausted: unknown reason' using errcode = '22023';
  end if;
  select (month_to at time zone 'Asia/Manila')::date into v_resets from public.ai_grammar_pht_month_bounds();
  update public.ai_grammar_key_slots
     set exhausted_at = now(), exhausted_reason = p_reason, month_resets_on = v_resets, updated_at = now()
   where slot = p_slot
     and (exhausted_at is null or coalesce(month_resets_on <= v_today, false));
  get diagnostics v_n = row_count;
  return v_n > 0;
end
$fn$;
revoke execute on function public.ai_grammar_key_slot_mark_exhausted(smallint, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_key_slot_mark_exhausted(smallint, text) to service_role;

-- =====================================================================================================================
-- 5. Admin notice
-- =====================================================================================================================
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'ai_grammar.key_exhausted', 'AI grammar: an API account ran out of credit',
   'One of the two Anthropic accounts used by the AI check hit its monthly limit or was refused by Anthropic, so the AI check switched to the other account. When both are unavailable the AI check pauses.',
   'AI Grammar', 'high', true, true, array['in_app','email'], true, '[{"t":"owner"}]'::jsonb, true, '2026-11-12')
on conflict (source, key) do nothing;
