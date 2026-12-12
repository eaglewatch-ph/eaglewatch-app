-- Proof for public.mcdo_import_commit (plan 2026-12-04-mcdo-import-split, PR B1; migration 20270120110000; issue #2866) and, from PR B2, for the import fence trigger and
-- public.mcdo_import_revert (migration 20270120130000; issues #2866, #3076), executed as the real service_role on the replayed schema. Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Under test: the WHOLE import confirm in ONE transaction: advisory lock -> import row -> validation -> stores ascending -> freshness of the WHOLE store list ->
-- Undo record built from the locked rows -> every write -> the "committed" mark. Answers {status: committed | stale | payload_changed | not_preview | legacy_partial}.
-- The cross-session behaviour (the advisory lock, the ascending store locks, the opposite-order save) is proved by scripts/mcdo-form/lock-order-concurrency.mjs
-- (npm run test:mcdo-lock-order, not part of verify).
-- B2: fence_* = the cutover fence on mcdo_store_imports (a delayed write of the OLD app is refused); revert_* = the one-transaction Undo of the newest committed import.
-- The legacy_partial fixtures below write pre_image on rows the fence would refuse: they run with the fence trigger switched off, then on again.
begin;
create extension if not exists pgtap with schema extensions;
select plan(177);

-- ---- fixtures, as the privileged connection --------------------------------------------------------------------------------
insert into public.clients (id, name) values ('c1c1c1c1-0000-4000-8000-000000000001', 'pgTAP Import McDo');
insert into public.detachments (id, name, area, city, client_id, start_date, store_code) values
  ('d1d1d1d1-0000-4000-8000-000000000001', 'pgTAP Import Post 1', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01', null);
insert into public.mcdo_stores (id, store_code, store_name, om_name, closed_at, updated_at) values
  ('51515151-0000-4000-8000-000000000001', 'IC001', 'pgTAP Imp Store 1 (linked, recoded)', 'Old OM1', null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000002', 'IC002', 'pgTAP Imp Store 2 (stamped)',          'Keep OM',  null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000003', 'IC003', 'pgTAP Imp Store 3 (closed by import)', 'OM3',      null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000004', 'IC004', 'pgTAP Imp Store 4 (reopened + blank)', 'Old OM4',  '2026-01-01T00:00:00Z', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000005', 'IC005', 'pgTAP Imp Store 5 (written, closed meanwhile)', 'OM5', null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000006', 'IC006', 'pgTAP Imp Store 6 (untouched, closed)', 'OM6', '2026-01-01T00:00:00Z', '2020-01-01'),
  ('51515151-0000-4000-8000-000000000007', 'IC007', 'pgTAP Imp Store 7 (atomic)',           'OM7',      null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000008', 'IC008', 'pgTAP Imp Store 8 (atomic clash)',     'OM8',      null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000009', 'IC009', 'pgTAP Imp Store 9 (payload changed)',  'OM9',      null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000010', 'IC010', 'pgTAP Imp Store 10 (bad payloads)',    'OM10',     null, '2020-01-01');
-- revert fixtures: 11 linked + recoded, 12 open with a null contact, 13 closed (reopened and blanked by the import), 14 / 15 plain
insert into public.mcdo_stores (id, store_code, store_name, om_name, om_email, oc_name, closed_at, updated_at) values
  ('51515151-0000-4000-8000-000000000011', 'IC011', 'pgTAP Imp Store 11 (undo, linked)',   'Old OM11', null,             null,   null, '2020-01-01'),
  ('51515151-0000-4000-8000-000000000012', 'IC012', 'pgTAP Imp Store 12 (undo, null contact)', 'OM12', null,             null,   null, '2020-01-02'),
  ('51515151-0000-4000-8000-000000000013', 'IC013', 'pgTAP Imp Store 13 (undo, closed)',   'OM13',     'om13@pgtap.test', 'OC13', '2026-01-01T00:00:00Z', '2020-01-03'),
  ('51515151-0000-4000-8000-000000000014', 'IC014', 'pgTAP Imp Store 14 (undo, newer)',    'OM14',     null,             null,   null, '2020-01-04'),
  ('51515151-0000-4000-8000-000000000015', 'IC015', 'pgTAP Imp Store 15 (undo, blocked)',  'OM15',     null,             null,   null, '2020-01-05');
insert into public.detachments (id, name, area, city, client_id, start_date, store_code) values
  ('d1d1d1d1-0000-4000-8000-000000000002', 'pgTAP Import Post 2', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01', null);
update public.mcdo_stores set detachment_id = 'd1d1d1d1-0000-4000-8000-000000000002' where id = '51515151-0000-4000-8000-000000000011';
insert into auth.users (id, email, aud, role) values ('a0000000-0000-4000-8000-0000000000e1', 'pgtap-import-actor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000e1';   -- the Undo actor: an active admin-tier profile
-- store 1 is on post 1: the sync trigger copies its code onto the post
update public.mcdo_stores set detachment_id = 'd1d1d1d1-0000-4000-8000-000000000001' where id = '51515151-0000-4000-8000-000000000001';
-- imports: one preview row per scenario (ids a1a1a1a1-...-00NN)
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload)
  select ('a1a1a1a1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '2026Q4', 'preview', '[]'::jsonb from generate_series(1, 27) n;

-- the snapshot exactly as loadExisting reads it (its select list + edited_at), the Undo-record projection (StoreBefore), and one insert element
create function pg_temp.snap() returns jsonb language sql as $f$
  select coalesce(jsonb_agg((select jsonb_object_agg(e.k, e.v) from jsonb_each(to_jsonb(s)) e(k, v)
          where e.k = any(array['id','store_code','store_name','region','pc','om_name','om_phone','om_email','oc_name','oc_phone','oc_email','rgm_name',
                                'rgm_contact','rgm_email','manually_edited','closed_at','source_quarter','last_imported_at','updated_at','detachment_id','edited_at'])) order by s.id), '[]'::jsonb)
    from public.mcdo_stores s $f$;
create function pg_temp.before(p_ids uuid[]) returns jsonb language sql as $f$
  select jsonb_agg((select jsonb_object_agg(e.k, e.v) from jsonb_each(to_jsonb(s)) e(k, v)
          where e.k = any(array['id','store_code','store_name','region','pc','om_name','om_phone','om_email','oc_name','oc_phone','oc_email','rgm_name',
                                'rgm_contact','rgm_email','closed_at','manually_edited','source_quarter','last_imported_at','updated_at'])) order by s.id)
    from public.mcdo_stores s where s.id = any(p_ids) $f$;
create function pg_temp.ins(p_id uuid, p_code text, p_name text) returns jsonb language sql as $f$
  select jsonb_build_object('id', p_id, 'store_code', p_code, 'store_name', p_name, 'region', 'NCR', 'pc', 'PC1', 'om_name', 'New OM', 'om_phone', '0917', 'om_email', 'om@pgtap.test',
    'oc_name', null, 'oc_phone', null, 'oc_email', null, 'rgm_name', null, 'rgm_contact', null, 'rgm_email', null, 'source_quarter', '2026Q4',
    'last_imported_at', '2026-12-04T01:02:03.123456+00:00') $f$;
create function pg_temp.latest() returns uuid language sql as $f$
  select id from public.mcdo_store_imports where status = 'committed' order by committed_at desc nulls last, id desc limit 1 $f$;
create function pg_temp.imp(n int) returns uuid language sql as $f$ select ('a1a1a1a1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.st(n int) returns uuid language sql as $f$ select ('51515151-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- the call, with the newest committed import as the app would have read it
-- the admin who confirms (active, admin-tier: the Undo actor below), the audit context the app sends, and a well-formed ImportNoticesV1
create function pg_temp.au() returns jsonb language sql as $f$ select jsonb_build_object('actor_email', 'Commit.Admin@pgtap.test', 'actor_role', 'admin', 'ip', '203.0.113.7', 'user_agent', 'pgtap-commit') $f$;
create function pg_temp.nt() returns jsonb language sql as $f$ select jsonb_build_object('v', 1, 'quarter', '2026Q4',
  'contact', jsonb_build_array(jsonb_build_object('detachmentId', 'd1d1d1d1-0000-4000-8000-000000000001', 'stores', jsonb_build_array(jsonb_build_object('storeId', '51515151-0000-4000-8000-000000000001', 'storeCode', 'IC001', 'storeName', 'pgTAP Imp Store 1', 'fields', jsonb_build_array('rgm_name'))))),
  'closed', jsonb_build_array('51515151-0000-4000-8000-000000000003'),
  'droppedColumns', jsonb_build_array(jsonb_build_object('field', 'om_phone', 'blanked', 2, 'alsoMissingLastImport', false)),
  'layoutSuspect', jsonb_build_array(jsonb_build_object('sheet', 'Sheet 1', 'storeCount', 3))) $f$;
create function pg_temp.c2(p_import uuid, p_attempt uuid, p_rev int, p_snap jsonb, p_ins jsonb, p_writes jsonb, p_latest uuid, p_actor uuid, p_audit jsonb, p_notices jsonb) returns jsonb language sql as $f$
  select public.mcdo_import_commit(p_import, p_attempt, p_rev, p_latest, p_snap, p_ins, p_writes, '{"new":1,"closed":1}'::jsonb, '{"present":["om_name"],"absent":[],"basis":"file"}'::jsonb, p_actor, p_audit, p_notices) $f$;
create function pg_temp.c(p_import uuid, p_attempt uuid, p_rev int, p_snap jsonb, p_ins jsonb, p_writes jsonb, p_latest uuid) returns jsonb language sql as $f$
  select pg_temp.c2(p_import, p_attempt, p_rev, p_snap, p_ins, p_writes, p_latest, 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt()) $f$;
-- the Undo call, as the app makes it (the actor is a real profile: reverted_by references profiles)
create function pg_temp.rv(p_import uuid, p_attempt uuid default 'a4a4a4a4-0000-4000-8000-0000000000a1') returns jsonb language sql as $f$ select public.mcdo_import_revert(p_import, 'a0000000-0000-4000-8000-0000000000e1', p_attempt,
  jsonb_build_object('actor_email', 'Undo.Admin@pgtap.test', 'actor_role', 'admin', 'ip', '203.0.113.9', 'user_agent', 'pgtap-agent', 'detachments_skipped', 2)) $f$;   -- the stale count of an older app is IGNORED: the function counts for itself
create temp table t_r (k text primary key, v jsonb);
grant all on t_r to service_role;

-- ---- shape and grants ------------------------------------------------------------------------------------------------------
select has_function('public', 'mcdo_import_commit', array['uuid', 'uuid', 'integer', 'uuid', 'jsonb', 'jsonb', 'jsonb', 'jsonb', 'jsonb', 'uuid', 'jsonb', 'jsonb'], 'the import commit function exists (12 arguments)');
select hasnt_function('public', 'mcdo_import_commit', array['uuid', 'uuid', 'integer', 'uuid', 'jsonb', 'jsonb', 'jsonb', 'jsonb', 'jsonb'], 'P7: the 9-argument overload is gone (no audit-free commit stays callable)');
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_commit'), 1, 'exactly one overload');
select ok((select not prosecdef and provolatile = 'v' and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc
            where oid = 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)'::regprocedure), 'SECURITY INVOKER, VOLATILE, search_path and lock_timeout pinned');
select ok(has_function_privilege('service_role', 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'EXECUTE'), 'service_role holds EXECUTE');
select ok(not has_function_privilege('anon', 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'EXECUTE'), 'anon and authenticated hold no EXECUTE');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)'::regprocedure and a.grantee = 0), 'PUBLIC holds no EXECUTE');
select has_column('public', 'mcdo_store_imports', 'payload_rev', 'payload_rev exists');
select has_column('public', 'mcdo_store_imports', 'commit_attempt', 'commit_attempt exists');
select is((select column_default from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name = 'payload_rev'), '0', 'payload_rev defaults to 0');
select is((select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports'
             and column_name in ('notices', 'notices_done', 'notices_emailed', 'notices_claim', 'notices_claimed_at', 'notices_sent_at')), 6, 'the six outbox columns exist');
select ok((select data_type = 'ARRAY' and is_nullable = 'NO' and column_default like '%{}%' from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name = 'notices_done')
          and (select data_type = 'ARRAY' and is_nullable = 'NO' and column_default like '%{}%' from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name = 'notices_emailed'),
          'notices_done and notices_emailed are integer[] not null default empty');
-- the Undo trigger: a BEFORE UPDATE row trigger with a WHEN, its function INVOKER with both pins, service_role only
select ok((select t.tgenabled = 'O' and (t.tgtype & 31) = 19 and t.tgqual is not null and t.tgfoid = 'public.mcdo_store_imports_notices_on_revert()'::regprocedure
             from pg_trigger t where t.tgrelid = 'public.mcdo_store_imports'::regclass and t.tgname = 'mcdo_store_imports_notices_on_revert_trg'), 'P9 catalog: the Undo trigger is enabled, BEFORE UPDATE, FOR EACH ROW, with a WHEN condition');
select ok((select not prosecdef and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc where oid = 'public.mcdo_store_imports_notices_on_revert()'::regprocedure)
          and has_function_privilege('service_role', 'public.mcdo_store_imports_notices_on_revert()', 'EXECUTE') and not has_function_privilege('anon', 'public.mcdo_store_imports_notices_on_revert()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.mcdo_store_imports_notices_on_revert()', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = 'public.mcdo_store_imports_notices_on_revert()'::regprocedure and a.grantee = 0),
          'P9 catalog: the Undo trigger function is SECURITY INVOKER with both pins and service_role only');

-- fence (B2): a BEFORE UPDATE row trigger, enabled, and its function is INVOKER with pinned search_path / lock_timeout and service_role only
select has_trigger('public', 'mcdo_store_imports', 'mcdo_store_imports_fence_trg', 'the fence trigger exists on mcdo_store_imports');
select ok((select t.tgenabled = 'O' and (t.tgtype & 31) = 19 and t.tgfoid = 'public.mcdo_store_imports_fence()'::regprocedure
             from pg_trigger t where t.tgrelid = 'public.mcdo_store_imports'::regclass and t.tgname = 'mcdo_store_imports_fence_trg'), 'the fence trigger is enabled, BEFORE UPDATE, FOR EACH ROW');
select ok((select not prosecdef and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc where oid = 'public.mcdo_store_imports_fence()'::regprocedure)
          and (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_store_imports_fence') = 1, 'the fence function is one SECURITY INVOKER overload with search_path and lock_timeout pinned');
select ok(has_function_privilege('service_role', 'public.mcdo_store_imports_fence()', 'EXECUTE') and not has_function_privilege('anon', 'public.mcdo_store_imports_fence()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.mcdo_store_imports_fence()', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = 'public.mcdo_store_imports_fence()'::regprocedure and a.grantee = 0), 'the fence function: service_role only, no anon / authenticated / PUBLIC EXECUTE');
-- revert (B2, D1 of the plan): same attributes as the commit function
select has_function('public', 'mcdo_import_revert', array['uuid', 'uuid', 'uuid', 'jsonb'], 'the import revert function exists');
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_revert'), 1, 'revert: exactly one overload');
select ok((select not prosecdef and provolatile = 'v' and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc
            where oid = 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)'::regprocedure), 'revert: SECURITY INVOKER, VOLATILE, search_path and lock_timeout pinned');
select ok(has_function_privilege('service_role', 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)', 'EXECUTE'), 'revert: service_role holds EXECUTE');
select ok(not has_function_privilege('anon', 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)', 'EXECUTE'), 'revert: anon and authenticated hold no EXECUTE');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)'::regprocedure and a.grantee = 0), 'revert: PUBLIC holds no EXECUTE');

set local role anon;
select throws_ok($$ select public.mcdo_import_revert('a1a1a1a1-0000-4000-8000-000000000021', null, null, null) $$, '42501', null, 'revert: anon cannot call it');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_import_revert('a1a1a1a1-0000-4000-8000-000000000021', null, null, null) $$, '42501', null, 'revert: authenticated cannot call it');
reset role;

set local role anon;
select throws_ok($$ select public.mcdo_import_commit('a1a1a1a1-0000-4000-8000-000000000001', 'a2a2a2a2-0000-4000-8000-000000000001', 0, null, '[]', '[]', '[]', '{}', '{}', null, null, null) $$, '42501', null, 'anon cannot call it');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_import_commit('a1a1a1a1-0000-4000-8000-000000000001', 'a2a2a2a2-0000-4000-8000-000000000001', 0, null, '[]', '[]', '[]', '{}', '{}', null, null, null) $$, '42501', null, 'authenticated cannot call it');
reset role;

-- ---- behaviour, as service_role --------------------------------------------------------------------------------------------
set local role service_role;

select throws_ok($$ select pg_temp.c('a1a1a1a1-0000-4000-8000-000000000999', 'a2a2a2a2-0000-4000-8000-000000000001', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest()) $$,
  'P0002', null, 'unknown_import: an import id that does not exist raises P0002');

-- committed: 1 insert, 1 content write that recodes a LINKED store, 1 stamp, 1 close, 1 reopen (closed_at null), 1 blanked contact (om_name null)
insert into t_r select 'before', pg_temp.before(array[pg_temp.st(1), pg_temp.st(2), pg_temp.st(3), pg_temp.st(4)]);
insert into t_r select 'c1', pg_temp.c(pg_temp.imp(1), 'a2a2a2a2-0000-4000-8000-000000000001', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000101', 'IC101', 'pgTAP Imp New Store')),
  jsonb_build_array(
    jsonb_build_object('id', pg_temp.st(1), 'set', jsonb_build_object('store_code', 'IC001R', 'om_name', 'New OM1', 'source_quarter', '2026Q4', 'last_imported_at', '2026-12-04T01:02:03.123456+00:00', 'updated_at', '2026-12-04T01:02:03.123456+00:00')),
    jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('source_quarter', '2026Q4', 'last_imported_at', '2026-12-04T01:02:03.123456+00:00')),
    jsonb_build_object('id', pg_temp.st(3), 'set', jsonb_build_object('closed_at', '2026-12-04T01:02:03.123456+00:00')),
    jsonb_build_object('id', pg_temp.st(4), 'set', jsonb_build_object('closed_at', null, 'om_name', null))),
  pg_temp.latest());
select is((select v->>'status' from t_r where k = 'c1'), 'committed', 'committed: the call answers committed');
select is((select store_name || '/' || source_quarter from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000101'), 'pgTAP Imp New Store/2026Q4', 'committed: the insert landed with its source_quarter');
select ok((select last_imported_at is not null from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000101'), 'committed: the insert carries its last_imported_at');
select is((select store_code || '/' || om_name from public.mcdo_stores where id = pg_temp.st(1)), 'IC001R/New OM1', 'committed: the content write landed');
select is((select store_code from public.detachments where id = 'd1d1d1d1-0000-4000-8000-000000000001'), 'IC001R', 'committed: the linked post''s store_code followed the recode');
select ok((select source_quarter = '2026Q4' and last_imported_at is not null and om_name = 'Keep OM' from public.mcdo_stores where id = pg_temp.st(2)), 'committed: the stamp landed with its source_quarter and a non-null last_imported_at; content untouched');
select ok((select closed_at is not null from public.mcdo_stores where id = pg_temp.st(3)), 'committed: the close landed');
select ok((select closed_at is null from public.mcdo_stores where id = pg_temp.st(4)), 'committed: a closed store written closed_at null is OPEN (present-with-null reaches the row)');
select ok((select om_name is null from public.mcdo_stores where id = pg_temp.st(4)), 'committed: a non-null contact field written null is NULL (an applied blank)');
select ok((select status = 'committed' and commit_attempt = 'a2a2a2a2-0000-4000-8000-000000000001' and counts = '{"new":1,"closed":1}'::jsonb and committed_at is not null
                  and columns_present->>'basis' = 'file' from public.mcdo_store_imports where id = pg_temp.imp(1)), 'committed: the import row is committed with this attempt, its counts and columns_present');
select is((select v->>'committed_at' from t_r where k = 'c1')::timestamptz, (select committed_at from public.mcdo_store_imports where id = pg_temp.imp(1)), 'committed: the answer carries the stored committed_at');
-- P1 allow: catches a Confirm whose lost answer leaves no history row (the app wrote it only after reading the answer)
select ok((select count(*) = 1 and bool_and(actor_id = 'a0000000-0000-4000-8000-0000000000e1' and actor_email = 'commit.admin@pgtap.test' and actor_role = 'admin' and resource_type = 'mcdo_store_import'
                  and ip = '203.0.113.7' and user_agent = 'pgtap-commit' and metadata = '{"quarter":"2026Q4","counts":{"new":1,"closed":1}}'::jsonb)
          from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(1)::text),
  'P1: a committed import has exactly one mcdo_import.commit row: actor id, lowercased email, role, resource, metadata {quarter, counts}');
-- P5 allow: catches a commit whose notices are owed but unrecorded
select ok((select notices = pg_temp.nt() and notices_done = '{}' and notices_emailed = '{}' and notices_claim is null and notices_claimed_at is null and notices_sent_at is null
             from public.mcdo_store_imports where id = pg_temp.imp(1)),
  'P5: the committed row holds p_notices exactly, notices_done / notices_emailed empty, claim and sent null');

-- undo_record_exact: the Undo record is what the locked rows held, in exactly the StoreBefore shape
select is((select pre_image->'updated' from public.mcdo_store_imports where id = pg_temp.imp(1)), (select v from t_r where k = 'before'), 'undo_record_exact: updated = the locked before-rows');
select ok((select bool_and((select count(*) from jsonb_object_keys(e)) = 19) from jsonb_array_elements((select pre_image->'updated' from public.mcdo_store_imports where id = pg_temp.imp(1))) e), 'undo_record_exact: every updated entry has exactly the 19 StoreBefore keys');
select is((select (e->>'closed_at')::timestamptz from jsonb_array_elements((select pre_image->'updated' from public.mcdo_store_imports where id = pg_temp.imp(1))) e where e->>'id' = pg_temp.st(4)::text),
          '2026-01-01T00:00:00Z'::timestamptz, 'undo_record_exact: the reopened store''s OLD closed_at is in updated');
select is((select pre_image->'inserted' from public.mcdo_store_imports where id = pg_temp.imp(1)), '["51515151-0000-4000-8000-000000000101"]'::jsonb, 'undo_record_exact: inserted = the insert ids');
select is((select pre_image->'detachments' from public.mcdo_store_imports where id = pg_temp.imp(1)),
          jsonb_build_array(jsonb_build_object('id', 'd1d1d1d1-0000-4000-8000-000000000001', 'store_code', 'IC001', 'store_id', pg_temp.st(1))), 'undo_record_exact: detachments holds the post''s OLD code and the recoded store');
select ok((select (pre_image->>'version')::int = 1 and (pre_image->>'firstAttemptAt')::timestamptz = committed_at from public.mcdo_store_imports where id = pg_temp.imp(1)), 'undo_record_exact: version 1, firstAttemptAt = the committed_at the database took');

-- not_preview + replay_same_attempt
insert into t_r select 'np', pg_temp.c(pg_temp.imp(1), 'a2a2a2a2-0000-4000-8000-000000000002', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('om_name', 'Changed By Second')))::jsonb, pg_temp.latest());
select is((select v->>'status' || '/' || (v->>'import_status') from t_r where k = 'np'), 'not_preview/committed', 'not_preview: a second call by ANOTHER attempt on the committed row is refused');
select is((select om_name from public.mcdo_stores where id = pg_temp.st(2)), 'Keep OM', 'not_preview: nothing was written');
insert into t_r select 'rp', pg_temp.c2(pg_temp.imp(1), 'a2a2a2a2-0000-4000-8000-000000000001', 0, '[]'::jsonb, '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('om_name', 'Changed By Replay')))::jsonb, null, 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"quarter":"REPLAY"}'::jsonb);
select is((select v->>'status' from t_r where k = 'rp'), 'committed', 'replay_same_attempt: the same attempt on its committed row answers committed (a lost answer is recovered)');
select is((select (v->>'committed_at')::timestamptz from t_r where k = 'rp'), (select committed_at from public.mcdo_store_imports where id = pg_temp.imp(1)), 'replay_same_attempt: with the stored committed_at');
select is((select om_name from public.mcdo_stores where id = pg_temp.st(2)), 'Keep OM', 'replay_same_attempt: nothing is written the second time');
-- P2: catches a duplicate history row (or replaced notices) when a lost answer is replayed
select ok((select count(*) = 1 from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(1)::text)
          and (select notices = pg_temp.nt() and notices_done = '{}' from public.mcdo_store_imports where id = pg_temp.imp(1)),
  'P2: the same-attempt replay (even with other notices) leaves ONE history row and the stored notices unchanged');
-- P3 (not_preview): catches history or notices written for a second attempt on a committed import
select ok((select count(*) = 1 from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(1)::text)
          and (select notices = pg_temp.nt() and notices_done = '{}' from public.mcdo_store_imports where id = pg_temp.imp(1)),
  'P3: not_preview (another attempt on the committed import) adds no history row and leaves notices / notices_done unchanged');

-- stale_on_written_row: a written store was closed after the plan read it
insert into t_r select 's_snap', pg_temp.snap();
update public.mcdo_stores set closed_at = '2026-02-02T00:00:00Z' where id = pg_temp.st(5);
insert into t_r select 'sw', pg_temp.c(pg_temp.imp(2), 'a2a2a2a2-0000-4000-8000-000000000003', 0, (select v from t_r where k = 's_snap'), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(5), 'set', jsonb_build_object('om_name', 'From Stale Plan'))), pg_temp.latest());
select is((select v->>'status' from t_r where k = 'sw'), 'stale', 'stale_on_written_row: a written row changed since the read answers stale');
select ok((select om_name = 'OM5' from public.mcdo_stores where id = pg_temp.st(5)), 'stale_on_written_row: nothing written');
select ok((select status = 'preview' and pre_image is null and commit_attempt is null from public.mcdo_store_imports where id = pg_temp.imp(2)), 'stale_on_written_row: the import is still a preview with no pre_image');

-- stale_on_untouched_row: the closure denominator moved
insert into t_r select 'u_snap', pg_temp.snap();
update public.mcdo_stores set closed_at = null where id = pg_temp.st(6);
insert into t_r select 'su', pg_temp.c(pg_temp.imp(3), 'a2a2a2a2-0000-4000-8000-000000000004', 0, (select v from t_r where k = 'u_snap'), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('om_name', 'From Stale Plan'))), pg_temp.latest());
select is((select v->>'status' from t_r where k = 'su'), 'stale', 'stale_on_untouched_row: an untouched store reopened after the read answers stale');
select is((select om_name from public.mcdo_stores where id = pg_temp.st(2)), 'Keep OM', 'stale_on_untouched_row: nothing written');
select is((select count(*)::int from public.mcdo_stores where id = pg_temp.st(6) and closed_at is null), 1, 'stale_on_untouched_row: the reopen is the other editor''s, not undone');

-- stale_after_other_import: two partial files each add the same store name under a different code
insert into t_r select 'o_snap', pg_temp.snap();
insert into t_r select 'o_latest', to_jsonb(pg_temp.latest());
insert into t_r select 'ox', pg_temp.c(pg_temp.imp(4), 'a2a2a2a2-0000-4000-8000-000000000005', 0, (select v from t_r where k = 'o_snap'),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000201', 'IC201', 'pgTAP Imp Dup Name')), '[]', pg_temp.latest());
insert into t_r select 'oy', pg_temp.c(pg_temp.imp(5), 'a2a2a2a2-0000-4000-8000-000000000006', 0, (select v from t_r where k = 'o_snap'),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000202', 'IC202', 'pgTAP Imp Dup Name')), '[]', (select (v #>> '{}')::uuid from t_r where k = 'o_latest'));
select is((select v->>'status' from t_r where k = 'ox'), 'committed', 'stale_after_other_import: import X commits its new store');
select is((select v->>'status' from t_r where k = 'oy'), 'stale', 'stale_after_other_import: import Y, planned on the pre-X list, is stale');
select is((select count(*)::int from public.mcdo_stores where lower(store_name) = 'pgtap imp dup name'), 1, 'stale_after_other_import: the name exists once');

-- stale_on_latest_import: the newest committed import moved (or the app read none) while the stores read are identical
insert into t_r select 'sl', pg_temp.c(pg_temp.imp(6), 'a2a2a2a2-0000-4000-8000-000000000007', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('om_name', 'From Older File'))), null);
select is((select v->>'status' from t_r where k = 'sl'), 'stale', 'stale_on_latest_import: p_latest_import_id null while an import is committed answers stale (null-safe compare)');
insert into t_r select 'sl2', pg_temp.c(pg_temp.imp(6), 'a2a2a2a2-0000-4000-8000-000000000007', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('om_name', 'From Older File'))), pg_temp.imp(19));
select is((select v->>'status' from t_r where k = 'sl2'), 'stale', 'stale_on_latest_import: another import id answers stale');
select is((select om_name from public.mcdo_stores where id = pg_temp.st(2)), 'Keep OM', 'stale_on_latest_import: nothing written');

-- payload_changed: Revise bumped payload_rev after the plan was read
update public.mcdo_store_imports set payload_rev = payload_rev + 1 where id = pg_temp.imp(7);
insert into t_r select 'pc', pg_temp.c(pg_temp.imp(7), 'a2a2a2a2-0000-4000-8000-000000000008', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(9), 'set', jsonb_build_object('om_name', 'From Old Payload'))), pg_temp.latest());
select is((select v->>'status' from t_r where k = 'pc'), 'payload_changed', 'payload_changed: a payload revised after the read answers payload_changed');
select is((select om_name from public.mcdo_stores where id = pg_temp.st(9)), 'OM9', 'payload_changed: nothing written');
select throws_ok($$ select pg_temp.c(pg_temp.imp(7), 'a2a2a2a2-0000-4000-8000-000000000008', null, pg_temp.snap(), '[]', '[]', pg_temp.latest()) $$, '22023', null, 'a null payload revision is refused (22023)');
select throws_ok($$ select pg_temp.c(pg_temp.imp(7), null, 1, pg_temp.snap(), '[]', '[]', pg_temp.latest()) $$, '22023', null, 'a null attempt is refused (22023)');

-- atomic_on_failure: the insert lands, then the UPDATE collides with mcdo_stores_code_name_uq; the whole call rolls back
select throws_ok($$ select pg_temp.c(pg_temp.imp(8), 'a2a2a2a2-0000-4000-8000-000000000009', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000301', 'IC301', 'pgTAP Imp Atomic New')),
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(7), 'set', jsonb_build_object('store_code', 'IC008', 'store_name', 'pgTAP Imp Store 8 (atomic clash)'))), pg_temp.latest()) $$,
  '23505', null, 'atomic_on_failure: a colliding write raises 23505');
