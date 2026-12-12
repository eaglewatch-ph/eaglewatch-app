-- Proof for public.mcdo_unlink_store(p_detachment_id, p_client_id, p_store_id default null, p_expected_updated_at default null, p_restore_recon default null) (issue #1984; migration 20261124100000;
-- the 4th parameter, the undo guard, and the DROP of the 3-argument form: 20261216120000; the 5th parameter and the DROP of the 4-argument form: 20261226100000, whose restore is proved in mcdo_link_store.test.sql),
-- executed as the real service_role on the replayed schema. Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Under test: ONE transaction doing unlink + Eaglewatch-flag clear + matching store_code clear, in pair mode (store given) and detachment
-- mode (store null). Returns jsonb {status: ok | not_mcdo | not_linked, store_id, store_code}. The cross-session lock behaviour is
-- documented in the function comment (store row locked before the detachments row, linkOne order) and proved by scripts/sql-arms/20261124100000-mcdo-unlink-race.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

-- ---- fixtures, as the privileged connection --------------------------------------------------------------------------------
insert into public.clients (id, name) values
  ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP Unlink McDo'),
  ('c6c6c6c6-0000-4000-8000-000000000002', 'pgTAP Unlink Other');
insert into public.detachments (id, name, area, city, client_id, start_date, store_code) values
  ('d6d6d6d6-0000-4000-8000-000000000001', 'pgTAP Unlink A',     'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'UL001'),
  ('d6d6d6d6-0000-4000-8000-000000000002', 'pgTAP Unlink B',     'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'UL002'),
  ('d6d6d6d6-0000-4000-8000-000000000003', 'pgTAP Unlink C',     'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'DIFFERENT'),
  ('d6d6d6d6-0000-4000-8000-000000000004', 'pgTAP Unlink D',     'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'UL004'),
  ('d6d6d6d6-0000-4000-8000-000000000005', 'pgTAP Unlink E',     'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'UL005'),
  ('d6d6d6d6-0000-4000-8000-000000000006', 'pgTAP Unlink Other', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000002', '2025-01-01', 'UL006'),
  ('d6d6d6d6-0000-4000-8000-000000000007', 'pgTAP Unlink None',  'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'UL007'),
  ('d6d6d6d6-0000-4000-8000-000000000008', 'pgTAP Unlink Guard', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'UL009');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('51515151-0000-4000-8000-000000000001', 'UL001', 'pgTAP Unlink Store A', 'd6d6d6d6-0000-4000-8000-000000000001', 'Eaglewatch', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000002', 'UL002', 'pgTAP Unlink Store B', 'd6d6d6d6-0000-4000-8000-000000000002', 'Other Agency', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000003', 'UL003', 'pgTAP Unlink Store C', 'd6d6d6d6-0000-4000-8000-000000000003', 'Eaglewatch', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000004', 'UL004', 'pgTAP Unlink Store D', 'd6d6d6d6-0000-4000-8000-000000000004', 'Eaglewatch', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000005', 'UL005', 'pgTAP Unlink Store E', 'd6d6d6d6-0000-4000-8000-000000000005', null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000006', 'UL006', 'pgTAP Unlink Store Other', 'd6d6d6d6-0000-4000-8000-000000000006', 'Eaglewatch', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000008', 'UL008', 'pgTAP Unlink Store Free', null, null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000009', 'UL009', 'pgTAP Unlink Store Guard', 'd6d6d6d6-0000-4000-8000-000000000008', 'Eaglewatch', '2020-01-01');

-- Spec D18 (20261127100000): the store-code sync triggers now give every linked fixture detachment its store's code, so the one state this file needs
-- (case 3: a linked detachment whose copy DIFFERS from the store's code) is seeded with the derive trigger and the store-side UPDATE trigger off.
-- The deferred store-group constraint triggers are flushed first (ALTER TABLE refuses while they have pending events).
set constraints all immediate;
set constraints all deferred;
alter table public.mcdo_stores disable trigger mcdo_stores_sync_code_upd;
alter table public.detachments disable trigger detachments_derive_store_code_upd;
update public.detachments set store_code = 'DIFFERENT' where id = 'd6d6d6d6-0000-4000-8000-000000000003';
alter table public.mcdo_stores enable trigger mcdo_stores_sync_code_upd;
alter table public.detachments enable trigger detachments_derive_store_code_upd;

-- ---- shape and grants ------------------------------------------------------------------------------------------------------
select has_function('public', 'mcdo_unlink_store', array['uuid', 'uuid', 'uuid', 'timestamp with time zone', 'jsonb'], 'the atomic unlink function exists (5 arguments: the undo guard and p_restore_recon)');
select hasnt_function('public', 'mcdo_unlink_store', array['uuid', 'uuid', 'uuid', 'timestamp with time zone'], 'the 4-argument overload is gone (it would make 4-argument calls ambiguous)');
select hasnt_function('public', 'mcdo_unlink_store', array['uuid', 'uuid', 'uuid'], 'the 3-argument overload is gone (it would make 3-argument calls ambiguous)');
select ok((select not prosecdef and proconfig @> array['search_path=public, pg_temp'] from pg_proc
            where oid = 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure), 'SECURITY INVOKER with a pinned search_path');
select ok(not has_function_privilege('anon', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'EXECUTE'), 'EXECUTE: anon and authenticated no, service_role yes');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure and a.grantee = 0), 'PUBLIC holds no EXECUTE');

set local role anon;
select throws_ok($$ select public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000001', 'c6c6c6c6-0000-4000-8000-000000000001') $$, '42501', null, 'anon cannot call it');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000001', 'c6c6c6c6-0000-4000-8000-000000000001') $$, '42501', null, 'authenticated cannot call it');
reset role;

-- ---- behaviour, as service_role --------------------------------------------------------------------------------------------
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- 1. pair mode success (A): link cleared, Eaglewatch flag cleared, matching code cleared, updated_at moved
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000001', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'store_id', '51515151-0000-4000-8000-000000000001', 'store_code', 'UL001'), 'pair mode: ok, with the store id and code');
select is((select detachment_id from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000001'), null, 'pair mode: the store is unlinked');
select is((select agency from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000001'), null, 'pair mode: the Eaglewatch flag is cleared');
select ok((select updated_at > '2020-01-01' from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000001'), 'pair mode: updated_at moved');
select is((select store_code from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000001'), null, 'pair mode: the matching detachment store_code is cleared');

-- 2. a non-Eaglewatch agency is kept (B)
select is((public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000002', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000002'))->>'status', 'ok', 'other agency: unlinked');
select is((select agency from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000002'), 'Other Agency', 'other agency: a manually set agency is kept');
select is((select detachment_id from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000002'), null, 'other agency: the store is unlinked');
select is((select store_code from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000002'), null, 'other agency: the matching store_code is still cleared');

-- 3. a detachment store_code that differs from the store's code is kept (C: det code DIFFERENT, store UL003)
select is((public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000003', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000003'))->>'status', 'ok', 'different code: unlinked');
select is((select store_code from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000003'), 'DIFFERENT', 'different code: the detachment keeps its own store_code');
select is((select agency from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000003'), null, 'different code: the Eaglewatch flag is still cleared');

-- 4. pair mismatch changes nothing: store D is linked to detachment D, asked as (detachment E, store D); and an unlinked store
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000005', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000004'),
  jsonb_build_object('status', 'not_linked'), 'pair mismatch: not_linked');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000004', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000008'),
  jsonb_build_object('status', 'not_linked'), 'a store that is not linked to anyone: not_linked');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000004', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-0000000000ff'),
  jsonb_build_object('status', 'not_linked'), 'an unknown store id: not_linked');
select ok((select detachment_id = 'd6d6d6d6-0000-4000-8000-000000000004' and agency = 'Eaglewatch' and updated_at = '2020-01-01' from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000004')
  and (select store_code = 'UL004' from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000004'), 'pair mismatch: link, flag, updated_at and code all untouched');

-- 5. non-McDo detachment changes nothing (and an unknown detachment)
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000006', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000006'),
  jsonb_build_object('status', 'not_mcdo'), 'a detachment of another client: not_mcdo');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-0000000000ff', 'c6c6c6c6-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'not_mcdo'), 'an unknown detachment: not_mcdo');
select ok((select detachment_id = 'd6d6d6d6-0000-4000-8000-000000000006' and agency = 'Eaglewatch' from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000006')
  and (select store_code = 'UL006' from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000006'), 'not_mcdo: nothing changed');

-- 6. detachment mode: success (D) and nothing linked (None)
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000004', 'c6c6c6c6-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'store_id', '51515151-0000-4000-8000-000000000004', 'store_code', 'UL004'), 'detachment mode: unlinks the linked store');
select ok((select detachment_id is null and agency is null from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000004')
  and (select store_code is null from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000004'), 'detachment mode: link, flag and code cleared');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000007', 'c6c6c6c6-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'not_linked'), 'detachment mode, nothing linked: not_linked');
select is((select store_code from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000007'), 'UL007', 'detachment mode, nothing linked: the detachment is untouched');

-- 7. a repeat call is a no-op refusal (A is already unlinked), and detachment mode keeps a null agency null (E)
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000001', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'not_linked'), 'a repeat unlink: not_linked');
select is((public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000005', 'c6c6c6c6-0000-4000-8000-000000000001'))->>'status', 'ok', 'a store with no agency: unlinked');
select is((select agency from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000005'), null, 'a store with no agency: agency stays null');

-- 8. the undo guard (p_expected_updated_at, pair mode only): Guard store is linked with updated_at 2020-01-01 (the token a link would have returned)
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000008', 'c6c6c6c6-0000-4000-8000-000000000001', null, '2020-01-01'),
  jsonb_build_object('status', 'bad_input'), 'a token without a store (detachment mode): bad_input');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000008', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000009', '2019-12-31'),
  jsonb_build_object('status', 'changed'), 'a stale token (the row was written since the link): changed');
select ok((select detachment_id = 'd6d6d6d6-0000-4000-8000-000000000008' and agency = 'Eaglewatch' and updated_at = '2020-01-01' from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000009')
  and (select store_code = 'UL009' from public.detachments where id = 'd6d6d6d6-0000-4000-8000-000000000008'), 'bad_input and changed write nothing: link, flag, updated_at and code untouched');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000008', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000009', '2020-01-01'),
  jsonb_build_object('status', 'ok', 'store_id', '51515151-0000-4000-8000-000000000009', 'store_code', 'UL009'), 'the matching token: unlinks as without one');
select is(public.mcdo_unlink_store('d6d6d6d6-0000-4000-8000-000000000008', 'c6c6c6c6-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000009', '2020-01-01'),
  jsonb_build_object('status', 'not_linked'), 'a token on a pair that is no longer linked: not_linked, not changed');

reset role;
select * from finish();
rollback;
