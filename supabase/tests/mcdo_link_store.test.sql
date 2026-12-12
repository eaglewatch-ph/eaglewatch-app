-- Proof for public.mcdo_link_store(p_detachment_id, p_client_id, p_store_id) (issue #2013; migration 20261125100000; the ok answer's prior_detachment_id and link_token: 20261216120000;
-- the franchise recon value, the ok answer's prior_recon and the 5-argument mcdo_unlink_store restore: 20261226100000), executed as the
-- real service_role on the replayed schema. Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Under test: ONE transaction doing re-verify-under-lock + move semantics + link + detachments.store_code + recon-row delete.
-- Returns jsonb {status: ok | not_mcdo | store_not_found | store_taken | detachment_taken, store_id, store_code, prior_detachment_id, link_token}. The cross-session behaviour
-- (lock order shared with mcdo_unlink_store, the #2013 interleaving) is proved by scripts/sql-arms/20261125100000-mcdo-link-race.mjs; the
-- save-then-link race behind detachment_taken (#2077, migration 20261129100000) by scripts/sql-arms/20261129100000-mcdo-link-refusal-race.mjs.
-- Block 10 below reproduces its unique violation in ONE session with a test-only BEFORE UPDATE trigger that puts another store on the target first.
begin;
create extension if not exists pgtap with schema extensions;
select plan(112);

-- ---- fixtures, as the privileged connection --------------------------------------------------------------------------------
insert into public.clients (id, name) values
  ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP Link McDo'),
  ('c7c7c7c7-0000-4000-8000-000000000002', 'pgTAP Link Other');
insert into public.detachments (id, name, area, city, client_id, start_date, store_code) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP Link A',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', null),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP Link B',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'OLDCODE'),
  ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP Link C',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'LK103'),
  ('d7d7d7d7-0000-4000-8000-000000000004', 'pgTAP Link D',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', null),
  ('d7d7d7d7-0000-4000-8000-000000000005', 'pgTAP Link E',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'LK005'),
  ('d7d7d7d7-0000-4000-8000-000000000006', 'pgTAP Link Other', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000002', '2025-01-01', null),
  ('d7d7d7d7-0000-4000-8000-000000000009', 'pgTAP Link H',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', null);
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-000000000001', 'LK001', 'pgTAP Link Store 1', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000002', 'LK002', 'pgTAP Link Store 2', null, 'Other Agency', '2020-01-01'),
  ('52525252-0000-4000-8000-000000000003', 'LK003', 'pgTAP Link Store 3', 'd7d7d7d7-0000-4000-8000-000000000003', 'Eaglewatch', '2020-01-01'),
  ('52525252-0000-4000-8000-000000000004', 'LK004', 'pgTAP Link Store 4 (C prior, manual agency)', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000005', 'LK005', 'pgTAP Link Store 5', 'd7d7d7d7-0000-4000-8000-000000000005', 'Eaglewatch', '2020-01-01'),
  ('52525252-0000-4000-8000-000000000006', 'LK006', 'pgTAP Link Store 6', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000007', 'LK007', 'pgTAP Link Store 7 (D prior, manual agency)', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000010', 'LK010', 'pgTAP Link Store 10 (first link, token round trip)', null, null, '2020-01-01');
-- D is linked to store 7, which carries a manually set agency; give it the link now (the 1:1 index allows it: store 4 is a free target)
update public.mcdo_stores set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000004', agency = 'Other Agency' where id = '52525252-0000-4000-8000-000000000007';
insert into public.mcdo_detachment_recon (detachment_id, classification) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'non_store'),
  ('d7d7d7d7-0000-4000-8000-000000000006', 'roving');

-- ---- shape and grants ------------------------------------------------------------------------------------------------------
select has_function('public', 'mcdo_link_store', array['uuid', 'uuid', 'uuid', 'boolean'], 'the atomic link function exists');
select ok((select not prosecdef and provolatile = 'v' and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc
            where oid = 'public.mcdo_link_store(uuid,uuid,uuid,boolean)'::regprocedure), 'SECURITY INVOKER, VOLATILE, search_path and lock_timeout pinned');
select ok(not has_function_privilege('anon', 'public.mcdo_link_store(uuid,uuid,uuid,boolean)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_link_store(uuid,uuid,uuid,boolean)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.mcdo_link_store(uuid,uuid,uuid,boolean)', 'EXECUTE'), 'EXECUTE: anon and authenticated no, service_role yes');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.mcdo_link_store(uuid,uuid,uuid,boolean)'::regprocedure and a.grantee = 0), 'PUBLIC holds no EXECUTE');

set local role anon;
select throws_ok($$ select public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000001') $$, '42501', null, 'anon cannot call it');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000001') $$, '42501', null, 'authenticated cannot call it');
reset role;

-- ---- behaviour, as service_role --------------------------------------------------------------------------------------------
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- 1. a plain link (A, store 1): link, Eaglewatch flag, store_code, updated_at, recon row gone
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000001') - 'link_token' - 'prior_recon',
  jsonb_build_object('status', 'ok', 'store_id', '52525252-0000-4000-8000-000000000001', 'store_code', 'LK001', 'prior_detachment_id', null), 'link: ok with the store id and code, prior_detachment_id null (this call linked it)');
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001'), 'd7d7d7d7-0000-4000-8000-000000000001'::uuid, 'link: the store is linked to the detachment');
select is((select agency from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001'), 'Eaglewatch', 'link: the agency is flipped to Eaglewatch');
select ok((select updated_at > '2020-01-01' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001'), 'link: updated_at moves');
select is((select store_code from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'), 'LK001', 'link: detachments.store_code is the store code');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001'), 0, 'link: the recon row is deleted');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000006'), 1, 'link: another detachment''s recon row is untouched');

-- 2. an existing detachment code is overwritten by the target's code (B had OLDCODE), and a manual agency on the TARGET is overwritten (store 2)
select is((public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000002', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000002'))->>'status', 'ok', 'overwrite: ok');
select is((select store_code from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000002'), 'LK002', 'overwrite: the old detachment code is replaced');
select is((select agency from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000002'), 'Eaglewatch', 'overwrite: the target''s agency becomes Eaglewatch (as before)');

-- 3. move semantics, flag case: C is linked to store 3 (Eaglewatch); link C to store 4 -> store 3 unlinked and its flag cleared
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000003', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000004') - 'link_token' - 'prior_recon',
  jsonb_build_object('status', 'ok', 'store_id', '52525252-0000-4000-8000-000000000004', 'store_code', 'LK004', 'prior_detachment_id', null), 'move: ok');
select ok((select detachment_id is null and agency is null and updated_at > '2020-01-01' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000003'),
  'move: the prior store is unlinked, its Eaglewatch flag cleared, updated_at moved');
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-000000000003' and agency = 'Eaglewatch' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000004'), 'move: the new store is linked and flagged');
select is((select store_code from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000003'), 'LK004', 'move: detachments.store_code is the new store''s code');

-- 4. move semantics, manual agency kept: D is linked to store 7 ('Other Agency'); link D to store 6
select is((public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000004', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000006'))->>'status', 'ok', 'move (manual agency): ok');
select is((select agency from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000007'), 'Other Agency', 'move (manual agency): the prior store keeps a manually set agency');
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000007'), null, 'move (manual agency): the prior store is unlinked');

-- 5. already linked to the target: ok, still linked, a repeat is idempotent
select is((public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000001'))->>'status', 'ok', 'repeat link of the same pair: ok');
-- the repeat reports the store's prior link as THIS detachment: the caller must not undo a link it did not make (the point of the key)
select is((public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000001'))->>'prior_detachment_id',
  'd7d7d7d7-0000-4000-8000-000000000001', 'repeat link of the same pair: prior_detachment_id is the detachment itself');
-- link_token is the store row's updated_at after the write (mcdo_unlink_store's p_expected_updated_at undoes only while the row still carries it)
select ok(((public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000001'))->>'link_token')::timestamptz
  = (select updated_at from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001'), 'the ok answer carries link_token = the store row''s updated_at after the write');
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001' and agency = 'Eaglewatch' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001')
  and (select store_code = 'LK001' from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'), 'repeat link: still linked, flagged, with the code');

-- 5b. link_token round trip. The token must come from the FIRST link of a store whose updated_at is still the fixture value (2020-01-01): a repeat link
-- inside this transaction cannot tell the post-write updated_at from the pre-write one (now() is the transaction start). H links store 10 for the first
-- time; the token is kept in a custom setting (the next statements read it), must equal the row's new updated_at and differ from 2020-01-01, and then
-- mcdo_unlink_store accepts exactly that token (a token carrying the pre-write value would answer 'changed' and every undo would be refused).
select set_config('pgtap.link_token', (public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000009', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000010'))->>'link_token', true);
select ok(nullif(current_setting('pgtap.link_token'), '')::timestamptz = (select updated_at from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000010')
  and nullif(current_setting('pgtap.link_token'), '')::timestamptz <> '2020-01-01', 'first link: link_token is the store row''s post-write updated_at, not the fixture value it had before');
select is((public.mcdo_unlink_store('d7d7d7d7-0000-4000-8000-000000000009', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000010', nullif(current_setting('pgtap.link_token'), '')::timestamptz))->>'status',
  'ok', 'mcdo_unlink_store accepts the link_token the link returned (the compensation round trip)');
select ok((select detachment_id is null and agency is null from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000010')
  and (select store_code is null from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000009'), 'link_token round trip: the store is unlinked, its flag and the detachment code cleared');

-- 6. store_taken: store 5 is linked to E; asking to link A to it changes nothing (A keeps store 1)
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000005'),
  jsonb_build_object('status', 'store_taken'), 'a store linked to another detachment: store_taken');
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-000000000005' and updated_at = '2020-01-01' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000005')
  and (select detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001')
  and (select store_code = 'LK001' from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'), 'store_taken: the taken store, the requester''s own link and its code are untouched');

-- 7. store_not_found: unknown id, and a null store id; nothing moves (A keeps store 1)
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-0000000000ff'),
  jsonb_build_object('status', 'store_not_found'), 'an unknown store id: store_not_found');
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000001', 'c7c7c7c7-0000-4000-8000-000000000001', null),
  jsonb_build_object('status', 'store_not_found'), 'a null store id: store_not_found');
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001' and agency = 'Eaglewatch' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000001'), 'store_not_found: the existing link is untouched (no move on a refusal)');

-- 8. not_mcdo: another client's detachment, an unknown detachment, a wrong client id; nothing written, recon row kept
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000006', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'not_mcdo'), 'a detachment of another client: not_mcdo');
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-0000000000ff', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'not_mcdo'), 'an unknown detachment: not_mcdo');
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000005', 'c7c7c7c7-0000-4000-8000-000000000002', '52525252-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'not_mcdo'), 'a different client id than the detachment''s: not_mcdo');
select ok((select detachment_id is null from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000007')
  and (select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000006') = 1, 'not_mcdo: nothing written, the recon row stays');

-- 9. final consistency: no detachment of the fixtures has a store_code without a linked store of that code, except those we never touched
select is((select count(*)::int from public.mcdo_stores s join public.detachments d on d.id = s.detachment_id
            where s.id::text like '52525252-%' and d.store_code is distinct from s.store_code), 0, 'every linked fixture pair agrees on the store code');
select is((select count(*)::int from (select detachment_id from public.mcdo_stores where detachment_id is not null group by 1 having count(*) > 1) q), 0, 'no detachment ends with two stores');
select is((select count(*)::int from public.mcdo_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000003'), 1, 'the moved detachment ends with exactly one store');

reset role;

-- 10. #2077 (D13): a unique violation of the 1:1 index mcdo_stores_detachment_id_uq inside the writes is a refusal, not a raw error. One session
-- cannot have an uncommitted writer outside its own snapshot, so a test-only BEFORE UPDATE trigger puts the racing store 9 on the target the moment
-- the link UPDATE of store 8 starts: the link's index insert then fails exactly as it does behind a real concurrent save. The sub-block rolls EVERY
-- write back, the trigger's included, so the holder read afterwards finds nobody (null / null; a NAMED holder needs two sessions: the sql-arms spec).
insert into public.detachments (id, name, area, city, client_id, start_date, store_code) values
  ('d7d7d7d7-0000-4000-8000-000000000008', 'pgTAP Link G', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', null);
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-000000000008', 'LK008', 'pgTAP Link Store 8 (the target)', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000009', 'LK009', 'pgTAP Link Store 9 (the racing holder)', null, null, '2020-01-01');
create function public.pgtap_link_race() returns trigger language plpgsql as $f$
begin
  update public.mcdo_stores set detachment_id = new.detachment_id where id = '52525252-0000-4000-8000-000000000009';
  return new;
end $f$;
create trigger pgtap_link_race before update of detachment_id on public.mcdo_stores for each row
  when (new.id = '52525252-0000-4000-8000-000000000008' and new.detachment_id is not null) execute function public.pgtap_link_race();

select ok(obj_description('public.mcdo_link_store(uuid,uuid,uuid,boolean)'::regprocedure, 'pg_proc') like '%detachment_taken%', 'the function comment documents the detachment_taken refusal');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000008', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000008'),
  jsonb_build_object('status', 'detachment_taken', 'taken_by_code', null, 'taken_by_name', null), 'a unique violation on the 1:1 index: detachment_taken (no holder left to name)');
select ok((select detachment_id is null and updated_at = '2020-01-01' and agency is null from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000008')
  and (select detachment_id is null and updated_at = '2020-01-01' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000009')
  and (select store_code is null from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000008'), 'detachment_taken: nothing written (the target, the racing store and the detachment copy are untouched)');
reset role;

-- a unique violation of ANY OTHER index is a real error: re-raised, not turned into a refusal (the trigger now duplicates store 9's code and name)
create or replace function public.pgtap_link_race() returns trigger language plpgsql as $f$
begin
  insert into public.mcdo_stores (store_code, store_name) values ('LK009', 'pgTAP Link Store 9 (the racing holder)');
  return new;
end $f$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$ select public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000008', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000008') $$,
  '23505', 'duplicate key value violates unique constraint "mcdo_stores_code_name_uq"', 'a unique violation of another index is re-raised, not answered as detachment_taken');
select ok((select detachment_id is null from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000008')
  and not exists (select 1 from public.mcdo_stores where store_code = 'LK009' and id <> '52525252-0000-4000-8000-000000000009'), 'the re-raised violation wrote nothing');
reset role;

-- the refusal path leaves the function healthy: without the test trigger the same link succeeds
drop trigger pgtap_link_race on public.mcdo_stores;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000008', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000008') - 'link_token' - 'prior_recon',
  jsonb_build_object('status', 'ok', 'store_id', '52525252-0000-4000-8000-000000000008', 'store_code', 'LK008', 'prior_detachment_id', null), 'without the racing writer the same link is ok');

reset role;

-- ===== franchise (20261226100000) ================================================================================================
-- A franchise post has a `franchise` recon row and mcdo_link_store never links it (R3-B1: answers classified, whatever p_expect_unclassified says). Linking a post with
-- another classification deletes its row, and the answer carries `prior_recon` (captured by DELETE ... RETURNING under the locks the link already holds) so the Reconcile
-- action can hand it to mcdo_unlink_store(.., p_restore_recon) when its closed-store re-check refuses the link: unlink + restore are one transaction.
-- Fixtures (privileged): a guard + employee for the UIRs, the McDo client in the sender settings, five posts and five free stores.
insert into auth.users (id, email, aud, role) values ('a7a7a7a7-0000-4000-8000-000000000001', 'pgtap-link-franchise@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.employees (id, employee_type, user_id) values ('e7e7e7e7-0000-4000-8000-000000000001', 'guard', 'a7a7a7a7-0000-4000-8000-000000000001');
update public.mcdo_form_settings set mcdo_client_id = 'c7c7c7c7-0000-4000-8000-000000000001', new_enabled_at = null;
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-00000000000a', 'pgTAP Link Fr1',  'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-00000000000b', 'pgTAP Link Fr2',  'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-00000000000c', 'pgTAP Link Fr3',  'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-00000000000d', 'pgTAP Link Fr4',  'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-00000000000e', 'pgTAP Link Unclassified', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-000000000011', 'LK011', 'pgTAP Link Store 11', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000012', 'LK012', 'pgTAP Link Store 12', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000013', 'LK013', 'pgTAP Link Store 13', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000014', 'LK014', 'pgTAP Link Store 14', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000015', 'LK015', 'pgTAP Link Store 15', null, null, '2020-01-01');
-- an approved McDo UIR on a post (the sync trigger creates its send row in `received`)
create function pg_temp.mku(n int, p_det text) returns uuid language plpgsql as $$
declare v uuid := ('b7b7b7b7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (v, 'e7e7e7e7-0000-4000-8000-000000000001', 'a7a7a7a7-0000-4000-8000-000000000001', p_det::uuid, 'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || n);
  return v;
end $$;
create function pg_temp.mkuid(n int) returns uuid language sql as $$ select ('b7b7b7b7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

-- (a) the CHECK accepts 'franchise' (23514 before this migration); (b) it is still a CHECK; (c) no session role can write the table (deny proof)
select lives_ok($$ insert into public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at)
                   values ('d7d7d7d7-0000-4000-8000-00000000000a', 'franchise', 'synthetic franchise note', 'a7a7a7a7-0000-4000-8000-000000000001', '2026-11-01 00:00+00') $$,
  'a franchise recon row is accepted (23514 before the CHECK was widened)');
select throws_ok($$ insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-00000000000b', 'bogus') $$,
  '23514', null, 'an unknown classification is still refused by the CHECK');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-00000000000b', 'franchise') $$,
  '42501', null, 'authenticated cannot write a franchise recon row (no write policy; a session user must not be able to hide a post''s reports)');
reset role;

-- (d)/(e) a franchise post is refused by the plain 3-argument link and its send stays skipped_franchise; once reclassified (roving), linking it deletes the recon row and
-- the answer names the prior classification
select pg_temp.mku(1, 'd7d7d7d7-0000-4000-8000-00000000000a');
select lives_ok($$ update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id = 'b7b7b7b7-0000-4000-8000-000000000001' $$, 'fixture: the franchise post''s report is skipped_franchise');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000a', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000011') ->> 'status', 'classified',
  'the 3-argument link of a franchise post is refused (failure caught: a link erases a franchise decision and its skipped report goes out)');
reset role;
update public.mcdo_detachment_recon set classification = 'roving' where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000a';
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select set_config('pgtap.ans1', public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000a', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000011')::text, true);
reset role;
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(1)), 'received',
  'reclassifying the post away from franchise put its skipped_franchise report back to received, and the link left it there');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000a'), 0, 'linking a roving-classified post deletes its recon row');
select is((current_setting('pgtap.ans1')::jsonb) -> 'prior_recon' ->> 'classification', 'roving', 'the link answer names the prior classification: roving');
select ok((current_setting('pgtap.ans1')::jsonb) -> 'prior_recon' ->> 'note' = 'synthetic franchise note'
  and (current_setting('pgtap.ans1')::jsonb) -> 'prior_recon' ->> 'reviewed_by' = 'a7a7a7a7-0000-4000-8000-000000000001'
  and ((current_setting('pgtap.ans1')::jsonb) -> 'prior_recon' ->> 'reviewed_at')::timestamptz = '2026-11-01 00:00+00', 'prior_recon carries the note, the reviewer and reviewed_at of the deleted row');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000e', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000014')) -> 'prior_recon', 'null'::jsonb,
  'a post with no recon row answers prior_recon null');
reset role;

-- (f) the refused-link restore: link a classified post (a franchise one is never linked, so roving here), the classifier moves its report on, then the undo (token +
-- prior_recon) unlinks AND re-inserts the row in one call. The restore below hands in a franchise classification: mcdo_unlink_store still inserts a franchise row.
insert into public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at)
  values ('d7d7d7d7-0000-4000-8000-00000000000b', 'roving', 'restore me', 'a7a7a7a7-0000-4000-8000-000000000001', '2026-11-02 00:00+00');
select pg_temp.mku(2, 'd7d7d7d7-0000-4000-8000-00000000000b');
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id = pg_temp.mkuid(2);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select set_config('pgtap.ans2', public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000b', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000012')::text, true);
reset role;
update public.uir_mcdo_sends set state = 'queued' where uir_id = pg_temp.mkuid(2);   -- the classifier ran on the linked post
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((public.mcdo_unlink_store('d7d7d7d7-0000-4000-8000-00000000000b', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000012',
    (current_setting('pgtap.ans2')::jsonb ->> 'link_token')::timestamptz, (current_setting('pgtap.ans2')::jsonb) -> 'prior_recon' || '{"classification":"franchise"}'::jsonb))->>'status', 'ok',
  'the token undo with p_restore_recon unlinks');
reset role;
select ok((select detachment_id is null from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000012'), 'the undo unlinked the store');
select ok((select classification = 'franchise' and note = 'restore me' and reviewed_by = 'a7a7a7a7-0000-4000-8000-000000000001' and reviewed_at = '2026-11-02 00:00+00'
             from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000b'),
  'the same call re-inserted the franchise row with its note, reviewer and reviewed_at');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(2)), 'received',
  'the restored franchise row reset the post''s unlocked report in the same transaction (failure caught: a refused link silently turns a franchise post into "store not linked")');

-- (g) a stale token (a newer write to the store row) unlinks nothing and inserts nothing; (h) a restore without a token is bad_input and writes nothing
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-00000000000d', 'roving');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select set_config('pgtap.ans4', public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000d', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000015')::text, true);
reset role;
update public.mcdo_stores set updated_at = '2030-01-01' where id = '52525252-0000-4000-8000-000000000015';   -- a newer link / edit of the same row
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((public.mcdo_unlink_store('d7d7d7d7-0000-4000-8000-00000000000d', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000015',
    (current_setting('pgtap.ans4')::jsonb ->> 'link_token')::timestamptz, (current_setting('pgtap.ans4')::jsonb) -> 'prior_recon'))->>'status', 'changed',
  'a stale token: changed (the newer link is not ours to undo)');
select is((public.mcdo_unlink_store('d7d7d7d7-0000-4000-8000-00000000000d', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000015',
    null, '{"classification":"franchise"}'::jsonb))->>'status', 'bad_input', 'p_restore_recon without a token: bad_input (restoring is only for the token undo)');
reset role;
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000d' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000015')
  and not exists (select 1 from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000d'),
  'changed and bad_input write nothing: the pair is still linked and no recon row was inserted');

-- (i) an invalid classification in p_restore_recon raises and the undo rolls back with it: the pair stays linked (no half state)
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-00000000000c', 'roving');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select set_config('pgtap.ans3', public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000c', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000013')::text, true);
select throws_ok($$ select public.mcdo_unlink_store('d7d7d7d7-0000-4000-8000-00000000000c', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000013',
    (current_setting('pgtap.ans3')::jsonb ->> 'link_token')::timestamptz, '{"classification":"bogus"}'::jsonb) $$,
  '23514', null, 'an invalid p_restore_recon classification raises');
reset role;
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000c' and updated_at = (current_setting('pgtap.ans3')::jsonb ->> 'link_token')::timestamptz from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000013')
  and not exists (select 1 from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000c'),
  'a failed restore leaves the pair linked and writes no recon row (failed compensation leaves no half state)');

-- (j) deny proofs on the 5-argument signature: service_role only; a session user cannot call it
select ok(not has_function_privilege('anon', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)', 'EXECUTE'), 'the 5-argument unlink: EXECUTE anon and authenticated no, service_role yes');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure and a.grantee = 0), 'the 5-argument unlink: PUBLIC holds no EXECUTE');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_unlink_store('d7d7d7d7-0000-4000-8000-00000000000d', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000015', '2030-01-01', '{"classification":"franchise"}'::jsonb) $$,
  '42501', null, 'authenticated cannot call the 5-argument unlink (it could otherwise plant a franchise row)');
reset role;

-- (k) p_expect_unclassified (the Reconcile queue's links): a stale queue card must not erase a franchise decision another operator made (R1-F2)
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-00000000000f', 'pgTAP Link Stale Franchise', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000010', 'pgTAP Link Stale Unclassified', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-000000000016', 'LK016', 'pgTAP Link Store 16', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000017', 'LK017', 'pgTAP Link Store 17', null, null, '2020-01-01');
select pg_temp.mku(10, 'd7d7d7d7-0000-4000-8000-00000000000f');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-00000000000f', 'franchise');
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id = pg_temp.mkuid(10);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000f', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000016', true), jsonb_build_object('status', 'classified'),
  'p_expect_unclassified on a franchise post answers classified (failure caught: a stale queue card''s link silently erases a franchise decision and lets its reports be sent)');
reset role;
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000f' and classification = 'franchise'), 1, 'classified: the franchise row is still there');
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000016'), null, 'classified: the store is still unlinked');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(10)), 'skipped_franchise', 'classified: the post''s report is untouched (still skipped_franchise)');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000010', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000017', true) ->> 'status', 'ok',
  'p_expect_unclassified on an unclassified post links as before');
reset role;
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000017'), 'd7d7d7d7-0000-4000-8000-000000000010'::uuid, 'the unclassified post got its store');
-- classified on a post that already has ANOTHER store: the refusal comes after the move writes, so the sub-block rollback must put everything back
-- (failure caught: the check raised outside the sub-block, or the answer left the old store unlinked and the detachment's copy changed)
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000011', 'pgTAP Link Classified With Store', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-000000000018', 'LK018', 'pgTAP Link Store 18 (already on the post)', 'd7d7d7d7-0000-4000-8000-000000000011', 'Eaglewatch', '2020-01-01'),
  ('52525252-0000-4000-8000-000000000019', 'LK019', 'pgTAP Link Store 19 (the stale pick)', null, null, '2020-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-000000000011', 'no_store_found');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000011', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000019', true), jsonb_build_object('status', 'classified'),
  'p_expect_unclassified on a classified post that already has a store answers classified');
reset role;
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-000000000011' and agency = 'Eaglewatch' and updated_at = '2020-01-01' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000018')
  and (select detachment_id is null and agency is null and updated_at = '2020-01-01' from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000019')
  and (select store_code from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000011') = 'LK018'
  and exists (select 1 from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000011' and classification = 'no_store_found'),
  'classified: nothing written (the old store stays linked, the stale pick stays free, the copy and the recon row are untouched)');
-- (l) p_expect_unclassified false (the import Done panel): a franchise post is still refused (R3-B1: its list is a snapshot, so a confirm made after another operator
-- marked the post franchise must not delete that decision), any other classification is replaced by the link as before.
-- Deny: failure caught = the stale confirm erases the franchise row and resets the post's sends so its reports go out.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000f', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000016', false), jsonb_build_object('status', 'classified'),
  'p_expect_unclassified false on a franchise post still answers classified');
reset role;
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-00000000000f' and classification = 'franchise'), 1, 'flag false, franchise: the recon row is unchanged');
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-000000000016'), null, 'flag false, franchise: the store is still unlinked');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(10)), 'skipped_franchise', 'flag false, franchise: the post''s report is untouched (still skipped_franchise)');
-- Allow: a no_store_found post links with the flag false and its recon row is cleared (failure caught: the franchise refusal widened to every classification).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000012', 'pgTAP Link No Store Found False Flag', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-00000000001a', 'LK01A', 'pgTAP Link Store 1A', null, null, '2020-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d7d7d7d7-0000-4000-8000-000000000012', 'no_store_found');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000012', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-00000000001a', false) ->> 'status', 'ok',
  'p_expect_unclassified false on a no_store_found post links');