select is((select count(*)::int from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000301'), 0, 'atomic_on_failure: the earlier insert of the same call is NOT visible');
select ok((select status = 'preview' and pre_image is null and commit_attempt is null from public.mcdo_store_imports where id = pg_temp.imp(8)), 'atomic_on_failure: the import is still a preview');

-- legacy_partial: another preview holds a pre-image (an outstanding half-applied import of the old app)
-- (these fixtures write pre_image on preview / committed rows, which the fence refuses by design: switched off for this section only)
reset role;
alter table public.mcdo_store_imports disable trigger mcdo_store_imports_fence_trg;
set local role service_role;
update public.mcdo_store_imports set pre_image = jsonb_build_object('version', 1, 'inserted', '[]'::jsonb, 'updated', '[]'::jsonb, 'firstAttemptAt', clock_timestamp() + interval '1 hour')
  where id = pg_temp.imp(20);
insert into t_r select 'lp', pg_temp.c(pg_temp.imp(9), 'a2a2a2a2-0000-4000-8000-000000000010', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(2), 'set', jsonb_build_object('om_name', 'From Blocked Import'))), pg_temp.latest());
select is((select v->>'status' from t_r where k = 'lp'), 'legacy_partial', 'legacy_partial: a preview holding a pre-image blocks every confirm');
select is((select om_name from public.mcdo_stores where id = pg_temp.st(2)), 'Keep OM', 'legacy_partial: nothing written');
-- no carriedFrom exception: the legacy app can still retry a carried preview (same import id) and half-apply it, and that write would become the Undo baseline
update public.mcdo_store_imports set pre_image = pre_image || jsonb_build_object('carriedFrom', jsonb_build_array(pg_temp.imp(20)::text)) where id = pg_temp.imp(1);
insert into t_r select 'lc', pg_temp.c(pg_temp.imp(15), 'a2a2a2a2-0000-4000-8000-000000000015', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
select is((select v->>'status' from t_r where k = 'lc'), 'legacy_partial', 'legacy_partial: a preview listed in a committed import''s carriedFrom still blocks (a carried preview can be retried by the legacy app)');
-- same when the carrier was reverted
update public.mcdo_store_imports set status = 'reverted' where id = pg_temp.imp(1);
insert into t_r select 'lr', pg_temp.c(pg_temp.imp(18), 'a2a2a2a2-0000-4000-8000-000000000018', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
select is((select v->>'status' from t_r where k = 'lr'), 'legacy_partial', 'legacy_partial: a preview carried by a REVERTED import still blocks');
update public.mcdo_store_imports set status = 'committed' where id = pg_temp.imp(1);
-- no time cutoff: an older in-flight legacy attempt (first attempt before the newest committed import, not carried) still blocks, else its late store write becomes the Undo baseline
update public.mcdo_store_imports set pre_image = pre_image - 'carriedFrom' where id = pg_temp.imp(1);
update public.mcdo_store_imports set pre_image = pre_image || jsonb_build_object('firstAttemptAt', '2000-01-01T00:00:00Z'::timestamptz) where id = pg_temp.imp(20);
insert into t_r select 'ls', pg_temp.c(pg_temp.imp(16), 'a2a2a2a2-0000-4000-8000-000000000016', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
select is((select v->>'status' from t_r where k = 'ls'), 'legacy_partial', 'legacy_partial: a preview started before the newest committed import still blocks (no time cutoff)');
update public.mcdo_store_imports set pre_image = null where id = pg_temp.imp(20);
reset role;
alter table public.mcdo_store_imports enable trigger mcdo_store_imports_fence_trg;
set local role service_role;

-- P3: catches history or notices recorded for an import that never happened (stale, payload_changed and legacy_partial answers write nothing)
select ok(not exists (select 1 from public.audit_log where action = 'mcdo_import.commit'
                       and resource_id in (pg_temp.imp(2)::text, pg_temp.imp(3)::text, pg_temp.imp(5)::text, pg_temp.imp(6)::text, pg_temp.imp(7)::text, pg_temp.imp(9)::text, pg_temp.imp(15)::text, pg_temp.imp(16)::text, pg_temp.imp(18)::text))
          and (select bool_and(notices is null and status = 'preview' and notices_sent_at is null) from public.mcdo_store_imports
                where id in (pg_temp.imp(2), pg_temp.imp(3), pg_temp.imp(5), pg_temp.imp(6), pg_temp.imp(7), pg_temp.imp(9), pg_temp.imp(15), pg_temp.imp(16))),
  'P3: stale / payload_changed / legacy_partial answers leave zero commit history rows and notices null');

-- uppercase_insert_id: a valid UUID supplied in uppercase is inserted lowercase; the Undo record must hold that same canonical form (revertImport matches ids exactly)
insert into t_r select 'up', pg_temp.c(pg_temp.imp(17), 'a2a2a2a2-0000-4000-8000-000000000017', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000501', 'IC501', 'pgTAP Imp Upper Id') || '{"id":"5151515A-0000-4000-8000-00000000050B"}'::jsonb), '[]', pg_temp.latest());
select is((select v->>'status' from t_r where k = 'up'), 'committed', 'uppercase_insert_id: the insert commits');
select is((select pre_image->'inserted' from public.mcdo_store_imports where id = pg_temp.imp(17)), '["5151515a-0000-4000-8000-00000000050b"]'::jsonb, 'uppercase_insert_id: the Undo record holds the lowercase id the row got');

-- bad_payload: each is refused with 22023 and writes nothing
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('detachment_id', null))), pg_temp.latest()) $$, '22023', null, 'bad_payload: a set naming detachment_id');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('edited_by', null))), pg_temp.latest()) $$, '22023', null, 'bad_payload: a set naming edited_by');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', '{}'::jsonb)), pg_temp.latest()) $$, '22023', null, 'bad_payload: an empty set');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', '51515151-0000-4000-8000-000000000999', 'set', jsonb_build_object('om_name', 'x'))), pg_temp.latest()) $$, '22023', null, 'bad_payload: a write id not in the snapshot');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins(pg_temp.st(10), 'IC401', 'pgTAP Imp Clash New')), '[]', pg_temp.latest()) $$, '22023', null, 'bad_payload: an insert id equal to a snapshot id');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'x')), jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'y'))), pg_temp.latest()) $$,
  '22023', null, 'bad_payload: a duplicate write id');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000402', 'IC402', 'pgTAP Imp No Quarter') - 'source_quarter'), '[]', pg_temp.latest()) $$, '22023', null, 'bad_payload: an insert missing source_quarter');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000403', 'IC403', 'pgTAP Imp Extra Key') || '{"closed_at":null}'::jsonb), '[]', pg_temp.latest()) $$, '22023', null, 'bad_payload: an insert with an extra closed_at');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000404', 'IC404', 'pgTAP Imp Twin'), pg_temp.ins('51515151-0000-4000-8000-000000000404', 'IC405', 'pgTAP Imp Twin 2')), '[]', pg_temp.latest()) $$,
  '22023', null, 'bad_payload: a duplicate insert id');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, (select jsonb_agg(e - 'closed_at') from jsonb_array_elements(pg_temp.snap()) e), '[]', '[]', pg_temp.latest()) $$,
  '22023', null, 'bad_payload: a snapshot element missing closed_at');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, (select jsonb_agg(e || '{"agency":"x"}'::jsonb) from jsonb_array_elements(pg_temp.snap()) e), '[]', '[]', pg_temp.latest()) $$,
  '22023', null, 'bad_payload: a snapshot element with a key outside the projection');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins(pg_temp.st(10), 'IC406', 'pgTAP Imp Write Is Insert')), jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'x'))), pg_temp.latest()) $$,
  '22023', null, 'bad_payload: an id both inserted and written');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000407', 'IC407', 'pgTAP Imp Object Email') || '{"om_email":{"a":1}}'::jsonb), '[]', pg_temp.latest()) $$,
  '22023', null, 'bad_payload: an insert with an object in a text column');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_email', jsonb_build_object('a', 1)))), pg_temp.latest()) $$,
  '22023', null, 'bad_payload: a set with an object in a text column');
