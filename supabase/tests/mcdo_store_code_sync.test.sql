-- Proof for migration 20261127100000_mcdo_store_code_sync.sql (#2012 #2045 #2046), executed on the replayed schema. Run by `supabase test db`.
-- Everything rolls back; synthetic fixtures only.
--
-- Under test: the store-side triggers (mcdo_stores_sync_code_upd / _ins / _del) that keep detachments.store_code equal to the code of the
-- linked store, the detachment-side derive trigger (detachments_derive_store_code_upd, spec D10/D12), mcdo_save_store, mcdo_classify_detachment,
-- their grants, and the one-time repair statement. The cross-session behaviour (lock order, late conflicts, legacy late writes, the territory
-- apply exposure) is proved by scripts/sql-arms/20261127100000-mcdo-store-code-sync-race.mjs.
--
-- Fixtures that need a state the triggers now prevent (a wrong copy on a linked detachment) disable BOTH relevant triggers while seeding, as the
-- privileged connection, and re-enable them (spec D18).
begin;
create extension if not exists pgtap with schema extensions;
select plan(92);

-- ---- helpers and fixtures, as the privileged connection --------------------------------------------------------------------
create function pg_temp.d(n int) returns uuid language sql as $$ select ('d8d8d8d8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.s(n int) returns uuid language sql as $$ select ('58585858-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.code(p_det int) returns text language sql as $$ select store_code from public.detachments where id = pg_temp.d(p_det) $$;

-- Disables / re-enables BOTH sync triggers (spec D18) while a fixture seeds a state they prevent. detachments carries deferred constraint
-- triggers (store_groups_zz_commit_*): ALTER TABLE refuses while they have pending events, so they are flushed first (SET CONSTRAINTS) and the
-- default deferral is restored. The privileged connection owns both tables.
create function pg_temp.seed_triggers(p_on boolean) returns void language plpgsql as $$
begin
  set constraints all immediate;
  set constraints all deferred;
  execute format('alter table public.mcdo_stores %s trigger mcdo_stores_sync_code_upd', case when p_on then 'enable' else 'disable' end);
  execute format('alter table public.detachments %s trigger detachments_derive_store_code_upd', case when p_on then 'enable' else 'disable' end);
end $$;

-- A test-only counter of detachments row UPDATEs (an AFTER UPDATE trigger fires once per updated row, even when the value is unchanged).
-- A regular table + SECURITY DEFINER function so every role can fire it; both are dropped before finish().
create table public.zz_det_writes (det uuid not null);
create function public.zz_count_det_write() returns trigger language plpgsql security definer set search_path = public, pg_temp
  as $$ begin insert into public.zz_det_writes values (new.id); return null; end $$;
create trigger zz_count_det_write after update on public.detachments for each row execute function public.zz_count_det_write();

insert into public.clients (id, name) values
  ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP Sync McDo'),
  ('c8c8c8c8-0000-4000-8000-000000000002', 'pgTAP Sync Other');
insert into auth.users (id, email, aud, role) values ('a8a8a8a8-0000-4000-8000-000000000001', 'pgtap-sync@pgtap.invalid', 'authenticated', 'authenticated');

-- detachments 1..60 of the McDonald's client (copy NULL) except the seeded copies below; 99 belongs to the other client
insert into public.detachments (id, name, area, city, client_id, start_date, store_code)
select pg_temp.d(n), 'pgTAP Sync D' || n, 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01',
       case n when 3 then 'KEEP3' when 5 then 'OLD1' when 35 then 'SV41' end
  from generate_series(1, 60) n;
insert into public.detachments (id, name, area, city, client_id, start_date, store_code)
values (pg_temp.d(99), 'pgTAP Sync Other D', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000002', '2025-01-01', null);

-- ---- shape, grants, triggers present and enabled ---------------------------------------------------------------------------
select has_function('public', 'mcdo_stores_sync_detachment_code', array[]::text[], 'the store-side trigger function exists');
select has_function('public', 'detachments_derive_store_code', array[]::text[], 'the detachment-side trigger function exists');
select has_function('public', 'mcdo_save_store', array['uuid', 'uuid', 'jsonb', 'text', 'uuid', 'uuid', 'uuid', 'boolean'], 'mcdo_save_store exists');
select has_function('public', 'mcdo_classify_detachment', array['uuid', 'uuid', 'text', 'text', 'uuid'], 'mcdo_classify_detachment exists');
select is((select count(*)::int from pg_trigger where not tgisinternal and tgenabled = 'O'
            and ((tgrelid = 'public.mcdo_stores'::regclass and tgname in ('mcdo_stores_sync_code_upd', 'mcdo_stores_sync_code_ins', 'mcdo_stores_sync_code_del'))
              or (tgrelid = 'public.detachments'::regclass and tgname = 'detachments_derive_store_code_upd'))), 4, 'the four triggers exist and are enabled');
select is((select count(*)::int from pg_trigger where not tgisinternal and tgrelid = 'public.detachments'::regclass and tgname = 'detachments_derive_store_code_ins'), 0,
  'the derive trigger has no INSERT arm (spec D12)');
select ok((select prosecdef and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc where oid = 'public.mcdo_stores_sync_detachment_code()'::regprocedure),
  'store-side trigger function: SECURITY DEFINER, search_path and lock_timeout pinned');
select ok((select prosecdef and proconfig @> array['search_path=public, pg_temp'] from pg_proc where oid = 'public.detachments_derive_store_code()'::regprocedure),
  'detachment-side trigger function: SECURITY DEFINER, search_path pinned');
select ok((select not prosecdef and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc where oid = 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'::regprocedure),
  'mcdo_save_store: SECURITY INVOKER, search_path and lock_timeout pinned');
select ok((select not prosecdef and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc where oid = 'public.mcdo_classify_detachment(uuid,uuid,text,text,uuid)'::regprocedure),
  'mcdo_classify_detachment: SECURITY INVOKER, search_path and lock_timeout pinned');
select ok(not has_function_privilege('anon', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'EXECUTE'), 'mcdo_save_store EXECUTE: anon and authenticated no, service_role yes');
select ok(not has_function_privilege('anon', 'public.mcdo_classify_detachment(uuid,uuid,text,text,uuid)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_classify_detachment(uuid,uuid,text,text,uuid)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.mcdo_classify_detachment(uuid,uuid,text,text,uuid)', 'EXECUTE'), 'mcdo_classify_detachment EXECUTE: anon and authenticated no, service_role yes');
select ok(not has_function_privilege('anon', 'public.mcdo_stores_sync_detachment_code()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_stores_sync_detachment_code()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.detachments_derive_store_code()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.detachments_derive_store_code()', 'EXECUTE'), 'the trigger functions are not executable by anon or authenticated');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid in ('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'::regprocedure, 'public.mcdo_classify_detachment(uuid,uuid,text,text,uuid)'::regprocedure,
                                       'public.mcdo_stores_sync_detachment_code()'::regprocedure, 'public.detachments_derive_store_code()'::regprocedure)
                         and a.grantee = 0), 'PUBLIC holds no EXECUTE on any of the four functions');

set local role anon;
select throws_ok($$ select public.mcdo_save_store(pg_temp.s(1), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'keep', null, null) $$, '42501', null, 'anon cannot call mcdo_save_store');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_classify_detachment(pg_temp.d(1), 'c8c8c8c8-0000-4000-8000-000000000001', 'roving', null, null) $$, '42501', null, 'authenticated cannot call mcdo_classify_detachment');
reset role;

-- ---- store-side trigger -----------------------------------------------------------------------------------------------------
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  (pg_temp.s(1), 'TA1', 'pgTAP Sync Store A', null, null, '2020-01-01'),
  (pg_temp.s(2), 'TB1', 'pgTAP Sync Store B (unlinked, recoded)', null, null, '2020-01-01');

-- link (null -> D1) sets the copy
update public.mcdo_stores set detachment_id = pg_temp.d(1) where id = pg_temp.s(1);
select is(pg_temp.code(1), 'TA1', 'trigger: a link sets the detachment copy');
-- move D1 -> D2 (id order: D1 < D2, clear then set) clears D1 and sets D2
update public.mcdo_stores set detachment_id = pg_temp.d(2) where id = pg_temp.s(1);
select ok(pg_temp.code(1) is null and pg_temp.code(2) = 'TA1', 'trigger: a move D1 -> D2 clears the old copy and sets the new one');
-- move D2 -> D1 (D1 < D2: the set-first branch)
update public.mcdo_stores set detachment_id = pg_temp.d(1) where id = pg_temp.s(1);
select ok(pg_temp.code(2) is null and pg_temp.code(1) = 'TA1', 'trigger: a move to the lower-id detachment clears the old copy and sets the new one');
-- recode of a linked store moves the copy
update public.mcdo_stores set store_code = 'TA2' where id = pg_temp.s(1);
select is(pg_temp.code(1), 'TA2', 'trigger: a recode of a linked store moves the copy');
-- other columns only: no detachments write at all
truncate public.zz_det_writes;
update public.mcdo_stores set region = 'NCR', updated_at = now() where id = pg_temp.s(1);
select is((select count(*)::int from public.zz_det_writes), 0, 'an UPDATE of other store columns writes no detachment');
-- recode of an UNLINKED store writes no detachment, even one holding a stray copy
update public.mcdo_stores set detachment_id = null where id = pg_temp.s(1);
truncate public.zz_det_writes;
update public.mcdo_stores set store_code = 'TB2' where id = pg_temp.s(2);
select is((select count(*)::int from public.zz_det_writes), 0, 'recode of an unlinked store writes no detachment');
select is(pg_temp.code(3), 'KEEP3', 'recode of an unlinked store: an unlinked detachment copy is untouched');
-- unlink clears the copy only when it equals the store's code
select ok(pg_temp.code(1) is null, 'trigger: an unlink clears the copy that equals the store code');
update public.mcdo_stores set detachment_id = pg_temp.d(4) where id = pg_temp.s(1);   -- store code is TA2
select pg_temp.seed_triggers(false);
update public.detachments set store_code = 'DIFF4' where id = pg_temp.d(4);
select pg_temp.seed_triggers(true);
update public.mcdo_stores set detachment_id = null where id = pg_temp.s(1);
select is(pg_temp.code(4), 'DIFF4', 'trigger: an unlink keeps a copy that is not the store''s code');
-- insert of a linked store sets the copy
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values (pg_temp.s(3), 'TC1', 'pgTAP Sync Store C', pg_temp.d(6));
select is(pg_temp.code(6), 'TC1', 'trigger: inserting a linked store sets the copy');
-- delete clears a matching copy and ONLY a matching copy
delete from public.mcdo_stores where id = pg_temp.s(3);
select ok(pg_temp.code(6) is null, 'delete clears a matching copy');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values (pg_temp.s(4), 'TD1', 'pgTAP Sync Store D', pg_temp.d(7));
select pg_temp.seed_triggers(false);
update public.detachments set store_code = 'DIFF7' where id = pg_temp.d(7);
select pg_temp.seed_triggers(true);
delete from public.mcdo_stores where id = pg_temp.s(4);
select is(pg_temp.code(7), 'DIFF7', 'delete clears only a matching copy (a different copy stays)');
-- multi-row delete of linked stores clears every matching copy
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values
  (pg_temp.s(5), 'TE1', 'pgTAP Sync Store E', pg_temp.d(8)),
  (pg_temp.s(6), 'TE2', 'pgTAP Sync Store F', pg_temp.d(9)),
  (pg_temp.s(7), 'TE3', 'pgTAP Sync Store G', pg_temp.d(10));
delete from public.mcdo_stores where id in (pg_temp.s(5), pg_temp.s(6), pg_temp.s(7));
select is((select count(*)::int from public.detachments where id in (pg_temp.d(8), pg_temp.d(9), pg_temp.d(10)) and store_code is not null), 0, 'a multi-row delete clears every matching copy');

-- ---- detachment-side derive trigger ---------------------------------------------------------------------------------------
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values (pg_temp.s(8), 'DV1', 'pgTAP Sync Store DV', pg_temp.d(11));
update public.detachments set store_code = null where id = pg_temp.d(11);
select is(pg_temp.code(11), 'DV1', 'derive: a direct clear on a LINKED detachment ends with the store''s code');
update public.detachments set store_code = 'WRONG' where id = pg_temp.d(11);
select is(pg_temp.code(11), 'DV1', 'derive: a direct write of a wrong code on a LINKED detachment ends with the store''s code');
update public.detachments set store_code = null where id = pg_temp.d(5);
select ok(pg_temp.code(5) is null, 'derive: a direct clear on an UNLINKED detachment ends NULL');
update public.detachments set store_code = 'OLD1' where id = pg_temp.d(12);   -- 12 holds NULL
select ok(pg_temp.code(12) is null, 'derive: a direct write of a new code on an unlinked detachment holding NULL ends NULL');
-- the holding-a-code case is detachment 3 ('KEEP3'):
update public.detachments set store_code = 'NEW3' where id = pg_temp.d(3);
select is(pg_temp.code(3), 'KEEP3', 'derive: a direct write of a new code on an unlinked detachment holding KEEP3 ends KEEP3');
insert into public.detachments (id, name, area, city, client_id, start_date, store_code)
values (pg_temp.d(61), 'pgTAP Sync D61', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01', 'INS61');
select is(pg_temp.code(61), 'INS61', 'derive: an INSERT of a detachment with a store_code keeps it (no INSERT arm, D12)');
-- an UPDATE of other detachment columns never fires the derive trigger: a wrong copy seeded on a linked detachment survives it
select pg_temp.seed_triggers(false);
update public.detachments set store_code = 'STALE11' where id = pg_temp.d(11);
select pg_temp.seed_triggers(true);
update public.detachments set name = 'pgTAP Sync D11 renamed' where id = pg_temp.d(11);
select is(pg_temp.code(11), 'STALE11', 'derive: an UPDATE of other detachment columns never fires it');

-- ---- mcdo_save_store, as service_role -----------------------------------------------------------------------------------
-- fixtures first (privileged)
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  (pg_temp.s(31), 'SV1',  'pgTAP Sync Keep',        null, null, '2020-01-01'),
  (pg_temp.s(32), 'SV2',  'pgTAP Sync Link',        null, null, '2020-01-01'),
  (pg_temp.s(33), 'SV3',  'pgTAP Sync Link Typed',  null, 'Old Agency', '2020-01-01'),
  (pg_temp.s(34), 'SV4',  'pgTAP Sync Unlink',      pg_temp.d(24), 'Eaglewatch', '2020-01-01'),
  (pg_temp.s(35), 'SV5',  'pgTAP Sync Unlink Typed', pg_temp.d(25), 'Eaglewatch', '2020-01-01'),
  (pg_temp.s(36), 'SV6',  'pgTAP Sync Unlink Manual', pg_temp.d(26), 'Manual Co', '2020-01-01'),
  (pg_temp.s(37), 'SV7',  'pgTAP Sync Move',        pg_temp.d(31), 'Eaglewatch', '2020-01-01'),
  (pg_temp.s(38), 'SV8',  'pgTAP Sync Taken Asker', null, null, '2020-01-01'),
  (pg_temp.s(39), 'SV9',  'pgTAP Sync Taken Holder', pg_temp.d(33), 'Eaglewatch', '2020-01-01'),
  (pg_temp.s(40), 'SV10', 'pgTAP Sync NoOp',        pg_temp.d(34), 'Manual Co', '2020-01-01'),
  (pg_temp.s(41), 'SV41', 'pgTAP Sync Equal Copy',  null, null, '2020-01-01'),
  (pg_temp.s(42), 'SV12', 'pgTAP Sync Not Mcdo',    null, null, '2020-01-01'),
  (pg_temp.s(43), 'SVD',  'Dup Name',               null, null, '2020-01-01'),
  (pg_temp.s(44), 'SVD',  'Other Name',             null, null, '2020-01-01'),
  (pg_temp.s(45), 'SV15', 'pgTAP Sync Classify Linked', pg_temp.d(36), 'Eaglewatch', '2020-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values (pg_temp.d(23), 'non_store'), (pg_temp.d(34), 'roving');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- keep with fields
select is(public.mcdo_save_store(pg_temp.s(31), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"R9","pc":"P1","om_email":null,"store_code":"HACK","bogus":"x"}', 'keep', null, 'a8a8a8a8-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'agency', null, 'detachment_id', null, 'prior_detachment_id', null, 'agency_changed', false), 'keep: ok, link and agency untouched');
select ok((select region = 'R9' and pc = 'P1' and om_email is null and manually_edited and edited_by = 'a8a8a8a8-0000-4000-8000-000000000001' and edited_at is not null and updated_at > '2020-01-01'
             from public.mcdo_stores where id = pg_temp.s(31)), 'keep: fields written (a JSON null writes NULL), manually_edited and edited_by set');
select is((select store_code from public.mcdo_stores where id = pg_temp.s(31)), 'SV1', 'unknown keys and store_code in p_fields are ignored');

-- link to a free McDo detachment (it carries a recon row)
select is(public.mcdo_save_store(pg_temp.s(32), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'link', pg_temp.d(23), null),
  jsonb_build_object('status', 'ok', 'agency', 'Eaglewatch', 'detachment_id', pg_temp.d(23), 'prior_detachment_id', null, 'agency_changed', true), 'link: ok, agency defaulted to Eaglewatch, agency_changed');
select is(pg_temp.code(23), 'SV2', 'link: the detachment copy is the store code');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = pg_temp.d(23)), 0, 'link: the recon row is deleted');
-- link with a typed agency keeps it
select is((public.mcdo_save_store(pg_temp.s(33), 'c8c8c8c8-0000-4000-8000-000000000001', '{"agency":"Typed Co"}', 'link', pg_temp.d(22), null)) - 'detachment_id',
  jsonb_build_object('status', 'ok', 'agency', 'Typed Co', 'prior_detachment_id', null, 'agency_changed', false), 'link with a typed agency: the typed one is kept, agency_changed false');
