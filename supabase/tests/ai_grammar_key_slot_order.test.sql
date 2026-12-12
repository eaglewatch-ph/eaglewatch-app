-- Proof for supabase/migrations/20261204100000_ai_grammar_key_slot_order.sql (the admin-chosen "use first" order of the two AI
-- accounts). Run by `supabase test db`; everything rolls back, synthetic rows only.
--
-- Under test
--   priority column    : backfilled slot -> priority (today's order: slot 1 first); 1 or 2 only; unique.
--   RLS / grants       : admin tier reads it, no session role writes it, anon has nothing.
--   ai_grammar_set_first_slot : swaps both rows in one statement (the deferrable unique constraint), reports whether the order
--                        changed, stamps updated_by, rejects an unknown slot; service_role only (PUBLIC, anon, authenticated denied).
--   reservation        : the order the app reads is what ai_grammar_reserve_slotted honours (slot 2 first -> a run lands on slot 2).
begin;
create extension if not exists pgtap with schema extensions;
select plan(22);

insert into auth.users (id, email, aud, role) values
  ('a1710000-0000-4000-8000-000000000001', 'pgtap-order-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1710000-0000-4000-8000-000000000002', 'pgtap-order-sa@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a1710000-0000-4000-8000-000000000001';
update public.profiles set roles = array['sa'],    status = 'active' where id = 'a1710000-0000-4000-8000-000000000002';
update public.ai_grammar_budget set cap_usd = 100000 where id = true;

-- ===== the column ===========================================================================================================
select is((select string_agg(slot || ':' || priority, ',' order by slot) from public.ai_grammar_key_slots), '1:1,2:2',
          'backfilled slot -> priority: slot 1 first, as before this migration');
select is((select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'ai_grammar_key_slots' and column_name = 'priority'),
          'NO', 'priority is NOT NULL');
select throws_ok($$update public.ai_grammar_key_slots set priority = 3 where slot = 1$$, '23514', null, 'priority 3 is rejected (check)');
select throws_ok($$update public.ai_grammar_key_slots set priority = 0 where slot = 2$$, '23514', null, 'priority 0 is rejected (check)');
select throws_ok($$update public.ai_grammar_key_slots set priority = null where slot = 1$$, '23502', null, 'priority NULL is rejected');
select throws_ok($$update public.ai_grammar_key_slots set priority = 1 where slot = 2$$, '23505', null, 'two accounts cannot both be first (unique)');
select is((select string_agg(slot || ':' || priority, ',' order by slot) from public.ai_grammar_key_slots), '1:1,2:2', 'rejected writes changed nothing');

-- ===== the account names stay distinct (unique index on the normalised label) ============================================================
select throws_ok($$update public.ai_grammar_key_slots set label = ' account 1 ' where slot = 2$$, '23505', null, 'the other account''s name is refused (any case, edge spaces ignored)');
select lives_ok($$update public.ai_grammar_key_slots set label = 'Account 2 renamed' where slot = 2$$, 'a distinct name is accepted');
select is((select string_agg(label, ',' order by slot) from public.ai_grammar_key_slots), 'Account 1,Account 2 renamed', 'the rejected rename changed nothing; the accepted one stuck');

-- ===== who can read / write =================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1710000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select string_agg(slot || ':' || priority, ',' order by slot) from public.ai_grammar_key_slots), '1:1,2:2', 'admin tier reads the order');
select throws_ok($$update public.ai_grammar_key_slots set priority = 2 where slot = 1$$, '42501', null, 'admin session cannot write the order');
select set_config('request.jwt.claims', '{"sub":"a1710000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select count(*)::int from public.ai_grammar_key_slots), 0, 'a non-admin session reads nothing');
set local role anon;
select throws_ok($$select priority from public.ai_grammar_key_slots$$, '42501', null, 'anon cannot read the order');
reset role;

select is((select bool_or(has_function_privilege(r, 'public.ai_grammar_set_first_slot(smallint, uuid)', 'execute')) from unnest(array['anon', 'authenticated', 'public']) r),
          false, 'ai_grammar_set_first_slot is not executable by anon, authenticated or PUBLIC');
select is(has_function_privilege('service_role', 'public.ai_grammar_set_first_slot(smallint, uuid)', 'execute'), true, 'service_role can execute it');

-- ===== the swap =============================================================================================================
select is(public.ai_grammar_set_first_slot(2::smallint, 'a1710000-0000-4000-8000-000000000001'), true, 'making slot 2 first reports a change');
select is((select string_agg(slot || ':' || priority, ',' order by slot) from public.ai_grammar_key_slots), '1:2,2:1', 'both rows swapped in one statement');
select is((select string_agg(distinct updated_by::text, ',') from public.ai_grammar_key_slots), 'a1710000-0000-4000-8000-000000000001', 'updated_by is stamped on both rows');
select is(public.ai_grammar_set_first_slot(2::smallint, null), false, 'slot 2 is already first: nothing changes');
select throws_ok($$select public.ai_grammar_set_first_slot(3::smallint, null)$$, '22023', null, 'an unknown slot is refused');

-- ===== the reservation honours the order the app passes in ==================================================================
update public.ai_grammar_key_slots set cap_usd = 100000;
select is((select key_slot from public.ai_grammar_reserve_slotted('review', null,
             jsonb_build_array(jsonb_build_object('kind', 'uir', 'model', 'pgtap-order-model', 'field_count', 1, 'estimated_cost_usd', 0.2, 'sent_texts', '{}'::jsonb)),
             (select array_agg(slot order by priority) from public.ai_grammar_key_slots))), 2::smallint,
          'with slot 2 first, the reservation lands on slot 2');

select * from finish();
rollback;