select throws_ok($$ select pg_temp.c(pg_temp.imp(10), 'a2a2a2a2-0000-4000-8000-000000000011', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('manually_edited', 'yes'))), pg_temp.latest()) $$,
  '22023', null, 'bad_payload: a set with a non-boolean manually_edited');
select ok((select om_name = 'OM10' from public.mcdo_stores where id = pg_temp.st(10)) and (select status = 'preview' and pre_image is null from public.mcdo_store_imports where id = pg_temp.imp(10))
          and not exists (select 1 from public.mcdo_stores where store_code in ('IC401', 'IC402', 'IC403', 'IC404', 'IC405', 'IC406', 'IC407')), 'bad_payload: nothing was written by any refused call');

-- ---- audit + notices (#3152): P4 deny, P5 bad notices, P6 (#2967), P8 atomic audit, P9 trigger ------------------------------------------------
reset role;
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload)
  select pg_temp.imp(n), '2026Q4', 'preview', '[]'::jsonb from unnest(array[33, 34, 35, 36, 37, 40]) n;
set local role service_role;

-- P4 deny: catches a commit recorded under a demoted, deactivated or unknown admin, or under a role the history must never name
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', '{"actor_role":"anonymous"}'::jsonb, pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_bad_audit', 'P4: an anonymous audit role is refused');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', '{"actor_role":"system"}'::jsonb, pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_bad_audit', 'P4: a system audit role is refused');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', null, pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_bad_audit', 'P4: a missing audit context is refused');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), null, pg_temp.au(), pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_bad_audit', 'P4: a missing actor is refused');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000ff', pg_temp.au(), pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_actor_not_admin', 'P4: an actor with no profile is refused');
reset role;
update public.profiles set status = 'inactive' where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_actor_not_admin', 'P4: a deactivated admin (roles kept) is refused');
reset role;
update public.profiles set status = 'active', roles = array['supervisor'] where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select pg_temp.c2(pg_temp.imp(33), 'a2a2a2a2-0000-4000-8000-000000000101', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Denied Actor'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_actor_not_admin', 'P4: an active profile that is no longer admin-tier is refused');
reset role;
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select ok((select status = 'preview' and pre_image is null and commit_attempt is null and notices is null from public.mcdo_store_imports where id = pg_temp.imp(33))
          and (select om_name = 'OM10' from public.mcdo_stores where id = pg_temp.st(10))
          and not exists (select 1 from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(33)::text),
  'P4: after every refusal the import is still a preview, the store is unchanged and no history row exists');