select ok(pg_temp.code(22) = 'SV3' and (select agency = 'Typed Co' from public.mcdo_stores where id = pg_temp.s(33)), 'link with a typed agency: copy set, agency stored');

-- unlink clears Eaglewatch and the copy
select is(public.mcdo_save_store(pg_temp.s(34), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'unlink', null, null),
  jsonb_build_object('status', 'ok', 'agency', null, 'detachment_id', null, 'prior_detachment_id', pg_temp.d(24), 'agency_changed', true), 'unlink: ok, the Eaglewatch flag cleared');
select ok(pg_temp.code(24) is null and (select detachment_id is null from public.mcdo_stores where id = pg_temp.s(34)), 'unlink: the store is unlinked and the copy cleared');
-- unlink with a typed agency keeps the typed one
select is((public.mcdo_save_store(pg_temp.s(35), 'c8c8c8c8-0000-4000-8000-000000000001', '{"agency":"Typed Two"}', 'unlink', null, null)) ->> 'agency', 'Typed Two', 'unlink with a typed agency: the typed one is kept');
select is((select agency from public.mcdo_stores where id = pg_temp.s(35)), 'Typed Two', 'unlink with a typed agency: stored');
-- unlink keeps a non-Eaglewatch agency
select is((public.mcdo_save_store(pg_temp.s(36), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'unlink', null, null)) ->> 'agency_changed', 'false', 'unlink of a manual agency: agency_changed false');
select is((select agency from public.mcdo_stores where id = pg_temp.s(36)), 'Manual Co', 'unlink keeps a non-Eaglewatch agency');

