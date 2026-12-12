-- Proof for supabase/migrations/20261119100200_ai_grammar_key_slots.sql (plan Task 17: two Anthropic API keys, per-key monthly cap,
-- automatic switch). Run by `supabase test db`; everything rolls back, synthetic rows only.
--
-- Under test
--   ai_grammar_key_slots : admin tier reads, no session role writes, anon has nothing, the seed is "Account 1" / "Account 2" at $200.
--   RPC EXECUTE          : service_role only (PUBLIC, anon and authenticated denied).
--   ai_grammar_reserve_slotted        : slot 1 under cap -> 1; slot 1 at +$0.20 over its cap -> 2; both capped -> nothing reserved;
--                                       a disabled / exhausted slot is skipped; a batch (partial) admits oldest-first up to the slot cap.
--   ai_grammar_reserve_review_slotted : reserves on a slot; nothing fits -> paused and the provisional run is gone.
--   ai_grammar_key_slot_mark_exhausted: true only for the call that newly marks it; resets on the 1st of next PHT month.
--   ai_grammar_move_run_slot          : failover moves a pending run (and api_key) when the target has room.
begin;
create extension if not exists pgtap with schema extensions;
select plan(35);

insert into auth.users (id, email, aud, role) values
  ('a1700000-0000-4000-8000-000000000001', 'pgtap-slots-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1700000-0000-4000-8000-000000000002', 'pgtap-slots-sa@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a1700000-0000-4000-8000-000000000001';
update public.profiles set roles = array['sa'],    status = 'active' where id = 'a1700000-0000-4000-8000-000000000002';

-- Room for everything at the app-wide level; the per-slot caps are what these cases exercise.
update public.ai_grammar_budget set cap_usd = 100000 where id = true;

-- ===== the table ============================================================================================================
select is((select string_agg(slot || ':' || label || ':' || cap_usd || ':' || enabled, ',' order by slot) from public.ai_grammar_key_slots),
           '1:Account 1:200.00:true,2:Account 2:200.00:true', 'seeded: Account 1 / Account 2, $200 each, enabled');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'ai_grammar_key_slots'), 1, 'exactly one policy (admin read)');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1700000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select count(*)::int from public.ai_grammar_key_slots), 2, 'admin tier reads both slots');
select throws_ok($$insert into public.ai_grammar_key_slots (slot, label) values (1, 'x')$$, '42501', null, 'admin session cannot insert');
select throws_ok($$update public.ai_grammar_key_slots set cap_usd = 1$$, '42501', null, 'admin session cannot update');
select throws_ok($$delete from public.ai_grammar_key_slots$$, '42501', null, 'admin session cannot delete');

select set_config('request.jwt.claims', '{"sub":"a1700000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select count(*)::int from public.ai_grammar_key_slots), 0, 'a non-admin session reads nothing');

set local role anon;
select throws_ok($$select 1 from public.ai_grammar_key_slots$$, '42501', null, 'anon has no privilege on the table');
reset role;

select is((select bool_or(has_function_privilege(r, f, 'execute'))
             from unnest(array[
               'public.ai_grammar_slot_spend(timestamptz, timestamptz)',
               'public.ai_grammar_pick_slot(smallint[], numeric)',
               'public.ai_grammar_reserve_slotted(text, uuid, jsonb, smallint[], boolean)',
               'public.ai_grammar_reserve_review_slotted(uuid, jsonb, smallint[], int)',
               'public.ai_grammar_move_run_slot(uuid, smallint)',
               'public.ai_grammar_key_slot_mark_exhausted(smallint, text)']) f,
                  unnest(array['anon', 'authenticated', 'public']) r),
           false, 'no RPC is executable by anon, authenticated or PUBLIC');
select is((select bool_and(has_function_privilege('service_role', f, 'execute'))
             from unnest(array[
               'public.ai_grammar_slot_spend(timestamptz, timestamptz)',
               'public.ai_grammar_pick_slot(smallint[], numeric)',
               'public.ai_grammar_reserve_slotted(text, uuid, jsonb, smallint[], boolean)',
               'public.ai_grammar_reserve_review_slotted(uuid, jsonb, smallint[], int)',
               'public.ai_grammar_move_run_slot(uuid, smallint)',
               'public.ai_grammar_key_slot_mark_exhausted(smallint, text)']) f),
           true, 'service_role can execute every RPC');

-- ===== reservations =========================================================================================================
-- Caps are set relative to what the stack already holds this month, so existing rows cannot change the outcome.
create temp table _spend on commit drop as
  select s.slot, coalesce((select sum(r.cost_usd) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                            where r.key_slot = s.slot and r.created_at >= b.month_from and r.created_at < b.month_to), 0) as spent
    from public.ai_grammar_key_slots s;
update public.ai_grammar_key_slots k set cap_usd = (select spent from _spend where slot = k.slot) + 200;

create function pg_temp.item(p_cost numeric) returns jsonb language sql as $$
  select jsonb_build_object('kind', 'uir', 'model', 'pgtap-model', 'field_count', 1, 'estimated_cost_usd', p_cost, 'sent_texts', '{}'::jsonb)
$$;

select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.20)), array[1, 2]::smallint[])), 1::smallint,
          'slot 1 under its cap -> slot 1');