-- P5 deny: catches a commit whose owed notices are unreadable by every later reader
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), '[]'::jsonb) $$,
  '22023', null, 'P5: p_notices that is not an object is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), null) $$,
  '22023', null, 'P5: a null p_notices is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"v":2}'::jsonb) $$,
  '22023', null, 'P5: v other than 1 is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() - 'contact') $$,
  '22023', null, 'P5: a missing contact array is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"layoutSuspect":{}}'::jsonb) $$,
  '22023', null, 'P5: layoutSuspect that is not an array is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"closed":["51515151-0000-4000-8000-000000000003", 7]}'::jsonb) $$,
  '22023', null, 'P5: a closed element that is not a store id string is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"quarter":5}'::jsonb) $$,
  '22023', null, 'P5: a quarter that is not a string is refused (22023)');
-- P5 deny (R1-B4): catches a commit whose notices record holds an element the delivery reader rejects, which leaves even its valid notices owed forever (and blocks the rollback)
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"contact":[null]}'::jsonb) $$,
  '22023', null, 'P5: a null contact element next to a valid closed list is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || jsonb_build_object('contact', jsonb_build_array(jsonb_build_object('detachmentId', 'd1d1d1d1-0000-4000-8000-000000000001', 'stores', jsonb_build_array(jsonb_build_object('storeCode', 'IC001', 'storeName', 'x', 'fields', jsonb_build_array('rgm_name'))))))) $$,
  '22023', null, 'P5: a contact store without its storeId is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"closed":["not-a-uuid"]}'::jsonb) $$,
  '22023', null, 'P5: a closed element that is a string but not a store id is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"droppedColumns":[{"field":"om_phone","blanked":1.5,"alsoMissingLastImport":false}]}'::jsonb) $$,
  '22023', null, 'P5: a droppedColumns element with a fractional blanked count is refused (22023)');