-- move D1 -> D2
select is(public.mcdo_save_store(pg_temp.s(37), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'link', pg_temp.d(32), null),
  jsonb_build_object('status', 'ok', 'agency', 'Eaglewatch', 'detachment_id', pg_temp.d(32), 'prior_detachment_id', pg_temp.d(31), 'agency_changed', false), 'move: prior_detachment_id is the old detachment; agency already Eaglewatch so not changed');
select ok(pg_temp.code(31) is null and pg_temp.code(32) = 'SV7', 'move: the old copy is cleared, the new one set');

-- detachment_taken: names the holder and writes nothing (fields too)
select is(public.mcdo_save_store(pg_temp.s(38), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"ZZ"}', 'link', pg_temp.d(33), null),
  jsonb_build_object('status', 'detachment_taken', 'taken_by_code', 'SV9', 'taken_by_name', 'pgTAP Sync Taken Holder'), 'detachment_taken names the other store');
select ok((select region is null and not manually_edited and detachment_id is null and updated_at = '2020-01-01' from public.mcdo_stores where id = pg_temp.s(38))
  and (select detachment_id = pg_temp.d(33) and updated_at = '2020-01-01' from public.mcdo_stores where id = pg_temp.s(39)) and pg_temp.code(33) = 'SV9', 'detachment_taken: nothing written (fields included), the holder is untouched');