select is((select count(*)::int from public.ai_grammar_runs where model = 'pgtap-model' and key_slot = 1 and outcome = 'pending'), 1, 'the run is stamped with key_slot 1');

-- Put slot 1 at $199.90 of its $200: a $0.20 estimate no longer fits there.
update public.ai_grammar_key_slots k set cap_usd = (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                                                      where r.key_slot = 1 and r.created_at >= b.month_from and r.created_at < b.month_to) + 0.10
 where slot = 1;
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.20)), array[1, 2]::smallint[])), 2::smallint,
          'slot 1 is $0.10 from its cap and the estimate is $0.20 -> slot 2');
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.10)), array[1, 2]::smallint[])), 1::smallint,
          'an estimate that still fits (exactly at the cap) stays on slot 1');

-- Both capped: nothing is reserved.
update public.ai_grammar_key_slots k set cap_usd = (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                                                      where r.key_slot = k.slot and r.created_at >= b.month_from and r.created_at < b.month_to);
select is((select count(*)::int from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.01)), array[1, 2]::smallint[])), 0,
          'both slots at their cap -> nothing reserved');
select is((select count(*)::int from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.01)), array[2]::smallint[])), 0,
          'only slot 2 offered and it is capped -> nothing reserved');

-- Slot 2 only (slot 1 not offered, as when its key is missing) goes to slot 2.
update public.ai_grammar_key_slots k set cap_usd = (select spent from _spend where slot = k.slot) + 1000;
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.20)), array[2]::smallint[])), 2::smallint,
          'only slot 2 offered -> slot 2');

-- Disabled and exhausted slots are skipped.
update public.ai_grammar_key_slots set enabled = false where slot = 1;
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.20)), array[1, 2]::smallint[])), 2::smallint, 'a disabled slot is skipped');
update public.ai_grammar_key_slots set enabled = true where slot = 1;

select is(public.ai_grammar_key_slot_mark_exhausted(1::smallint, 'credit_exhausted'), true, 'first mark returns true (the caller notifies)');
select is(public.ai_grammar_key_slot_mark_exhausted(1::smallint, 'credit_exhausted'), false, 'a second mark in the same month returns false (no second notice)');
select is((select month_resets_on from public.ai_grammar_key_slots where slot = 1),
          (date_trunc('month', now() at time zone 'Asia/Manila') + interval '1 month')::date, 'it resets on the 1st of next PHT month');
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.20)), array[1, 2]::smallint[])), 2::smallint, 'an exhausted slot is skipped');
-- Month rollover: once month_resets_on is not in the future the slot is usable again, and can be marked again.
update public.ai_grammar_key_slots set month_resets_on = (now() at time zone 'Asia/Manila')::date where slot = 1;
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.20)), array[1, 2]::smallint[])), 1::smallint, 'a new month clears the exhaustion');
select is(public.ai_grammar_key_slot_mark_exhausted(1::smallint, 'auth'), true, 'after a rollover the slot can be marked exhausted again');
update public.ai_grammar_key_slots set exhausted_at = null, exhausted_reason = null, month_resets_on = null where slot = 1;

-- Batch (partial): room for two $0.20 items on slot 1, the third is skipped.
update public.ai_grammar_key_slots k set cap_usd = (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                                                      where r.key_slot = 1 and r.created_at >= b.month_from and r.created_at < b.month_to) + 0.50
 where slot = 1;