-- P5 deny (R2-B2, R2-B5): catches a notices record the reader rejects whole (a field key outside IMPORT_FIELDS) and a store id the reader's exact-string lookup misses (uppercase: delivered, nothing sent)
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), replace(pg_temp.nt()::text, '"rgm_name"', '"no_such_field"')::jsonb) $$,
  '22023', null, 'P5: a contact field outside IMPORT_FIELDS is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), pg_temp.nt() || '{"droppedColumns":[{"field":"no_such_field","blanked":1,"alsoMissingLastImport":false}]}'::jsonb) $$,
  '22023', null, 'P5: a droppedColumns field outside IMPORT_FIELDS is refused (22023)');
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au(), replace(pg_temp.nt()::text, '51515151-0000-4000-8000-000000000001', '51515151-0000-4000-8000-00000000000A')::jsonb) $$,
  '22023', null, 'P5: an uppercase contact storeId is refused (22023)');
-- P4 deny (R1-B7): catches a history row naming a role the actor no longer holds (the app read super_admin, a demotion to department_manager landed before the profile lock; both pass the admin-tier check)
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', '{"actor_role":"super_admin"}'::jsonb, pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_actor_not_admin', 'P4: an audit role the locked profile does not hold (admin-tier, but not its role) is refused');
-- P4 deny (R2-B3): catches a NULL element in the profile's roles skipping the audit-role check (= ANY returns NULL, NOT NULL is NULL)
reset role;
update public.profiles set roles = array['admin', null]::text[] where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select pg_temp.c2(pg_temp.imp(34), 'a2a2a2a2-0000-4000-8000-000000000102', 0, pg_temp.snap(), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Bad Notices'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', '{"actor_role":"super_admin"}'::jsonb, pg_temp.nt()) $$,
  'P0001', 'mcdo_import_commit_actor_not_admin', 'P4: an unheld audit role is refused when the profile roles contain a NULL');