-- NO-OP LINK: the store is already on the detachment: fields-only save
truncate public.zz_det_writes;
select is(public.mcdo_save_store(pg_temp.s(40), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"N"}', 'link', pg_temp.d(34), null),
  jsonb_build_object('status', 'ok', 'agency', 'Manual Co', 'detachment_id', pg_temp.d(34), 'prior_detachment_id', pg_temp.d(34), 'agency_changed', false), 'link to own current detachment: ok, agency_changed false');
select ok((select agency = 'Manual Co' and region = 'N' from public.mcdo_stores where id = pg_temp.s(40)), 'no-op link: the agency is untouched, the field is saved');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = pg_temp.d(34)), 1, 'no-op link: the recon row is kept');
select is((select count(*)::int from public.zz_det_writes), 0, 'no-op link: no detachment write at all');

-- a link to a free detachment whose copy already equals the store code still writes (locks) the detachment (spec D11)
truncate public.zz_det_writes;
select is((public.mcdo_save_store(pg_temp.s(41), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'link', pg_temp.d(35), null)) ->> 'status', 'ok', 'link where the copy already equals the store code: ok');
select is((select count(*)::int from public.zz_det_writes where det = pg_temp.d(35)), 1, 'link where the copy already equals the store code: the detachment is still written (locked), D11');