reset role;
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-00000000001a'), 'd7d7d7d7-0000-4000-8000-000000000012'::uuid, 'flag false, no_store_found: the post got its store');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000012'), 0, 'flag false, no_store_found: the recon row is cleared');

set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_link_store('d7d7d7d7-0000-4000-8000-00000000000f', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000016', true) $$,
  '42501', null, 'authenticated cannot call the 4-argument link (it could otherwise unclassify or link posts)');
reset role;

-- ===== roving stores (20261228100200): linking or saving a store onto a roving post removes its list and re-decides its reports ==================
-- mcdo_link_store and mcdo_save_store both DELETE the recon row of a roving post (they refuse only franchise); the widened recon trigger then deletes the
-- post's list rows BEFORE it re-decides the post's unlocked reports, all in the caller's transaction.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000020', 'pgTAP Link Roving 1', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000021', 'pgTAP Link Roving 2', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000022', 'pgTAP Link Roving 3', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  ('52525252-0000-4000-8000-000000000030', 'LK030', 'pgTAP Link Roving Listed 1', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000031', 'LK031', 'pgTAP Link Roving Listed 2', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000033', 'LK033', 'pgTAP Link Roving Target 1', null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-000000000034', 'LK034', 'pgTAP Link Roving Target 2', null, null, '2020-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values
  ('d7d7d7d7-0000-4000-8000-000000000020', 'roving'), ('d7d7d7d7-0000-4000-8000-000000000021', 'roving'), ('d7d7d7d7-0000-4000-8000-000000000022', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values
  ('d7d7d7d7-0000-4000-8000-000000000020', '52525252-0000-4000-8000-000000000030'),
  ('d7d7d7d7-0000-4000-8000-000000000020', '52525252-0000-4000-8000-000000000031'),
  ('d7d7d7d7-0000-4000-8000-000000000021', '52525252-0000-4000-8000-000000000030'),
  ('d7d7d7d7-0000-4000-8000-000000000022', '52525252-0000-4000-8000-000000000030');
select pg_temp.mku(50, 'd7d7d7d7-0000-4000-8000-000000000020'); select pg_temp.mku(51, 'd7d7d7d7-0000-4000-8000-000000000020');
select pg_temp.mku(52, 'd7d7d7d7-0000-4000-8000-000000000021'); select pg_temp.mku(53, 'd7d7d7d7-0000-4000-8000-000000000022');
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.mkuid(50);
update public.uir_mcdo_sends set state = 'sent', response_id = '80051' where uir_id = pg_temp.mkuid(51);
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.mkuid(52);
update public.uir_mcdo_sends set state = 'queued' where uir_id = pg_temp.mkuid(53);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_link_store('d7d7d7d7-0000-4000-8000-000000000020', 'c7c7c7c7-0000-4000-8000-000000000001', '52525252-0000-4000-8000-000000000033', false) ->> 'status', 'ok',
  'a roving post is linked to a store');
reset role;
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000020')
        + (select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000020'), 0,
  'linking a roving post deleted its recon row and its list rows in the same transaction (failure caught: a linked post keeps a stale list)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(50)), 'received',
  'the link re-decided the post''s held report (failure caught: it stays held "store not picked" although the post now has a store)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(51)), 'sent', 'a sent report of the post is untouched by the link');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('52525252-0000-4000-8000-000000000034', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'link', 'd7d7d7d7-0000-4000-8000-000000000021', null) ->> 'status', 'ok',
  'the Stores-page save links a store to a roving post');
reset role;
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000021')
        + (select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000021'), 0,
  'saving a store link onto a roving post deleted its recon row and its list (failure caught: the second link path leaves the list behind)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.mkuid(52)), 'received', 'the save re-decided the post''s held report');
-- deleting the post takes its list with it and re-decides nothing (the post is gone)
delete from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000022';
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000022'), 0, 'deleting a roving post cascades its list rows');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.mkuid(53) and from_state = 'queued' and to_state = 'received'), 0,
  'the cascade did not run the roving reset on a report of a post that no longer exists (failure caught: the trigger failing or resetting during a post delete)');

-- ===== expected prior post (20270118150000, #2895) ==========================================================
-- Stale expectations are the lost-link bug: two editors change the same store's link, the later save must be refused ('changed') with nothing written.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-0000000000e1', 'pgTAP Expect A', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-0000000000e2', 'pgTAP Expect B', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-0000000000e3', 'pgTAP Expect C', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, pc, updated_at) values
  ('52525252-0000-4000-8000-0000000000e0', 'EX000', 'pgTAP Expect Store 0 (on A)', 'd7d7d7d7-0000-4000-8000-0000000000e1', 'Eaglewatch', 'Original PC', '2020-01-01'),
  ('52525252-0000-4000-8000-0000000000e1', 'EX001', 'pgTAP Expect Store 1 (on B)', 'd7d7d7d7-0000-4000-8000-0000000000e2', 'Eaglewatch', 'Original PC', '2020-01-01'),
  ('52525252-0000-4000-8000-0000000000e2', 'EX002', 'pgTAP Expect Store 2 (free)', null, null, null, '2020-01-01'),
  ('52525252-0000-4000-8000-0000000000e3', 'EX003', 'pgTAP Expect Store 3 (on A, 6-name call)', null, null, null, '2020-01-01');

select has_function('public', 'mcdo_save_store', array['uuid', 'uuid', 'jsonb', 'text', 'uuid', 'uuid', 'uuid', 'boolean'], 'mcdo_save_store has the 8-argument signature');
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_save_store'), 1,
  'exactly one mcdo_save_store overload (failure caught: a surviving 6-argument overload makes the app''s 6-named-argument call ambiguous)');