reset role;
update public.profiles set roles = array['admin'] where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select ok((select status = 'preview' and pre_image is null and notices is null from public.mcdo_store_imports where id = pg_temp.imp(34))
          and (select om_name = 'OM10' from public.mcdo_stores where id = pg_temp.st(10))
          and not exists (select 1 from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(34)::text),
  'P5: after every refused notices shape nothing was written');

-- P6 (#2967): the snapshot says the closed store is linked to post 3, a link save then moved it to post 4 before the lock: stale, nothing written (the notice would have named post 3)
reset role;
insert into public.detachments (id, name, area, city, client_id, start_date, store_code) values
  ('d1d1d1d1-0000-4000-8000-000000000003', 'pgTAP Import Post 3', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01', null),
  ('d1d1d1d1-0000-4000-8000-000000000004', 'pgTAP Import Post 4', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01', null);
update public.mcdo_stores set detachment_id = 'd1d1d1d1-0000-4000-8000-000000000003' where id = pg_temp.st(10);
set local role service_role;
insert into t_r select 'p6_snap', pg_temp.snap();
reset role;
update public.mcdo_stores set detachment_id = 'd1d1d1d1-0000-4000-8000-000000000004' where id = pg_temp.st(10);
set local role service_role;
insert into t_r select 'p6', pg_temp.c(pg_temp.imp(35), 'a2a2a2a2-0000-4000-8000-000000000103', 0, (select v from t_r where k = 'p6_snap'), '[]',
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('closed_at', '2026-12-04T01:02:03.123456+00:00'))), pg_temp.latest());
select is((select v->>'status' from t_r where k = 'p6'), 'stale', 'P6: a closed store relinked to another post after the plan read it answers stale');
select ok((select status = 'preview' and notices is null from public.mcdo_store_imports where id = pg_temp.imp(35))
          and (select closed_at is null and detachment_id = 'd1d1d1d1-0000-4000-8000-000000000004' from public.mcdo_stores where id = pg_temp.st(10))
          and not exists (select 1 from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(35)::text),
  'P6: nothing written: still a preview, notices null, the store still open on its new post, no history row');
reset role;
update public.mcdo_stores set detachment_id = null where id = pg_temp.st(10);
set local role service_role;

-- P8: an audit insert the table refuses (role outside its check) fails the WHOLE commit: catches a committed import with no history row
-- (the actor's profile holds the odd role too: the label must be one the locked profile holds, so the refusal under test is the table's check, not the role gate)
reset role;
update public.profiles set roles = array['admin', 'not_a_role'] where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select pg_temp.c2(pg_temp.imp(36), 'a2a2a2a2-0000-4000-8000-000000000104', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000701', 'IC701', 'pgTAP Imp Audit Fail')),
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(10), 'set', jsonb_build_object('om_name', 'From Failed Audit'))), pg_temp.latest(), 'a0000000-0000-4000-8000-0000000000e1', pg_temp.au() || '{"actor_role":"not_a_role"}'::jsonb, pg_temp.nt()) $$,
  '23514', null, 'P8: a refused audit insert fails the commit');
select ok((select status = 'preview' and pre_image is null and commit_attempt is null and notices is null and committed_at is null from public.mcdo_store_imports where id = pg_temp.imp(36))
          and (select om_name = 'OM10' from public.mcdo_stores where id = pg_temp.st(10))
          and not exists (select 1 from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000701')
          and not exists (select 1 from public.audit_log where action = 'mcdo_import.commit' and resource_id = pg_temp.imp(36)::text),
  'P8: after the failed audit insert the import is still a preview, the store write and the insert were rolled back, notices null, no history row');
reset role;
update public.profiles set roles = array['admin'] where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;

-- P9 (trigger): the Undo cancels what is still owed; catches the notices of an undone import being sent after Undo
insert into t_r select 'p9c', pg_temp.c(pg_temp.imp(37), 'a2a2a2a2-0000-4000-8000-000000000105', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
update public.mcdo_store_imports set notices_claim = 'a5a5a5a5-0000-4000-8000-000000000001', notices_claimed_at = now(), notices_done = '{1}', notices_emailed = '{0}' where id = pg_temp.imp(37);
update public.mcdo_store_imports set status = 'reverted', reverted_at = now() where id = pg_temp.imp(37);
select ok((select notices_sent_at is not null and notices_claim is null and notices_claimed_at is null and notices_emailed = '{}' and notices_done = '{1}' and notices = pg_temp.nt()
             from public.mcdo_store_imports where id = pg_temp.imp(37)),
  'P9: committed -> reverted with an owed outbox sets notices_sent_at and clears claim and emailed marker (progress and notices kept)');
-- no outbox: untouched (every commit before the migration; a delivered one keeps its own sent time)
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, committed_at) values (pg_temp.imp(38), '2026Q4', 'committed', '[]'::jsonb, now() - interval '2 years');
update public.mcdo_store_imports set status = 'reverted', reverted_at = now() where id = pg_temp.imp(38);
select ok((select notices is null and notices_sent_at is null and notices_emailed = '{}' from public.mcdo_store_imports where id = pg_temp.imp(38)),
  'P9: committed -> reverted with notices null is untouched (no sent time invented)');
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, committed_at, notices, notices_sent_at) values (pg_temp.imp(39), '2026Q4', 'committed', '[]'::jsonb, now() - interval '2 years', pg_temp.nt(), '2026-12-01T00:00:00Z');
update public.mcdo_store_imports set status = 'reverted', reverted_at = now() where id = pg_temp.imp(39);
select is((select notices_sent_at from public.mcdo_store_imports where id = pg_temp.imp(39)), '2026-12-01T00:00:00Z'::timestamptz, 'P9: an outbox already fully delivered keeps its own sent time on Undo');
-- other transitions: untouched
update public.mcdo_store_imports set notices = pg_temp.nt() where id = pg_temp.imp(40);
update public.mcdo_store_imports set status = 'discarded' where id = pg_temp.imp(40);
select ok((select notices is not null and notices_sent_at is null from public.mcdo_store_imports where id = pg_temp.imp(40)), 'P9: preview -> discarded leaves the outbox columns untouched (the trigger only fires on committed -> reverted)');

-- commit_order: committed_at strictly increases in commit order, also above a legacy row dated in the future
insert into t_r select 'co1', pg_temp.c(pg_temp.imp(11), 'a2a2a2a2-0000-4000-8000-000000000012', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
insert into t_r select 'co2', pg_temp.c(pg_temp.imp(12), 'a2a2a2a2-0000-4000-8000-000000000013', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
select ok((select (v->>'committed_at')::timestamptz from t_r where k = 'co2') > (select (v->>'committed_at')::timestamptz from t_r where k = 'co1'), 'commit_order: the second commit''s committed_at is later than the first''s');
update public.mcdo_store_imports set status = 'committed', committed_at = now() + interval '1 day' where id = pg_temp.imp(13);
insert into t_r select 'co3', pg_temp.c(pg_temp.imp(14), 'a2a2a2a2-0000-4000-8000-000000000014', 0, pg_temp.snap(), '[]', '[]', pg_temp.latest());
select ok((select (v->>'committed_at')::timestamptz from t_r where k = 'co3') > now() + interval '1 day', 'commit_order: a commit lands after a legacy committed row dated in the future');

-- ---- fence (B2): what the OLD app's delayed writes can no longer do, and what the new path still can --------------------------------------
-- fence_pre_image: the old confirm's first pre-image save (an id-only update on a row that stays preview) is refused, so it stops before its first store write
select throws_ok($$ update public.mcdo_store_imports set pre_image = '{"version":1,"inserted":[],"updated":[]}'::jsonb where id = pg_temp.imp(26) $$,
  '55000', 'mcdo_store_imports fence: an Undo record or a revised payload was written the old way', 'fence_pre_image: a pre_image written on a row that stays preview is refused');
-- fence_committed_pre_image: a delayed old writer must not replace the Undo record mcdo_import_commit built (REV 2 R-P1-3)
select throws_ok($$ update public.mcdo_store_imports set pre_image = '{"version":1,"inserted":[],"updated":[]}'::jsonb where id = pg_temp.imp(1) $$,
  '55000', 'mcdo_store_imports fence: an Undo record or a revised payload was written the old way', 'fence_committed_pre_image: the Undo record of a committed import cannot be replaced');
-- fence_payload_no_bump: the old Revise rewrote parsed_payload by id only
select throws_ok($$ update public.mcdo_store_imports set parsed_payload = '[{"x":1}]'::jsonb where id = pg_temp.imp(26) $$,
  '55000', 'mcdo_store_imports fence: an Undo record or a revised payload was written the old way', 'fence_payload_no_bump: a payload change without payload_rev + 1 is refused');
select throws_ok($$ update public.mcdo_store_imports set parsed_payload = '[{"x":1}]'::jsonb, payload_rev = payload_rev + 2 where id = pg_temp.imp(26) $$,
  '55000', 'mcdo_store_imports fence: an Undo record or a revised payload was written the old way', 'fence_payload_no_bump: a bump of 2 is refused too (compare-and-set is +1)');
-- fence_payload_committed: a payload is revisable only while the import is a preview
select throws_ok($$ update public.mcdo_store_imports set parsed_payload = '[{"x":1}]'::jsonb, payload_rev = payload_rev + 1 where id = pg_temp.imp(1) $$,
  '55000', 'mcdo_store_imports fence: an Undo record or a revised payload was written the old way', 'fence_payload_committed: a payload change on a committed import is refused even with a bump');
-- fence_allows: what the new code still does
select lives_ok($$ update public.mcdo_store_imports set parsed_payload = '[{"x":1}]'::jsonb, payload_rev = payload_rev + 1 where id = pg_temp.imp(26) $$,
  'fence_allows: a Revise with payload_rev + 1 on a preview row passes');
select lives_ok($$ insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload) values (pg_temp.imp(28), '2026Q4', 'preview', '[]'::jsonb);
                   update public.mcdo_store_imports set file_path = 'pgtap/import.xlsx' where id = pg_temp.imp(28) $$,
  'fence_allows: Parse''s insert and its file_path update pass');
select lives_ok($$ insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, pre_image)
                     values (pg_temp.imp(31), '2026Q4', 'preview', '[]'::jsonb, '{"version":1,"inserted":[],"updated":[]}'::jsonb);
                   update public.mcdo_store_imports set status = 'discarded' where id = pg_temp.imp(31) $$,
  'fence_allows: a stopped legacy preview can be discarded (status change, pre_image unchanged)');