-- refusals write nothing
select is(public.mcdo_save_store(pg_temp.s(42), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"X"}', 'link', pg_temp.d(99), null), jsonb_build_object('status', 'not_mcdo'), 'another client''s detachment: not_mcdo');
select is(public.mcdo_save_store(pg_temp.s(42), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"X"}', 'link', pg_temp.d(98), null), jsonb_build_object('status', 'not_mcdo'), 'an unknown detachment: not_mcdo');
select ok((select region is null and not manually_edited from public.mcdo_stores where id = pg_temp.s(42)), 'not_mcdo: nothing written');
select is(public.mcdo_save_store(pg_temp.s(97), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"X"}', 'keep', null, null), jsonb_build_object('status', 'store_not_found'), 'an unknown store: store_not_found');
select is(public.mcdo_save_store(pg_temp.s(42), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'bogus', null, null), jsonb_build_object('status', 'bad_input'), 'an unknown p_link: bad_input');
select is(public.mcdo_save_store(pg_temp.s(42), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'link', null, null), jsonb_build_object('status', 'bad_input'), 'link without a detachment: bad_input');
select is(public.mcdo_save_store(pg_temp.s(42), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', null, null, null), jsonb_build_object('status', 'bad_input'), 'a null p_link: bad_input');
-- a violation of a DIFFERENT unique index is re-raised, never turned into detachment_taken (the caught path is proved by sql-arms arm 8)
select throws_ok($$ select public.mcdo_save_store(pg_temp.s(44), 'c8c8c8c8-0000-4000-8000-000000000001', '{"store_name":"dup name"}', 'keep', null, null) $$,
  '23505', null, 'a mcdo_stores_code_name_uq violation is re-raised, not detachment_taken');
select is((select store_name from public.mcdo_stores where id = pg_temp.s(44)), 'Other Name', 'the re-raised violation wrote nothing');
select throws_ok($$ select public.mcdo_save_store(pg_temp.s(44), 'c8c8c8c8-0000-4000-8000-000000000001', '{"store_name":null}', 'keep', null, null) $$,
  '23502', null, 'a blank store_name (NOT NULL) is an error, not a silent skip');

-- ---- franchise posts are never linked from the Stores page (20261226100000) -----------------------------------------------------------------
-- Failure caught (deny): the Stores-page save links a franchise post, its unconditional recon DELETE erases the franchise decision, and the post's skipped_franchise
-- reports go back to received and are sent to McDonald's. Allow: any other classification is still replaced by the link (the check must not widen to every row).
reset role;
insert into public.employees (id, employee_type, user_id) values ('e8e8e8e8-0000-4000-8000-000000000001', 'guard', 'a8a8a8a8-0000-4000-8000-000000000001');
update public.mcdo_form_settings set mcdo_client_id = 'c8c8c8c8-0000-4000-8000-000000000001', new_enabled_at = null;
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) values
  (pg_temp.s(46), 'SVF1', 'pgTAP Sync Franchise Target', null, null, '2020-01-01'),
  (pg_temp.s(47), 'SVF2', 'pgTAP Sync No Store Found Target', null, null, '2020-01-01'),
  (pg_temp.s(48), 'SVF3', 'pgTAP Sync Roving Target', null, null, '2020-01-01');
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
values ('b8b8b8b8-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'a8a8a8a8-0000-4000-8000-000000000001', pg_temp.d(37), 'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic franchise report');
insert into public.mcdo_detachment_recon (detachment_id, classification, note) values
  (pg_temp.d(37), 'franchise', 'synthetic franchise note'), (pg_temp.d(38), 'no_store_found', null), (pg_temp.d(39), 'roving', null);
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id = 'b8b8b8b8-0000-4000-8000-000000000001';
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select is(public.mcdo_save_store(pg_temp.s(46), 'c8c8c8c8-0000-4000-8000-000000000001', '{"region":"FR"}', 'link', pg_temp.d(37), 'a8a8a8a8-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'classified'), 'a link to a franchise post answers classified');
reset role;
select ok((select detachment_id is null and agency is null and region is null and not manually_edited and updated_at = '2020-01-01' from public.mcdo_stores where id = pg_temp.s(46)),
  'franchise refusal: nothing written to the store (link, agency and fields included)');
select ok(pg_temp.code(37) is null, 'franchise refusal: the detachment copy is untouched (the trigger''s write was rolled back)');
select is((select classification || ':' || note from public.mcdo_detachment_recon where detachment_id = pg_temp.d(37)), 'franchise:synthetic franchise note', 'franchise refusal: the recon row is unchanged');
select is((select state from public.uir_mcdo_sends where uir_id = 'b8b8b8b8-0000-4000-8000-000000000001'), 'skipped_franchise', 'franchise refusal: the post''s report is still skipped_franchise');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((public.mcdo_save_store(pg_temp.s(47), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'link', pg_temp.d(38), null)) ->> 'status', 'ok', 'a no_store_found post still links');
select is((public.mcdo_save_store(pg_temp.s(48), 'c8c8c8c8-0000-4000-8000-000000000001', '{}', 'link', pg_temp.d(39), null)) ->> 'status', 'ok', 'a roving post still links');
reset role;
select ok((select detachment_id = pg_temp.d(38) from public.mcdo_stores where id = pg_temp.s(47)) and not exists (select 1 from public.mcdo_detachment_recon where detachment_id = pg_temp.d(38)),
  'no_store_found: the store is linked and the recon row is cleared');
select ok((select detachment_id = pg_temp.d(39) from public.mcdo_stores where id = pg_temp.s(48)) and not exists (select 1 from public.mcdo_detachment_recon where detachment_id = pg_temp.d(39)),
  'roving: the store is linked and the recon row is cleared');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ---- mcdo_classify_detachment ---------------------------------------------------------------------------------------------
select is(public.mcdo_classify_detachment(pg_temp.d(41), 'c8c8c8c8-0000-4000-8000-000000000001', 'roving', 'seen on rounds', 'a8a8a8a8-0000-4000-8000-000000000001'), jsonb_build_object('status', 'ok'), 'classify: ok');
select ok((select classification = 'roving' and note = 'seen on rounds' and reviewed_by = 'a8a8a8a8-0000-4000-8000-000000000001' from public.mcdo_detachment_recon where detachment_id = pg_temp.d(41)),
  'classify: the recon row carries classification, note and reviewer');
select is(public.mcdo_classify_detachment(pg_temp.d(41), 'c8c8c8c8-0000-4000-8000-000000000001', 'non_store', null, 'a8a8a8a8-0000-4000-8000-000000000001'), jsonb_build_object('status', 'ok'), 'classify again: ok');
select ok((select classification = 'non_store' and note is null from public.mcdo_detachment_recon where detachment_id = pg_temp.d(41)) and (select count(*)::int from public.mcdo_detachment_recon where detachment_id = pg_temp.d(41)) = 1,
  'classify again: upserts the one row (new classification, note cleared)');
select is(public.mcdo_classify_detachment(pg_temp.d(36), 'c8c8c8c8-0000-4000-8000-000000000001', 'non_store', null, null), jsonb_build_object('status', 'linked'), 'classify of a linked detachment: linked');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = pg_temp.d(36)), 0, 'linked: nothing written');
select is(public.mcdo_classify_detachment(pg_temp.d(99), 'c8c8c8c8-0000-4000-8000-000000000001', 'non_store', null, null), jsonb_build_object('status', 'not_mcdo'), 'classify of another client''s detachment: not_mcdo');
select is(public.mcdo_classify_detachment(pg_temp.d(98), 'c8c8c8c8-0000-4000-8000-000000000001', 'non_store', null, null), jsonb_build_object('status', 'not_mcdo'), 'classify of an unknown detachment: not_mcdo');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id in (pg_temp.d(99), pg_temp.d(98))), 0, 'not_mcdo: nothing written');

reset role;

-- ---- the one-time repair statement (spec D4) ----------------------------------------------------------------------------
-- a linked pair with a wrong copy and an unlinked McDo detachment with a copy, seeded with both triggers off, then the migration's UPDATE
select pg_temp.seed_triggers(false);
insert into public.mcdo_stores (id, store_code, store_name) values (pg_temp.s(51), 'RP1', 'pgTAP Sync Repair');
update public.detachments set store_code = 'WRONG' where id = pg_temp.d(51);
update public.detachments set store_code = 'STRAY' where id = pg_temp.d(52);
update public.mcdo_stores set detachment_id = pg_temp.d(51) where id = pg_temp.s(51);
select pg_temp.seed_triggers(true);
select is(pg_temp.code(51), 'WRONG', 'repair fixture: a linked pair with a wrong copy');
-- verbatim from supabase/migrations/20261127100000_mcdo_store_code_sync.sql
UPDATE public.detachments d
   SET store_code = s.store_code
  FROM public.mcdo_stores s
 WHERE s.detachment_id = d.id
   AND d.store_code IS DISTINCT FROM s.store_code;
select is(pg_temp.code(51), 'RP1', 'repair: the linked pair gets the store''s code');
select is(pg_temp.code(52), 'STRAY', 'repair: an unlinked detachment keeps its copy (D4)');

-- ---- final consistency, then drop the counter -------------------------------------------------------------------------------
select is((select count(*)::int from public.mcdo_stores s join public.detachments d on d.id = s.detachment_id
            where s.id::text like '58585858-%' and d.store_code is distinct from s.store_code and d.id <> pg_temp.d(11)), 0, 'every linked fixture pair agrees on the store code (except the deliberately stale D11)');
drop trigger zz_count_det_write on public.detachments;
drop function public.zz_count_det_write();
drop table public.zz_det_writes;

select * from finish();
rollback;