select is((select string_agg(idx || ':' || key_slot, ',' order by idx)
             from public.ai_grammar_reserve_slotted('review', null,
               jsonb_build_array(pg_temp.item(0.20), pg_temp.item(0.20), pg_temp.item(0.20)), array[1, 2]::smallint[], true)),
          '0:1,1:1', 'a batch admits oldest-first while the slot cap allows (third item skipped)');

-- Batch (partial): slot 1 has less room than any item, slot 2 has plenty -> the batch goes on slot 2 (not an empty result).
update public.ai_grammar_key_slots k set cap_usd = (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                                                      where r.key_slot = 1 and r.created_at >= b.month_from and r.created_at < b.month_to) + 0.10
 where slot = 1;
update public.ai_grammar_key_slots set cap_usd = cap_usd + 5000 where slot = 2;
select is((select string_agg(idx || ':' || key_slot, ',' order by idx)
             from public.ai_grammar_reserve_slotted('review', null,
               jsonb_build_array(pg_temp.item(0.20), pg_temp.item(0.20)), array[1, 2]::smallint[], true)),
          '0:2,1:2', 'a batch skips a slot with less room than any item and uses the next slot');

-- ===== live review wrapper ==================================================================================================
update public.ai_grammar_key_slots k set cap_usd = (select spent from _spend where slot = k.slot) + 5000;
select is((select status || ':' || key_slot from public.ai_grammar_reserve_review_slotted(
             'a1700000-0000-4000-8000-000000000001', pg_temp.item(0.20) || '{"report_id":"c0000000-0000-4000-8000-000000000071","sent_texts":{"a":"hello"}}'::jsonb, array[1, 2]::smallint[])),
          'reserved:1', 'review wrapper reserves on slot 1');
select is((select status from public.ai_grammar_reserve_review_slotted(
             'a1700000-0000-4000-8000-000000000001', pg_temp.item(0.20) || '{"report_id":"c0000000-0000-4000-8000-000000000071","sent_texts":{"a":"hello"}}'::jsonb, array[1, 2]::smallint[])),
          'in_flight', 'the in-flight answer keeps its precedence');

update public.ai_grammar_key_slots k set cap_usd = (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                                                      where r.key_slot = k.slot and r.created_at >= b.month_from and r.created_at < b.month_to);
create temp table _before on commit drop as select count(*)::int as n from public.ai_grammar_runs;
select is((select status || ':' || coalesce(key_slot::text, 'null') from public.ai_grammar_reserve_review_slotted(
             'a1700000-0000-4000-8000-000000000001', pg_temp.item(0.20) || '{"report_id":"c0000000-0000-4000-8000-000000000072","sent_texts":{"a":"other"}}'::jsonb, array[1, 2]::smallint[])),
          'paused:null', 'no slot has room -> paused');
select is((select count(*)::int from public.ai_grammar_runs), (select n from _before), 'the provisional run of a paused answer is removed');

-- ===== failover =============================================================================================================
update public.ai_grammar_key_slots k set cap_usd = (select spent from _spend where slot = k.slot) + 9000;
create temp table _moved on commit drop as
  select run_id from public.ai_grammar_reserve_slotted('review', null, jsonb_build_array(pg_temp.item(0.30)), array[1]::smallint[]);
select is((select key_slot from public.ai_grammar_runs where id = (select run_id from _moved)), 1::smallint, 'fixture run starts on slot 1');
select is(public.ai_grammar_move_run_slot((select run_id from _moved), 2::smallint), true, 'a pending run moves to slot 2 when it has room');
select is((select key_slot || ':' || api_key from public.ai_grammar_runs where id = (select run_id from _moved)), '2:uir', 'key_slot and api_key follow the move');
select is(public.ai_grammar_move_run_slot((select run_id from _moved), 2::smallint), false, 'moving to the slot it is already on does nothing');
update public.ai_grammar_key_slots k set cap_usd = (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
                                                      where r.key_slot = 1 and r.created_at >= b.month_from and r.created_at < b.month_to)
 where slot = 1;
select is(public.ai_grammar_move_run_slot((select run_id from _moved), 1::smallint), false, 'no move to a slot without room');

select * from finish();
rollback;