-- ---- revert_*: the one-transaction Undo (D1) ---------------------------------------------------------------------------------------------------
-- an import that inserts two stores, recodes a LINKED store, opens-and-fills a null contact on an open store, and reopens + blanks a closed one
insert into t_r select 'rv_before', pg_temp.before(array[pg_temp.st(11), pg_temp.st(12), pg_temp.st(13)]);
insert into t_r select 'rv1', pg_temp.c(pg_temp.imp(21), 'a2a2a2a2-0000-4000-8000-000000000021', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000601', 'IC601', 'pgTAP Imp Undo New 1'), pg_temp.ins('51515151-0000-4000-8000-000000000602', 'IC602', 'pgTAP Imp Undo New 2')),
  jsonb_build_array(
    jsonb_build_object('id', pg_temp.st(11), 'set', jsonb_build_object('store_code', 'IC011R', 'om_name', 'New OM11', 'updated_at', '2026-12-04T01:02:03.123456+00:00')),
    jsonb_build_object('id', pg_temp.st(12), 'set', jsonb_build_object('closed_at', '2026-12-04T01:02:03.123456+00:00', 'om_email', 'new12@pgtap.test')),
    jsonb_build_object('id', pg_temp.st(13), 'set', jsonb_build_object('closed_at', null, 'om_name', null, 'om_email', null))),
  pg_temp.latest());
select is((select v->>'status' from t_r where k = 'rv1') || '/' || (select status from public.mcdo_store_imports where id = pg_temp.imp(21)), 'committed/committed',
  'fence_allows: mcdo_import_commit still commits (preview -> committed with its pre_image) with the fence on');
select is((select code from (select store_code as code from public.detachments where id = 'd1d1d1d1-0000-4000-8000-000000000002') x), 'IC011R', 'revert: precondition, the linked post followed the import''s recode');
delete from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000602';   -- an inserted store that is already gone
insert into t_r select 'rv1r', pg_temp.rv(pg_temp.imp(21));
select is((select v from t_r where k = 'rv1r'), '{"status":"reverted","deleted":1,"restored":3,"detachmentsSkipped":0}'::jsonb,
  'revert_ok: answers reverted; deleted counts only the inserted store that existed, restored counts the three rewound stores');
-- R5-B1: the audit row is written IN the Undo transaction, with the REAL counts and the actor the app passed
select ok((select count(*) = 1 and bool_and(actor_id = 'a0000000-0000-4000-8000-0000000000e1' and actor_email = 'undo.admin@pgtap.test' and actor_role = 'admin'
                  and resource_type = 'mcdo_store_import' and ip = '203.0.113.9' and user_agent = 'pgtap-agent'
                  and metadata = '{"deleted":1,"restored":3,"detachmentsSkipped":0}'::jsonb)
          from public.audit_log where action = 'mcdo_import.revert' and resource_id = pg_temp.imp(21)::text),
  'revert_audit: one mcdo_import.revert row, written by the Undo itself, with the real deleted / restored counts (the already-gone store is not counted)');
select is(pg_temp.before(array[pg_temp.st(11), pg_temp.st(12), pg_temp.st(13)]), (select v from t_r where k = 'rv_before'),
  'revert_exact: every restored store equals its pre-import row (all 19 StoreBefore columns, updated_at included)');
select ok((select closed_at is null and om_email is null from public.mcdo_stores where id = pg_temp.st(12))
          and (select closed_at = '2026-01-01T00:00:00Z' and om_name = 'OM13' and om_email = 'om13@pgtap.test' from public.mcdo_stores where id = pg_temp.st(13)),
  'revert_null: a before value of null (closed_at, a contact) is written back as null, a before value that the import blanked returns');
select is((select count(*)::int from public.mcdo_stores where id in ('51515151-0000-4000-8000-000000000601', '51515151-0000-4000-8000-000000000602')), 0, 'revert_deletes: the inserted stores are gone');
select is((select store_code from public.detachments where id = 'd1d1d1d1-0000-4000-8000-000000000002'), 'IC011', 'revert_post_code: the linked post''s store_code followed the restored store code back');
select ok((select status = 'reverted' and reverted_at is not null and reverted_by = 'a0000000-0000-4000-8000-0000000000e1' and revert_attempt = 'a4a4a4a4-0000-4000-8000-0000000000a1' and pre_image is not null from public.mcdo_store_imports where id = pg_temp.imp(21)),
  'fence_allows: the revert''s status change passes the fence; the row is reverted by the actor and keeps its pre_image');
insert into t_r select 'rv1b', pg_temp.rv(pg_temp.imp(21), 'a4a4a4a4-0000-4000-8000-0000000000a2');
select is((select v from t_r where k = 'rv1b'), '{"status":"not_committed","import_status":"reverted"}'::jsonb, 'revert_not_committed: a second Undo (another attempt, even by the same actor) of the same import is refused and writes nothing');
insert into t_r select 'rv1c', pg_temp.rv(pg_temp.imp(21));
select is((select v from t_r where k = 'rv1c'), '{"status":"reverted","deleted":2,"restored":3,"detachmentsSkipped":0}'::jsonb, 'revert_replay: the SAME attempt again (a lost answer) answers reverted from the Undo record (its lengths, not the real counts) and writes nothing');
select is((select count(*)::int from public.audit_log where action = 'mcdo_import.revert' and resource_id = pg_temp.imp(21)::text), 1,
  'revert_audit_once: neither the same-attempt replay nor the not_committed answer of another attempt wrote a second audit row');
select throws_ok($$ select pg_temp.rv(pg_temp.imp(21), null) $$, '22023', null, 'revert_attempt: a call without an attempt id is refused');
select ok((select notices = pg_temp.nt() and notices_sent_at is not null and notices_claim is null and notices_emailed = '{}' from public.mcdo_store_imports where id = pg_temp.imp(21)),
  'P9: the real mcdo_import_revert cancels the notices its import still owed (notices_sent_at set in the Undo transaction)');

-- newer: a later committed import blocks the earlier one's Undo; undoing newest-first works (a reverted import does not count as newer)
insert into t_r select 'rv2', pg_temp.c(pg_temp.imp(22), 'a2a2a2a2-0000-4000-8000-000000000022', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000603', 'IC603', 'pgTAP Imp Undo New 3')), '[]', pg_temp.latest());
insert into t_r select 'rv3', pg_temp.c(pg_temp.imp(23), 'a2a2a2a2-0000-4000-8000-000000000023', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000604', 'IC604', 'pgTAP Imp Undo New 4')),
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(14), 'set', jsonb_build_object('om_name', 'B23'))), pg_temp.latest());
insert into t_r select 'rv2n', pg_temp.rv(pg_temp.imp(22));
select is((select v from t_r where k = 'rv2n'), '{"status":"newer"}'::jsonb, 'revert_newer: an import with a later committed import is refused');
select ok((select status = 'committed' from public.mcdo_store_imports where id = pg_temp.imp(22))
          and exists (select 1 from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000603')
          and (select om_name = 'B23' from public.mcdo_stores where id = pg_temp.st(14)), 'revert_newer: nothing was deleted or restored, the earlier import is still committed');
insert into t_r select 'rv3r', pg_temp.rv(pg_temp.imp(23));
select is((select v from t_r where k = 'rv3r'), '{"status":"reverted","deleted":1,"restored":1,"detachmentsSkipped":0}'::jsonb, 'revert_newest_first: the newest import is undone');
insert into t_r select 'rv2r', pg_temp.rv(pg_temp.imp(22));
select is((select v from t_r where k = 'rv2r'), '{"status":"reverted","deleted":1,"restored":0,"detachmentsSkipped":0}'::jsonb, 'revert_newest_first: then the earlier one (the reverted import no longer counts as newer)');

-- refusals before any write
select throws_ok($$ select pg_temp.rv('a1a1a1a1-0000-4000-8000-000000000999') $$, 'P0002', null, 'revert_unknown: an import id that does not exist raises P0002');
insert into t_r select 'rvp', pg_temp.rv(pg_temp.imp(25));
select is((select v from t_r where k = 'rvp'), '{"status":"not_committed","import_status":"preview"}'::jsonb, 'revert_not_committed: a preview import is refused');
insert into t_r select 'rvn', pg_temp.rv(pg_temp.imp(13));
select is((select v from t_r where k = 'rvn'), '{"status":"no_undo"}'::jsonb, 'revert_no_undo: a committed import with no Undo record (before undo support) is refused');
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, pre_image, committed_at)
  values (pg_temp.imp(30), '2026Q4', 'committed', '[]'::jsonb, '{"version":2,"inserted":[],"updated":[]}'::jsonb, now() - interval '1 year');