select ok((select not prosecdef and provolatile = 'v' and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc where oid = 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'::regprocedure),
  'SECURITY INVOKER, search_path and lock_timeout pinned');
select ok(has_function_privilege('service_role', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'EXECUTE')
  and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where p.oid = 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'::regprocedure and a.grantee = 0),
  'EXECUTE: service_role yes; anon, authenticated and PUBLIC no');
set local role anon;
select throws_ok($$ select public.mcdo_save_store('52525252-0000-4000-8000-0000000000e2', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'keep', null, null, null, false) $$, '42501', null, 'anon cannot call the 8-argument save');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_save_store('52525252-0000-4000-8000-0000000000e2', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'keep', null, null, null, false) $$, '42501', null, 'authenticated cannot call the 8-argument save');
reset role;

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- a link whose expectation is stale: the editor saw store 0 unlinked, another editor linked it to A. Nothing is written (failure caught: the lost link, #2895).
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e0', 'c7c7c7c7-0000-4000-8000-000000000001', '{"pc":"Stale PC"}', 'link', 'd7d7d7d7-0000-4000-8000-0000000000e3', null, null, true),
  jsonb_build_object('status', 'changed', 'detachment_id', 'd7d7d7d7-0000-4000-8000-0000000000e1'), 'a link with a stale expectation answers changed and names the post the store is on');