insert into t_r select 'rvv', pg_temp.rv(pg_temp.imp(30));
select is((select v from t_r where k = 'rvv'), '{"status":"bad_version"}'::jsonb, 'revert_bad_version: an Undo record of a newer shape is refused (before the newer check)');

-- atomic: a RESTRICT reference on an inserted store refuses the whole Undo (nothing restored, import still committed)
insert into t_r select 'rv4', pg_temp.c(pg_temp.imp(24), 'a2a2a2a2-0000-4000-8000-000000000024', 0, pg_temp.snap(),
  jsonb_build_array(pg_temp.ins('51515151-0000-4000-8000-000000000605', 'IC605', 'pgTAP Imp Undo New 5')),
  jsonb_build_array(jsonb_build_object('id', pg_temp.st(15), 'set', jsonb_build_object('om_name', 'C24'))), pg_temp.latest());
-- audit context refused / failing: nothing is undone (deny). Run BEFORE the roving reference below, so the Undo's writes succeed and the audit insert is what fails.
select throws_ok($$ select public.mcdo_import_revert(pg_temp.imp(24), 'a0000000-0000-4000-8000-0000000000e1', gen_random_uuid(), '{"actor_role":"system"}'::jsonb) $$, 'P0001', 'mcdo_import_revert_bad_audit', 'revert_audit_deny: a system actor is refused');
select throws_ok($$ select public.mcdo_import_revert(pg_temp.imp(24), 'a0000000-0000-4000-8000-0000000000e1', gen_random_uuid(), null) $$, 'P0001', 'mcdo_import_revert_bad_audit', 'revert_audit_deny: a missing audit context is refused');
-- R7-B1: the actor's profile is checked INSIDE the transaction (deactivation keeps roles, so the audit role alone proves nothing): a deactivated, a demoted and an unknown actor are refused, nothing is undone
reset role;
update public.profiles set status = 'inactive' where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select pg_temp.rv(pg_temp.imp(24)) $$, 'P0001', 'mcdo_import_revert_actor_not_admin', 'revert_actor_deny: a deactivated admin (roles kept) is refused');
reset role;
update public.profiles set status = 'active', roles = array['supervisor'] where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select pg_temp.rv(pg_temp.imp(24)) $$, 'P0001', 'mcdo_import_revert_actor_not_admin', 'revert_actor_deny: an active profile that is no longer admin-tier is refused');
select throws_ok($$ select public.mcdo_import_revert(pg_temp.imp(24), 'a0000000-0000-4000-8000-0000000000ff', gen_random_uuid(), '{"actor_role":"admin"}'::jsonb) $$, 'P0001', 'mcdo_import_revert_actor_not_admin', 'revert_actor_deny: an actor with no profile is refused');
select ok((select status = 'committed' from public.mcdo_store_imports where id = pg_temp.imp(24)) and exists (select 1 from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000605')
          and (select om_name = 'C24' from public.mcdo_stores where id = pg_temp.st(15))
          and not exists (select 1 from public.audit_log where action = 'mcdo_import.revert' and resource_id = pg_temp.imp(24)::text),
  'revert_actor_deny: after the refusals the import is still committed, the inserted store is there, the restore did not run and no audit row exists');
reset role;
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000e1';
set local role service_role;
select throws_ok($$ select public.mcdo_import_revert(pg_temp.imp(24), 'a0000000-0000-4000-8000-0000000000e1', gen_random_uuid(), '{"actor_role":"not_a_role"}'::jsonb) $$, '23514', null, 'revert_audit_atomic: an audit insert the table refuses (role outside its check) fails the call');
select ok((select status = 'committed' from public.mcdo_store_imports where id = pg_temp.imp(24)) and exists (select 1 from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000605')
          and not exists (select 1 from public.audit_log where action = 'mcdo_import.revert' and resource_id = pg_temp.imp(24)::text),
  'revert_audit_atomic: after the refusals and the failed audit insert the import is still committed, its store is there and no audit row exists');
reset role;
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d1d1d1d1-0000-4000-8000-000000000001', '51515151-0000-4000-8000-000000000605');
set local role service_role;
select throws_ok($$ select pg_temp.rv(pg_temp.imp(24)) $$, '23503', null, 'revert_atomic: a roving-list reference on an inserted store raises 23503');
select ok((select status = 'committed' and reverted_at is null from public.mcdo_store_imports where id = pg_temp.imp(24))
          and exists (select 1 from public.mcdo_stores where id = '51515151-0000-4000-8000-000000000605')
          and (select om_name = 'C24' from public.mcdo_stores where id = pg_temp.st(15)), 'revert_atomic: nothing changed: the import is still committed, the store is there, the restore was rolled back');

-- restore semantics (restorePayload): a present key is written, an absent key is left alone, keys outside StoreBefore (detachment_id, edited_by) are ignored
reset role;
delete from public.mcdo_roving_stores where mcdo_store_id = '51515151-0000-4000-8000-000000000605';
set local role service_role;
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, pre_image, committed_at)
  values (pg_temp.imp(29), '2026Q4', 'committed', '[]'::jsonb,
    jsonb_build_object('version', 1, 'inserted', '[]'::jsonb, 'updated', jsonb_build_array(jsonb_build_object('id', pg_temp.st(11), 'om_name', 'Crafted', 'detachment_id', null, 'edited_by', null))),
    (select max(committed_at) from public.mcdo_store_imports) + interval '1 day');
insert into t_r select 'rv5', pg_temp.rv(pg_temp.imp(29));
select is((select v from t_r where k = 'rv5'), '{"status":"reverted","deleted":0,"restored":1,"detachmentsSkipped":0}'::jsonb, 'revert_present_keys: an Undo record naming one column restores one store');
select ok((select om_name = 'Crafted' and store_code = 'IC011' and store_name = 'pgTAP Imp Store 11 (undo, linked)' and detachment_id = 'd1d1d1d1-0000-4000-8000-000000000002' from public.mcdo_stores where id = pg_temp.st(11)),
  'revert_present_keys: the present key is written; absent keys and the link (detachment_id in the record) are unchanged');

-- R6-B2: the skipped-post count is made INSIDE the call, from the stores as they are when it holds the locks (a count sent in from an earlier read could be stale after a link save).
-- Post 2 is still linked to store 11 (not skipped); a post recorded against a store linked elsewhere, an unlinked store, a store that no longer exists, and an entry without a store id are skipped.
reset role;
insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, pre_image, committed_at)
  values (pg_temp.imp(32), '2026Q4', 'committed', '[]'::jsonb,
    jsonb_build_object('version', 1, 'inserted', '[]'::jsonb, 'updated', '[]'::jsonb, 'detachments', jsonb_build_array(
      jsonb_build_object('id', 'd1d1d1d1-0000-4000-8000-000000000002', 'store_code', 'IC011', 'store_id', pg_temp.st(11)),
      jsonb_build_object('id', 'd1d1d1d1-0000-4000-8000-000000000001', 'store_code', 'IC001', 'store_id', pg_temp.st(11)),
      jsonb_build_object('id', 'd1d1d1d1-0000-4000-8000-000000000001', 'store_code', 'IC001', 'store_id', pg_temp.st(12)),
      jsonb_build_object('id', 'd1d1d1d1-0000-4000-8000-000000000001', 'store_code', 'IC001', 'store_id', '51515151-0000-4000-8000-000000000999'),
      jsonb_build_object('id', 'd1d1d1d1-0000-4000-8000-000000000001', 'store_code', 'IC001'))),
    (select max(committed_at) from public.mcdo_store_imports) + interval '1 day');
set local role service_role;
insert into t_r select 'rv6', pg_temp.rv(pg_temp.imp(32));
select is((select v from t_r where k = 'rv6'), '{"status":"reverted","deleted":0,"restored":0,"detachmentsSkipped":4}'::jsonb,
  'revert_skipped: the function counts the posts the restore leaves alone itself (4 of 5), whatever count the caller sent');
select ok((select metadata = '{"deleted":0,"restored":0,"detachmentsSkipped":4}'::jsonb from public.audit_log where action = 'mcdo_import.revert' and resource_id = pg_temp.imp(32)::text),
  'revert_skipped: the audit row holds the function''s count, not the caller''s');

select * from finish();
rollback;