reset role;
select ok((select detachment_id = 'd7d7d7d7-0000-4000-8000-0000000000e1' and pc = 'Original PC' and not manually_edited and edited_at is null from public.mcdo_stores where id = '52525252-0000-4000-8000-0000000000e0'),
  'the refused link wrote nothing: the other editor''s post and the field value stay');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- the same destination: both editors link A -> B; the second must not write its fields over the first (check against the REQUESTED mode, before the keep normalization)
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e1', 'c7c7c7c7-0000-4000-8000-000000000001', '{"pc":"Second editor PC"}', 'link', 'd7d7d7d7-0000-4000-8000-0000000000e2', null, 'd7d7d7d7-0000-4000-8000-0000000000e1', true) ->> 'status', 'changed',
  'a link to the post the store already moved to, with a stale expectation, answers changed (failure caught: the second editor''s field patch overwrites the first''s)');
reset role;
select ok((select pc = 'Original PC' and not manually_edited and edited_by is null and edited_at is null from public.mcdo_stores where id = '52525252-0000-4000-8000-0000000000e1'),
  'that refused save kept the first editor''s field value, edited_by and edited_at');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e0', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'unlink', null, null, 'd7d7d7d7-0000-4000-8000-0000000000e3', true) ->> 'status', 'changed', 'an unlink with a stale expectation answers changed');
reset role;
select is((select detachment_id from public.mcdo_stores where id = '52525252-0000-4000-8000-0000000000e0'), 'd7d7d7d7-0000-4000-8000-0000000000e1'::uuid, 'the refused unlink left the link in place');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e2', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'link', 'd7d7d7d7-0000-4000-8000-0000000000e3', null, null, true) ->> 'status', 'ok', 'a link whose expectation (unlinked) matches saves ok');
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e2', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'unlink', null, null, 'd7d7d7d7-0000-4000-8000-0000000000e3', true) ->> 'status', 'ok', 'an unlink whose expectation matches saves ok');
-- the previous app: six named arguments, no check (failure caught: the deploy-order break, the old app against the new database)
select is(public.mcdo_save_store(p_store_id => '52525252-0000-4000-8000-0000000000e3', p_client_id => 'c7c7c7c7-0000-4000-8000-000000000001', p_fields => '{}'::jsonb, p_link => 'link', p_detachment_id => 'd7d7d7d7-0000-4000-8000-0000000000e3', p_editor => null) ->> 'status', 'ok',
  'the 6-named-argument call without the check still links');
-- a stale link whose target post is also taken by another store: the stale expectation wins ('changed', reload), not 'detachment_taken'
-- (store 1 is on B; store 2 asks to link onto B, expecting a post it is not on)
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e2', 'c7c7c7c7-0000-4000-8000-000000000001', '{}', 'link', 'd7d7d7d7-0000-4000-8000-0000000000e2', null, 'd7d7d7d7-0000-4000-8000-0000000000e3', true) ->> 'status', 'changed',
  'a stale link onto a post another store holds answers changed, not detachment_taken (failure caught: the editor told "taken" for a link that was stale)');
-- a fields-only save is never refused, whatever expectation it carries
select is(public.mcdo_save_store('52525252-0000-4000-8000-0000000000e0', 'c7c7c7c7-0000-4000-8000-000000000001', '{"pc":"Keep PC"}', 'keep', null, null, 'd7d7d7d7-0000-4000-8000-0000000000e3', true) ->> 'status', 'ok', 'a keep (fields-only) save ignores the expectation');

select * from finish();
rollback;
