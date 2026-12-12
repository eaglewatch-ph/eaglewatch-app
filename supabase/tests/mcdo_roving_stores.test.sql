-- Proof for McDo roving stores (migration 20261228100200_mcdo_roving_stores): the list table, its two service-role RPCs (the list edit and the
-- compare-and-set pick), the effective-pick function and the held-count function. Real roles: the RPCs are SECURITY DEFINER and are called here as
-- service_role, exactly as the app calls them (a pgTAP run as postgres would hide a missing privilege on the send row). Synthetic fixtures only;
-- everything rolls back. Run by `supabase test db`.
--
-- The chain-key, post-move and recon-trigger behaviour is proved in uir_mcdo_sends_trigger / uir_mcdo_sends_rpcs, the insert and keep guards in
-- guard_uirs_filed_at, the link / save leave-roving cases in mcdo_link_store. Cross-session lock order: scripts/mcdo-form/lock-order-concurrency.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(140);

-- ---- fixtures, as the privileged connection --------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a9a9a9a9-0000-4000-8000-000000000001', 'pgtap-roving-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a9a9a9a9-0000-4000-8000-000000000002', 'pgtap-roving-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-000000000001';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-000000000002';
insert into public.employees (id, employee_type, user_id) values ('e9e9e9e9-0000-4000-8000-000000000001', 'guard', 'a9a9a9a9-0000-4000-8000-000000000002');
insert into public.clients (id, name) values
  ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP Roving McDo'),
  ('c9c9c9c9-0000-4000-8000-000000000002', 'pgTAP Roving Other');
update public.mcdo_form_settings set mcdo_client_id = 'c9c9c9c9-0000-4000-8000-000000000001', new_enabled_at = null;
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000001', 'pgTAP Roving R1',        'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000002', 'pgTAP Roving R2',        'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000003', 'pgTAP Unclassified',     'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000004', 'pgTAP Franchise',        'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000005', 'pgTAP Other Client Post', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000002', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, closed_at) values
  ('59595959-0000-4000-8000-000000000001', 'RV001', 'pgTAP Roving Store 1', null),
  ('59595959-0000-4000-8000-000000000002', 'RV002', 'pgTAP Roving Store 2', null),
  ('59595959-0000-4000-8000-000000000003', 'RV003', 'pgTAP Roving Store 3', null),
  ('59595959-0000-4000-8000-000000000004', 'RV004', 'pgTAP Roving Store 4', null),
  ('59595959-0000-4000-8000-000000000005', 'RV005', 'pgTAP Roving Store 5 (closed)', '2026-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values
  ('d9d9d9d9-0000-4000-8000-000000000001', 'roving'),
  ('d9d9d9d9-0000-4000-8000-000000000002', 'roving'),
  ('d9d9d9d9-0000-4000-8000-000000000004', 'franchise');
-- a guard site (the master list `stores`) on R1, for the fallback post of a report with no detachment_id
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('55555555-0000-4000-8000-000000000001', 'pgTAP Roving Site', 'NCR', 'c9c9c9c9-0000-4000-8000-000000000001', 'd9d9d9d9-0000-4000-8000-000000000001');

create function pg_temp.uir(n int) returns uuid language sql as $$ select ('b9b9b9b9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
-- an approved McDo UIR on a post (the sync trigger creates its send row in `received`); an optional pick goes through the insert guard
create function pg_temp.mk(n int, p_det text, p_pick text default null) returns uuid language plpgsql as $$
declare v uuid := pg_temp.uir(n);
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, mcdo_store_id)
  values (v, 'e9e9e9e9-0000-4000-8000-000000000001', 'a9a9a9a9-0000-4000-8000-000000000002', p_det::uuid, 'approved', '2026-11-01 02:00+00', 'Theft', 'blue',
          'synthetic ' || n, p_pick::uuid);
  return v;
end $$;
create function pg_temp.st(n int) returns text language sql as $$ select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
create function pg_temp.rv(n int) returns int language sql as $$ select input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
create function pg_temp.pick(n int) returns uuid language sql as $$ select mcdo_store_id from public.guard_uirs where id = pg_temp.uir(n) $$;
create function pg_temp.evs(n int) returns int language sql as $$ select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(n) $$;
-- EXECUTE for service_role only: anon, authenticated and PUBLIC hold nothing
create function pg_temp.closed(p_sig text) returns boolean language sql as $$
  select has_function_privilege('service_role', p_sig, 'EXECUTE')
     and not has_function_privilege('anon', p_sig, 'EXECUTE') and not has_function_privilege('authenticated', p_sig, 'EXECUTE')
     and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = p_sig::regprocedure and a.grantee = 0)
$$;

-- ---- shape and grants (the new table and every new function) -------------------------------------------------------------------
select has_table('public', 'mcdo_roving_stores', 'the roving list table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.mcdo_roving_stores'::regclass), 'RLS is on for mcdo_roving_stores');
select ok(has_table_privilege('authenticated', 'public.mcdo_roving_stores', 'SELECT')
      and not has_table_privilege('authenticated', 'public.mcdo_roving_stores', 'INSERT')
      and not has_table_privilege('authenticated', 'public.mcdo_roving_stores', 'UPDATE')
      and not has_table_privilege('authenticated', 'public.mcdo_roving_stores', 'DELETE')
      and not has_table_privilege('anon', 'public.mcdo_roving_stores', 'SELECT'),
  'authenticated may only read the list; anon has nothing (failure caught: a session user editing a list around the gated action)');
select ok(has_table_privilege('service_role', 'public.mcdo_roving_stores', 'SELECT') and not has_table_privilege('service_role', 'public.mcdo_roving_stores', 'INSERT')
      and not has_table_privilege('service_role', 'public.mcdo_roving_stores', 'DELETE') and not has_table_privilege('service_role', 'public.mcdo_roving_stores', 'UPDATE'),
  'service_role: select only (failure caught: a direct list write that skips the RPC''s validation and the send reset)');
select ok(exists (select 1 from pg_policy where polrelid = 'public.mcdo_roving_stores'::regclass and polname = 'mcdo_roving_stores_read' and polcmd = 'r'),
  'the read policy exists (select only)');
select is(pg_temp.closed('public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)'), true, 'mcdo_edit_roving_store: service_role only');
select is(pg_temp.closed('public.mcdo_set_uir_store(uuid,uuid,uuid,uuid)'), true, 'mcdo_set_uir_store: service_role only');
select is(pg_temp.closed('public.mcdo_effective_pick(uuid,uuid,uuid)'), true, 'mcdo_effective_pick: service_role only');
select is(pg_temp.closed('public.mcdo_roving_pick_counts_by_detachment()'), true, 'mcdo_roving_pick_counts_by_detachment: service_role only');
select is(pg_temp.closed('public.mcdo_chain_group(uuid,text,text,uuid)'), true, 'the 4-argument mcdo_chain_group: service_role only');
select ok((select bool_and(p.prosecdef and p.proconfig @> array['search_path=public, pg_temp']) from pg_proc p
            where p.oid in ('public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)'::regprocedure, 'public.mcdo_set_uir_store(uuid,uuid,uuid,uuid)'::regprocedure,
                            'public.mcdo_effective_pick(uuid,uuid,uuid)'::regprocedure, 'public.mcdo_roving_pick_counts_by_detachment()'::regprocedure)),
  'the four new RPC / helper functions are SECURITY DEFINER with a pinned search_path');
select ok((select p.proconfig @> array['lock_timeout=5s'] from pg_proc p where p.oid = 'public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)'::regprocedure)
      and (select p.proconfig @> array['lock_timeout=5s'] from pg_proc p where p.oid = 'public.mcdo_set_uir_store(uuid,uuid,uuid,uuid)'::regprocedure),
  'both write RPCs carry lock_timeout = 5s');
select ok('trg_stores_zz_mcdo_post_move' collate "C" > 'trg_stores_resync_uir_client_id' collate "C"
      and exists (select 1 from pg_trigger where tgrelid = 'public.stores'::regclass and tgname = 'trg_stores_zz_mcdo_post_move' and not tgisinternal),
  'the site-move trigger sorts after the client resync trigger (it must see the resynced rows)');

-- ---- the hold reason is accepted by the check (23514 before the migration) -----------------------------------------------------------
select pg_temp.mk(1, 'd9d9d9d9-0000-4000-8000-000000000001');
select lives_ok($$ update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = 'b9b9b9b9-0000-4000-8000-000000000001' $$,
  'no_roving_pick is an allowed hold reason (failure caught: the classifier cannot write the new hold, so every roving report errors)');

-- ---- list edit RPC, as service_role (the DEFINER body must work for the role the app really uses) ---------------------------------------
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000003', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'not_roving'), 'an unclassified post cannot get a list (failure caught: a list on a post whose reports ignore it)');
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000004', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'not_roving'), 'a franchise post cannot get a list');
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000005', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'not_mcdo'), 'a post of another client is not_mcdo (the client the caller named does not own it)');
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000005', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'closed'), 'a closed store cannot be added');
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-0000000000ff', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'no_store'), 'an unknown store cannot be added');
reset role;
select is((select count(*)::int from public.mcdo_roving_stores), 0, 'every refused edit above wrote nothing');

select set_config('pgtap.rev1', pg_temp.rv(1)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', true), 'add: ok, changed (service_role; failure caught: permission denied on the send rows for every real caller)');
reset role;
select is((select created_by from public.mcdo_roving_stores where mcdo_store_id = '59595959-0000-4000-8000-000000000001'), 'a9a9a9a9-0000-4000-8000-000000000001'::uuid, 'the row records who added it');
select is(pg_temp.st(1) || '/' || (pg_temp.rv(1) = current_setting('pgtap.rev1')::int + 1)::text, 'received/true',
  'a real add put the post''s held report back to received in the same call (failure caught: a list change leaving reports on an old decision)');

-- a duplicate add changes nothing and wipes nothing (F8)
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.uir(1);
select set_config('pgtap.rev1', pg_temp.rv(1)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', false), 'a duplicate add is ok, changed:false');
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000003', false, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', false), 'removing a store that is not on the list is ok, changed:false');
reset role;
select is(pg_temp.st(1) || '/' || (pg_temp.rv(1) = current_setting('pgtap.rev1')::int)::text, 'held/true',
  'a no-op edit left the held report and its input_rev alone (failure caught: a no-op edit wiping AI / retry state)');

-- F1: a NULL add flag is refused, never read as "remove" (the store 1 pair stays, its reports are not reset)
select set_config('pgtap.rev1', pg_temp.rv(1)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$ select public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', null, 'a9a9a9a9-0000-4000-8000-000000000001') $$,
  '22023', null, 'a NULL p_add raises (failure caught: a missing flag from an operator script silently removing the store)');
reset role;
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000001' and mcdo_store_id = '59595959-0000-4000-8000-000000000001')
          + (pg_temp.rv(1) = current_setting('pgtap.rev1')::int)::int, 2, 'the NULL call removed nothing and reset nothing');

-- ---- the pick RPC, as service_role ----------------------------------------------------------------------------------------------
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000002', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', true), 'the list of R1 is now stores 1 and 2');
reset role;
select pg_temp.mk(2, 'd9d9d9d9-0000-4000-8000-000000000001');
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.uir(2);
select set_config('pgtap.rev2', pg_temp.rv(2)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.uir(2), null, '59595959-0000-4000-8000-000000000001', 'a9a9a9a9-0000-4000-8000-000000000001'), 'ok',
  'pick on a held row: ok (service_role; failure caught: permission denied on the send row for every real caller)');
reset role;
select is(pg_temp.pick(2), '59595959-0000-4000-8000-000000000001'::uuid, 'the pick is stored');
select is(pg_temp.st(2) || '/' || (pg_temp.rv(2) = current_setting('pgtap.rev2')::int + 1)::text, 'received/true', 'the pick put the held row back to received with input_rev + 1');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(2) and actor = 'a9a9a9a9-0000-4000-8000-000000000001' and to_state = 'received'), 1,
  'the send event the pick caused carries the actor (B2 needs no further migration)');
select is(coalesce(current_setting('request.jwt.claim.sub', true), ''), '', 'the actor was set for the call only (the setting is restored)');

-- the same value again: ok, no write (F8)
select set_config('pgtap.rev2', pg_temp.rv(2)::text, true);
select set_config('pgtap.evs2', pg_temp.evs(2)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.uir(2), '59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', null), 'ok', 'picking the stored value is ok');
reset role;
select is((pg_temp.rv(2) = current_setting('pgtap.rev2')::int and pg_temp.evs(2) = current_setting('pgtap.evs2')::int), true,
  'an unchanged pick writes nothing: no input_rev bump, no event (failure caught: a no-op save wiping the report''s state)');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.uir(2), null, '59595959-0000-4000-8000-000000000002', null), 'stale',
  'p_expected differs from the stored pick: stale (failure caught: two SAs silently overwriting each other)');
select is(public.mcdo_set_uir_store(pg_temp.uir(2), '59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000003', null), 'not_on_list',
  'a store that exists but is not on the post''s list: not_on_list (failure caught: a report sent to a store the post does not cover)');
select is(public.mcdo_set_uir_store(pg_temp.uir(2), '59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-0000000000ff', null), 'not_on_list',
  'an unknown store: not_on_list');
reset role;
select is(pg_temp.pick(2), '59595959-0000-4000-8000-000000000001'::uuid, 'none of the refused picks changed the stored value');

-- a post that is not roving, a missing report, a deleted report
select pg_temp.mk(3, 'd9d9d9d9-0000-4000-8000-000000000003');
select pg_temp.mk(4, 'd9d9d9d9-0000-4000-8000-000000000001');
update public.guard_uirs set deleted_at = now() where id = pg_temp.uir(4);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.uir(3), null, '59595959-0000-4000-8000-000000000001', null), 'not_roving', 'a report of an unclassified post: not_roving');
select is(public.mcdo_set_uir_store('b9b9b9b9-0000-4000-8000-0000000000ee', null, '59595959-0000-4000-8000-000000000001', null), 'missing', 'an unknown report: missing');
select is(public.mcdo_set_uir_store(pg_temp.uir(4), null, '59595959-0000-4000-8000-000000000001', null), 'missing', 'a deleted report: missing');
reset role;

-- a sent report is never re-sent by a pick (the row is locked)
update public.uir_mcdo_sends set state = 'sent' where uir_id = pg_temp.uir(2);
select set_config('pgtap.evs2', pg_temp.evs(2)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.uir(2), '59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000002', null), 'locked',
  'a sent report answers locked (failure caught: a pick re-sending a report McDo already has)');
reset role;
select is(pg_temp.pick(2) = '59595959-0000-4000-8000-000000000001'::uuid and pg_temp.st(2) = 'sent' and pg_temp.evs(2) = current_setting('pgtap.evs2')::int, true,
  'locked: the pick, the state and the event log are unchanged');

-- F6: the RAW stored value is the expected value, even after its store left the list (a removed-store report can be re-picked)
select pg_temp.mk(5, 'd9d9d9d9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001');
select is(pg_temp.pick(5), '59595959-0000-4000-8000-000000000001'::uuid, 'fixture: the insert guard kept a listed pick');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000001', false, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', true), 'store 1 leaves the list');
select is(public.mcdo_set_uir_store(pg_temp.uir(5), '59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000002', null), 'ok',
  'stored pick A, A removed from the list, p_expected = A, new store B: ok (failure caught: a report whose store was removed can never be re-picked)');
reset role;
select is(pg_temp.pick(5), '59595959-0000-4000-8000-000000000002'::uuid, 'the re-pick is stored');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.uir(5), '59595959-0000-4000-8000-000000000002', null, null), 'ok', 'clearing a pick (p_store_id null) is ok');
reset role;
select is(pg_temp.pick(5), null::uuid, 'the pick is cleared');

-- ---- effective pick: the single SQL definition --------------------------------------------------------------------------------------
-- R1 list is now {store 2}
select is(public.mcdo_effective_pick('d9d9d9d9-0000-4000-8000-000000000001', null, '59595959-0000-4000-8000-000000000002'), '59595959-0000-4000-8000-000000000002'::uuid,
  'effective pick: a listed pick on a roving post counts');
select is(public.mcdo_effective_pick('d9d9d9d9-0000-4000-8000-000000000001', null, '59595959-0000-4000-8000-000000000001'), null::uuid,
  'effective pick: a pick no longer on the list is ignored (failure caught: a report sent to a store the admin removed)');
select is(public.mcdo_effective_pick('d9d9d9d9-0000-4000-8000-000000000003', null, '59595959-0000-4000-8000-000000000002'), null::uuid,
  'effective pick: a pick on a non-roving post is ignored (failure caught: SQL and TS disagreeing on the effective pick)');
select is(public.mcdo_effective_pick(null, '55555555-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000002'), '59595959-0000-4000-8000-000000000002'::uuid,
  'effective pick: a report with no detachment_id follows its site''s post');
select is(public.mcdo_effective_pick('d9d9d9d9-0000-4000-8000-000000000001', null, null), null::uuid, 'effective pick: no pick, no effective pick');

-- ---- held counts by detachment -------------------------------------------------------------------------------------------------------
select pg_temp.mk(6, 'd9d9d9d9-0000-4000-8000-000000000001');
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_store_link}' where uir_id = pg_temp.uir(6);
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.uir(5);
select is(public.mcdo_roving_pick_counts_by_detachment(), jsonb_build_object('d9d9d9d9-0000-4000-8000-000000000001', 1),
  'the roving count holds only no_roving_pick rows (failure caught: the Reconcile card counting reports that wait for a store link)');
select is(public.mcdo_held_counts_by_detachment() -> 'd9d9d9d9-0000-4000-8000-000000000001', to_jsonb(1),
  'the existing no_store_link count is unchanged by the new reason (the deployed app reads its shape)');

-- ---- deny: the table, as session roles ---------------------------------------------------------------------------------------------------
select pg_temp.mk(7, 'd9d9d9d9-0000-4000-8000-000000000002');
select is((select count(*)::int from public.mcdo_roving_stores), 1, 'fixture: one list row (R1 / store 2)');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"a9a9a9a9-0000-4000-8000-000000000002"}', true);
select is((select count(*)::int from public.mcdo_roving_stores), 1, 'allow: an authenticated guard can read the list (the form shows it)');
select throws_ok($$ insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000003') $$,
  '42501', null, 'deny: authenticated cannot insert a list row');
select throws_ok($$ delete from public.mcdo_roving_stores $$, '42501', null, 'deny: authenticated cannot delete a list row');
select throws_ok($$ select public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000003', true, null) $$,
  '42501', null, 'deny: authenticated cannot call the list RPC (a guard editing a list around the gated action)');
select throws_ok($$ select public.mcdo_set_uir_store('b9b9b9b9-0000-4000-8000-000000000005', null, '59595959-0000-4000-8000-000000000002', null) $$,
  '42501', null, 'deny: authenticated cannot call the pick RPC');
select throws_ok($$ select public.mcdo_effective_pick(null, null, null) $$, '42501', null, 'deny: authenticated cannot call mcdo_effective_pick');
select throws_ok($$ select public.mcdo_roving_pick_counts_by_detachment() $$, '42501', null, 'deny: authenticated cannot call the roving counts');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.mcdo_roving_stores $$, '42501', null, 'deny: anon cannot read the list');
reset role;

-- ---- service_role cannot write a list row directly (deny), and deletes of a listed or picked store are refused ------------------------------
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$ insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-000000000002', '59595959-0000-4000-8000-000000000004') $$, '42501', null,
  'deny: service_role cannot insert a list row directly (the list RPC is the only writer)');
select throws_ok($$ delete from public.mcdo_roving_stores $$, '42501', null, 'deny: service_role cannot delete a list row directly');
reset role;
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-000000000002', '59595959-0000-4000-8000-000000000004');
select throws_ok($$ delete from public.mcdo_stores where id = '59595959-0000-4000-8000-000000000004' $$, '23503', null,
  'deleting a store that is on a list is refused (failure caught: a list silently shrinking with no re-evaluation of the sends)');
select pg_temp.mk(8, 'd9d9d9d9-0000-4000-8000-000000000002', '59595959-0000-4000-8000-000000000004');
select is(pg_temp.pick(8), '59595959-0000-4000-8000-000000000004'::uuid, 'fixture: a listed pick is stored on a report of R2');
delete from public.mcdo_roving_stores where mcdo_store_id = '59595959-0000-4000-8000-000000000004';
select throws_ok($$ delete from public.mcdo_stores where id = '59595959-0000-4000-8000-000000000004' $$, '23503', null,
  'deleting a store that a report picked is refused too (failure caught: a multi-row SET NULL on guard_uirs in heap order, or a silently changed pick)');
select is((select count(*)::int from public.mcdo_stores where id = '59595959-0000-4000-8000-000000000004'), 1, 'the store is still there');

-- deleting a post takes its list with it
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000006', 'pgTAP Roving R6', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-000000000006', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-000000000006', '59595959-0000-4000-8000-000000000003');
delete from public.detachments where id = 'd9d9d9d9-0000-4000-8000-000000000006';
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000006'), 0, 'a deleted post takes its list rows with it (the cascade)');

-- B1: a refused link's compensating unlink brings the roving post's LIST back with its classification (the link deletes the recon row, the trigger the list)
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000007', 'pgTAP Roving R7', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name) values ('59595959-0000-4000-8000-000000000006', 'RV006', 'pgTAP Roving Store 6 (to link)');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-000000000007', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id, created_by) values
  ('d9d9d9d9-0000-4000-8000-000000000007', '59595959-0000-4000-8000-000000000001', 'a9a9a9a9-0000-4000-8000-000000000001'),
  ('d9d9d9d9-0000-4000-8000-000000000007', '59595959-0000-4000-8000-000000000003', 'a9a9a9a9-0000-4000-8000-000000000001');
select pg_temp.mk(9, 'd9d9d9d9-0000-4000-8000-000000000007', '59595959-0000-4000-8000-000000000001');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select set_config('pgtap.lk', public.mcdo_link_store('d9d9d9d9-0000-4000-8000-000000000007', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000006', false)::text, true);
reset role;
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000007'), 0, 'fixture: the link cleared the roving post''s list with its recon row');
select is(jsonb_array_length(current_setting('pgtap.lk')::jsonb -> 'prior_recon' -> 'roving_stores'), 2, 'the link answer carries the list it replaced (failure caught: a refused link restoring "roving" with an empty list)');
select set_config('pgtap.rev9', pg_temp.rv(9)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_unlink_store('d9d9d9d9-0000-4000-8000-000000000007', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000006',
    (current_setting('pgtap.lk')::jsonb ->> 'link_token')::timestamptz, current_setting('pgtap.lk')::jsonb -> 'prior_recon') ->> 'status', 'ok',
  'the compensating unlink (as service_role) restores the classification and the list');
reset role;
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000007'), 2, 'the restored post has both list rows again');
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000007' and created_by = 'a9a9a9a9-0000-4000-8000-000000000001'), 2, 'the restored rows keep who added them');
select is((select classification from public.mcdo_detachment_recon where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000007'), 'roving', 'the recon row is roving again');
-- R3-F1: the recon row decides report 9 with an EMPTY list (+1), the restored list decides it again (+1). Failure caught: the helper's re-decision dropped or
-- moved before the list insert, leaving the picked report's unlocked send on the empty-list decision.
select is(pg_temp.rv(9) - current_setting('pgtap.rev9')::int, 2, 'the picked report is re-decided twice by the undo: with the recon row, then with the restored list');
select is(public.mcdo_effective_pick('d9d9d9d9-0000-4000-8000-000000000007', null, '59595959-0000-4000-8000-000000000001'), '59595959-0000-4000-8000-000000000001'::uuid,
  'the report''s earlier pick counts again after the undo (failure caught: every pick of the post silently ignored)');

-- R2-B4: the restore helper is a service-role-callable DEFINER function, so it checks the post itself: a roving recon row, an empty list, the McDo client.
-- Failure caught: a direct call seeding a list on an unclassified post (or one of another client), which a later roving classification would adopt.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_restore_roving_list('d9d9d9d9-0000-4000-8000-000000000003', 'c9c9c9c9-0000-4000-8000-000000000001', '[{"store":"59595959-0000-4000-8000-000000000001"}]'::jsonb), 0,
  'deny: the helper writes nothing for an unclassified post');
reset role;
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-000000000003'), 0, 'deny: no list row exists on the unclassified post');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-000000000005', 'roving');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_restore_roving_list('d9d9d9d9-0000-4000-8000-000000000005', 'c9c9c9c9-0000-4000-8000-000000000001', '[{"store":"59595959-0000-4000-8000-000000000001"}]'::jsonb), 0,
  'deny: the helper writes nothing for a roving post of another client');
reset role;

-- R2-B2: the import undo's delete is ONE statement. Allow: unreferenced stores go together. Deny: one referenced store (a roving list) refuses the whole
-- call with 23503 and the others survive (failure caught: an undo that deletes the first chunk and then fails on a late reference); session roles cannot call it.
insert into public.mcdo_stores (id, store_code, store_name) values
  ('59595959-0000-4000-8000-0000000000a1', 'RVD01', 'pgTAP Roving Delete 1'),
  ('59595959-0000-4000-8000-0000000000a2', 'RVD02', 'pgTAP Roving Delete 2');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_delete_stores(array['59595959-0000-4000-8000-0000000000a1', '59595959-0000-4000-8000-0000000000a2']::uuid[]), 2, 'allow: service_role deletes unreferenced stores in one call');
select throws_ok($$ select public.mcdo_delete_stores(array['59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000006']::uuid[]) $$, '23503', null,
  'deny: a store on a roving list refuses the whole delete');
reset role;
select is((select count(*)::int from public.mcdo_stores where id in ('59595959-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000006')), 2, 'deny: nothing was deleted, the unreferenced store of the same call survives');
select is(pg_temp.closed('public.mcdo_delete_stores(uuid[])'), true, 'deny: mcdo_delete_stores is service_role only');
select is((select count(*)::int from public.mcdo_stores where id in ('59595959-0000-4000-8000-0000000000a1', '59595959-0000-4000-8000-0000000000a2')), 0, 'allow: the two stores are gone');

-- R3-B1: a store save re-decides the reports of the posts it touches IN ITS OWN TRANSACTION (a worker that read the old store can no longer pass begin_attempt in the
-- gap between the save's commit and a later app-side invalidation). Store 7 is linked to post 8 and listed on roving post 9; each has one report.
-- Failure caught: a PC edit that leaves the linked post's or the listing roving post's unlocked sends on their old input_rev.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000008', 'pgTAP Roving R8 (linked)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000009', 'pgTAP Roving R9 (lists store 7)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values ('59595959-0000-4000-8000-000000000007', 'RV007', 'pgTAP Roving Store 7', 'd9d9d9d9-0000-4000-8000-000000000008');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-000000000009', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-000000000009', '59595959-0000-4000-8000-000000000007');
select pg_temp.mk(10, 'd9d9d9d9-0000-4000-8000-000000000008');
select pg_temp.mk(11, 'd9d9d9d9-0000-4000-8000-000000000009', '59595959-0000-4000-8000-000000000007');
select set_config('pgtap.rev10', pg_temp.rv(10)::text, true), set_config('pgtap.rev11', pg_temp.rv(11)::text, true), set_config('pgtap.rev7', pg_temp.rv(7)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('59595959-0000-4000-8000-000000000007', 'c9c9c9c9-0000-4000-8000-000000000001', '{"pc":"PC changed"}'::jsonb, 'keep', null, 'a9a9a9a9-0000-4000-8000-000000000001') ->> 'status', 'ok',
  'a store save (as service_role) answers ok');
reset role;
select is(pg_temp.rv(10) - current_setting('pgtap.rev10')::int, 1, 'the save re-decided the report of the post the store is linked to (input_rev + 1)');
select is(pg_temp.rv(11) - current_setting('pgtap.rev11')::int, 1, 'the save re-decided the report of the roving post that lists the store (input_rev + 1)');
select is(pg_temp.rv(7) - current_setting('pgtap.rev7')::int, 0, 'deny: a report of a post that neither holds nor lists the store is left alone');

-- #2524: editing one store must not release another store's held reports. Roving post 10 lists store 1; report 12 (pick: store 1) is held ai_failed with
-- two failures (the cap), report 13 has a stored pick for store 3, which is not on the list yet. Adding store 3 changes report 13's effective pick (none -> store 3)
-- and nothing for report 12. Failure caught: adding store B to a post puts store A's report back to received with ai_failures 0, so the worker asks the model again
-- without the operator releasing the report.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-00000000000a', 'pgTAP Roving R10 (held ai_failed)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-00000000000a', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-00000000000a', '59595959-0000-4000-8000-000000000001');
select pg_temp.mk(12, 'd9d9d9d9-0000-4000-8000-00000000000a', '59595959-0000-4000-8000-000000000001');
select pg_temp.mk(13, 'd9d9d9d9-0000-4000-8000-00000000000a');
update public.guard_uirs set mcdo_store_id = '59595959-0000-4000-8000-000000000003' where id = pg_temp.uir(13);
create function pg_temp.hs(n int) returns text language sql as $$
  select state || '/' || hold_reasons::text || '/' || ai_failures::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
create function pg_temp.hold(n int) returns void language sql as $$
  update public.uir_mcdo_sends set state = 'held', hold_reasons = '{ai_failed}', ai_failures = 2 where uir_id = pg_temp.uir(n) $$;
select pg_temp.hold(12);
select pg_temp.hold(13);
select set_config('pgtap.rev12', pg_temp.rv(12)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-00000000000a', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000003', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', true), 'store 3 is added to post 10');
reset role;
select is(pg_temp.hs(12) || '/' || (pg_temp.rv(12) = current_setting('pgtap.rev12')::int)::text, 'held/{ai_failed}/2/true',
  'deny: the report of store 1 stays held ai_failed with its two failures and its input_rev (failure caught: adding store B releases store A''s held report)');
select is(pg_temp.hs(13), 'received/{}/0', 'allow: the report whose pick is the added store is re-decided as before (received, no hold, no failures)');

-- the Stores-page save of store 3 re-decides the post the same way
select pg_temp.hold(13);
select set_config('pgtap.rev12', pg_temp.rv(12)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('59595959-0000-4000-8000-000000000003', 'c9c9c9c9-0000-4000-8000-000000000001', '{"pc":"PC edited"}'::jsonb, 'keep', null, 'a9a9a9a9-0000-4000-8000-000000000001') ->> 'status', 'ok',
  'a field save of store 3 answers ok');
reset role;
select is(pg_temp.hs(12) || '/' || (pg_temp.rv(12) = current_setting('pgtap.rev12')::int)::text, 'held/{ai_failed}/2/true',
  'deny: a save of store 3 leaves the held ai_failed report of store 1 alone');
select is(pg_temp.hs(13), 'received/{}/0', 'allow: a save of store 3 re-decides the held report whose pick is store 3');
select is(coalesce(current_setting('app.mcdo_store_edit', true), ''), '', 'the edit marker does not outlive either call (failure caught: a later re-decision in the same transaction keeping reports)');

-- #2722: a store edit must not undo an admin's "send without tidy-up". Roving post 11 lists stores 1 and 2. Reports 14 (pick store 1), 15 (pick store 3, not listed yet)
-- and 16 (pick store 2) were all released by an admin (queued, ai_tidy no_fixes, two failures kept). Adding store 3 changes only report 15's effective pick; removing
-- store 2 changes only report 16's. Failure caught: adding store B to a post puts store A's released report back to received, the model is asked again and the
-- first failure holds it ai_failed once more.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-00000000000b', 'pgTAP Roving R11 (released reports)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-00000000000b', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values
  ('d9d9d9d9-0000-4000-8000-00000000000b', '59595959-0000-4000-8000-000000000001'),
  ('d9d9d9d9-0000-4000-8000-00000000000b', '59595959-0000-4000-8000-000000000002');
select pg_temp.mk(14, 'd9d9d9d9-0000-4000-8000-00000000000b', '59595959-0000-4000-8000-000000000001');
select pg_temp.mk(15, 'd9d9d9d9-0000-4000-8000-00000000000b');
update public.guard_uirs set mcdo_store_id = '59595959-0000-4000-8000-000000000003' where id = pg_temp.uir(15);
select pg_temp.mk(16, 'd9d9d9d9-0000-4000-8000-00000000000b', '59595959-0000-4000-8000-000000000002');
create function pg_temp.release(n int) returns void language sql as $$
  update public.uir_mcdo_sends set state = 'queued', hold_reasons = '{}', ai_tidy = 'no_fixes', ai_failures = 2, prepared_input_rev = input_rev where uir_id = pg_temp.uir(n) $$;
create function pg_temp.qs(n int) returns text language sql as $$
  select state || '/' || coalesce(ai_tidy, '-') || '/' || ai_failures::text || '/' || coalesce(prepared_input_rev = input_rev, false)::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
select pg_temp.release(14);
select pg_temp.release(15);
select pg_temp.release(16);
select set_config('pgtap.rev14', pg_temp.rv(14)::text, true), set_config('pgtap.ev14', pg_temp.evs(14)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-00000000000b', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000003', true, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', true), 'store 3 is added to post 11');
reset role;
select is(pg_temp.qs(14) || '/' || (pg_temp.rv(14) = current_setting('pgtap.rev14')::int)::text || '/' || (pg_temp.evs(14) = current_setting('pgtap.ev14')::int)::text,
  'queued/no_fixes/2/true/true/true',
  'deny: the released report of store 1 stays queued with its tidy-up choice, prepared_input_rev and input_rev, and gets no new event (failure caught: the admin''s release undone)');
select is(pg_temp.st(15), 'received', 'allow: the released report whose pick is the added store is re-decided (received)');
select is(pg_temp.qs(16), 'queued/no_fixes/2/true', 'deny: the released report of store 2 is untouched by adding store 3');

-- removing store 2: report 16's pick (store 2) leaves the list, report 14's does not
select set_config('pgtap.rev14', pg_temp.rv(14)::text, true), set_config('pgtap.ev14', pg_temp.evs(14)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-00000000000b', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000002', false, 'a9a9a9a9-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'ok', 'changed', true), 'store 2 is removed from post 11');
reset role;
select is(pg_temp.st(16), 'received', 'allow: the released report whose pick is the removed store is re-decided (received)');
select is(pg_temp.qs(14) || '/' || (pg_temp.rv(14) = current_setting('pgtap.rev14')::int)::text || '/' || (pg_temp.evs(14) = current_setting('pgtap.ev14')::int)::text,
  'queued/no_fixes/2/true/true/true', 'deny: the released report of store 1 is untouched by removing store 2');

-- the Stores-page save of store 3 leaves it alone as well
select set_config('pgtap.rev14', pg_temp.rv(14)::text, true), set_config('pgtap.ev14', pg_temp.evs(14)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('59595959-0000-4000-8000-000000000003', 'c9c9c9c9-0000-4000-8000-000000000001', '{"pc":"PC edited again"}'::jsonb, 'keep', null, 'a9a9a9a9-0000-4000-8000-000000000001') ->> 'status', 'ok',
  'a field save of store 3 answers ok');
reset role;
select is(pg_temp.qs(14) || '/' || (pg_temp.evs(14) = current_setting('pgtap.ev14')::int)::text, 'queued/no_fixes/2/true/true', 'deny: a save of store 3 leaves the released report of store 1 alone');

-- the other direction: a report whose effective pick changes because of the edit is still reset even though its OWN stored pick is not the edited store.
-- Post 12 is roving and lists store 1 (report 17 picks it, released). Linking the unlinked store 8 to post 12 deletes the recon row (and the list with it), so report
-- 17's effective pick becomes none. Failure caught: a "nothing changed" check that only compares the pick with the edited store, leaving a decision made for a
-- roving pick standing on a post that is no longer roving.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-00000000000c', 'pgTAP Roving R12 (about to be linked)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name) values ('59595959-0000-4000-8000-000000000008', 'RV008', 'pgTAP Roving Store 8 (to link)');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-00000000000c', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-00000000000c', '59595959-0000-4000-8000-000000000001');
select pg_temp.mk(17, 'd9d9d9d9-0000-4000-8000-00000000000c', '59595959-0000-4000-8000-000000000001');
select pg_temp.release(17);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('59595959-0000-4000-8000-000000000008', 'c9c9c9c9-0000-4000-8000-000000000001', '{}'::jsonb, 'link', 'd9d9d9d9-0000-4000-8000-00000000000c', 'a9a9a9a9-0000-4000-8000-000000000001') ->> 'status', 'ok',
  'store 8 is linked to roving post 12');
reset role;
select is(pg_temp.st(17), 'received', 'allow: the report whose effective pick vanished with the post''s roving classification is re-decided (received)');
select is((select ai_tidy from public.uir_mcdo_sends where uir_id = pg_temp.uir(17)) is null, true, 'the re-decided report lost its tidy-up choice');

-- R1-S1: v_keep holds (the pick is store 1, not the edited store) but the stored chain_group is NOT the one the rules compute (set by hand: no store-edit flow makes one),
-- so the report is re-decided as before, keeping its failures. Failure caught: dropping the group comparison leaves a released report queued under a stale group.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-00000000000d', 'pgTAP Roving R13 (stale group)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-00000000000d', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-00000000000d', '59595959-0000-4000-8000-000000000001');
select pg_temp.mk(18, 'd9d9d9d9-0000-4000-8000-00000000000d', '59595959-0000-4000-8000-000000000001');
select pg_temp.release(18);
update public.uir_mcdo_sends set chain_group = 'stale|group' where uir_id = pg_temp.uir(18);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d9d9d9d9-0000-4000-8000-00000000000d', 'c9c9c9c9-0000-4000-8000-000000000001', '59595959-0000-4000-8000-000000000002', true, 'a9a9a9a9-0000-4000-8000-000000000001') ->> 'status', 'ok',
  'store 2 is added to post 13');
reset role;
select is(pg_temp.hs(18) || '/' || coalesce((select chain_group from public.uir_mcdo_sends where uir_id = pg_temp.uir(18)), '-'), 'received/{}/2/-',
  'allow: a released report whose stored chain_group is stale is re-decided (received, group recomputed, failures kept)');

-- R1-B1: leaving roving is refused when the post's list is not the one the caller saw (a store another admin added since). Post 14 lists store 1.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-00000000000e', 'pgTAP Roving R14 (list check)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d9d9d9d9-0000-4000-8000-00000000000e', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('d9d9d9d9-0000-4000-8000-00000000000e', '59595959-0000-4000-8000-000000000001');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_change_classification('d9d9d9d9-0000-4000-8000-00000000000e', 'c9c9c9c9-0000-4000-8000-000000000001', 'roving', null, null, 'a9a9a9a9-0000-4000-8000-000000000001', '{}'::uuid[]),
  jsonb_build_object('status', 'list_changed'), 'deny: the caller saw an empty list, the post lists store 1: refused (failure caught: a stale card deleting a store another admin added)');
select is(public.mcdo_change_classification('d9d9d9d9-0000-4000-8000-00000000000e', 'c9c9c9c9-0000-4000-8000-000000000001', 'roving', 'non_store', null, 'a9a9a9a9-0000-4000-8000-000000000001',
    array['59595959-0000-4000-8000-000000000002']::uuid[]),
  jsonb_build_object('status', 'list_changed'), 'deny: a different store than the listed one is refused too (one added and one removed is not "same size")');
reset role;
select is((select classification from public.mcdo_detachment_recon where detachment_id = 'd9d9d9d9-0000-4000-8000-00000000000e') || '/' ||
          (select count(*)::text from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-00000000000e'), 'roving/1', 'deny: a refused change leaves the class and the list intact');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_change_classification('d9d9d9d9-0000-4000-8000-00000000000e', 'c9c9c9c9-0000-4000-8000-000000000001', 'roving', 'non_store', null, 'a9a9a9a9-0000-4000-8000-000000000001',
    array['59595959-0000-4000-8000-000000000001']::uuid[]),
  jsonb_build_object('status', 'ok', 'changed', true), 'allow: the list the caller saw (any order) is the current one: the class change goes through');
reset role;
select is((select classification from public.mcdo_detachment_recon where detachment_id = 'd9d9d9d9-0000-4000-8000-00000000000e') || '/' ||
          (select count(*)::text from public.mcdo_roving_stores where detachment_id = 'd9d9d9d9-0000-4000-8000-00000000000e'), 'non_store/0', 'allow: the list is deleted with the class, as before');

-- #2551 (T4): a store save that LINKS the store onto a NON-roving post re-decides the post's reports once, not twice. The save used to run invalidate_mcdo_sends before
-- the recon DELETE (to take every send lock first) and again after it; on a post with no roving list the DELETE fires no re-decision, so each report was reset twice
-- (input_rev + 2, two sweep events, a queued report bounced through received twice). Post 15 is unclassified and has one queued report. Failure caught: the doubled
-- bump / duplicate event returning (the lock-only helper replaces the first pass). A roving target is excluded: its recon reset is a separate re-decision (#2545).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-00000000000f', 'pgTAP Roving R15 (non-roving link target)', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name) values ('59595959-0000-4000-8000-0000000000b1', 'RVB01', 'pgTAP Roving Store B1 (to link, non-roving)');
select pg_temp.mk(19, 'd9d9d9d9-0000-4000-8000-00000000000f');
select pg_temp.release(19);
select set_config('pgtap.rev19', pg_temp.rv(19)::text, true), set_config('pgtap.ev19', pg_temp.evs(19)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_save_store('59595959-0000-4000-8000-0000000000b1', 'c9c9c9c9-0000-4000-8000-000000000001', '{}'::jsonb, 'link', 'd9d9d9d9-0000-4000-8000-00000000000f', 'a9a9a9a9-0000-4000-8000-000000000001') ->> 'status', 'ok',
  'T4: the store is linked onto the non-roving post');
reset role;
select is(pg_temp.rv(19) - current_setting('pgtap.rev19')::int, 1, 'T4: the linked post''s queued report is re-decided ONCE (input_rev + 1; failure caught: the doubled bump of #2551)');
select is(pg_temp.evs(19) - current_setting('pgtap.ev19')::int, 1, 'T4: exactly one new sweep event for that report (failure caught: a duplicate received -> received event)');

-- T1 / T2 / T3: the lock-only helper mcdo_lock_send_rows (20270116100200). Report 21 is eligible (a `received` send row); report 22 is made not eligible (pending), so its
-- send row is `not_eligible`. A row lock stamps the row's xmax with this transaction's id (visible to the transaction itself): xmax 0 before the call and not 0 after
-- proves the S lock was TAKEN; unchanged input_rev and event count prove nothing was WRITTEN. (The two-session proof that the lock BLOCKS is scenario R8 of
-- scripts/mcdo-form/lock-order-concurrency.mjs.)
select pg_temp.mk(21, 'd9d9d9d9-0000-4000-8000-00000000000f');
select pg_temp.mk(22, 'd9d9d9d9-0000-4000-8000-00000000000f');
update public.guard_uirs set review_status = 'pending' where id = pg_temp.uir(22);
create function pg_temp.xm(n int) returns bigint language sql as $$ select xmax::text::bigint from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
select is(pg_temp.st(22), 'not_eligible', 'fixture: report 22''s send row is not_eligible');
select set_config('pgtap.rev21', pg_temp.rv(21)::text, true), set_config('pgtap.ev21', pg_temp.evs(21)::text, true), set_config('pgtap.rev22', pg_temp.rv(22)::text, true);
select is(pg_temp.xm(21), 0::bigint, 'T1: the eligible send row carries no row lock before the call');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_lock_send_rows(array[pg_temp.uir(21), pg_temp.uir(22), 'b9b9b9b9-0000-4000-8000-0000000000ff']::uuid[]), 1,
  'T1: service_role locks exactly the eligible send rows (the not_eligible row and an unknown id are skipped)');
reset role;
select isnt(pg_temp.xm(21), 0::bigint, 'T1: the eligible send row now carries this transaction''s row lock (failure caught: a helper that takes no S lock, so the save''s later delete trigger would take it out of order)');
select is(pg_temp.rv(21) - current_setting('pgtap.rev21')::int, 0, 'T1: input_rev is unchanged (failure caught: a helper that re-decides, bringing back the double bump of #2551)');
select is(pg_temp.evs(21) - current_setting('pgtap.ev21')::int, 0, 'T1: no sweep event is written');
select is(pg_temp.rv(22) - current_setting('pgtap.rev22')::int, 0, 'T1: the not_eligible row is not written either');
set local role anon;
select throws_ok($$ select public.mcdo_lock_send_rows(array['b9b9b9b9-0000-4000-8000-0000000000ff']::uuid[]) $$, '42501', null, 'T2 deny: anon cannot call the helper');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9a9a9a9-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_lock_send_rows(array['b9b9b9b9-0000-4000-8000-0000000000ff']::uuid[]) $$, '42501', null,
  'T2 deny: authenticated cannot call the helper (failure caught: a session role locking every send row of the sender)');
reset role;
select is(pg_temp.closed('public.mcdo_lock_send_rows(uuid[])'), true, 'T2: the helper is executable by service_role only (no PUBLIC, anon or authenticated grant)');
select ok((select p.prosecdef and p.proconfig @> array['search_path=public, pg_temp'] from pg_proc p where p.oid = 'public.mcdo_lock_send_rows(uuid[])'::regprocedure),
  'T2: the helper is SECURITY DEFINER with a pinned search_path');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_lock_send_rows(null), 0, 'T3: NULL locks nothing (failure caught: NULL meaning "every send row")');
select is(public.mcdo_lock_send_rows('{}'::uuid[]), 0, 'T3: an empty array locks nothing');
reset role;

-- T5: text tripwires on the live bodies (comments stripped). Each names the regression it guards; the behaviour is proved by the two-session scenarios R8-R14.
create function pg_temp.src(p_sig text) returns text language sql as $$ select regexp_replace(p.prosrc, '--[^\n]*', '', 'g') from pg_proc p where p.oid = p_sig::regprocedure $$;
create function pg_temp.cnt(p_src text, p_pat text) returns int language sql as $$ select ((length(p_src) - length(replace(p_src, p_pat, ''))) / length(p_pat))::int $$;
select ok(position('FOR UPDATE' in pg_temp.src('public.mcdo_link_store(uuid,uuid,uuid,boolean)')) < position('FOR NO KEY UPDATE' in pg_temp.src('public.mcdo_link_store(uuid,uuid,uuid,boolean)'))
      and position('FOR NO KEY UPDATE' in pg_temp.src('public.mcdo_link_store(uuid,uuid,uuid,boolean)')) < position('SET detachment_id = p_detachment_id' in pg_temp.src('public.mcdo_link_store(uuid,uuid,uuid,boolean)'))
      and position('id = ANY (v_locked)' in pg_temp.src('public.mcdo_link_store(uuid,uuid,uuid,boolean)')) > 0,
  'T5 link: the post is locked after the store loop and before the link UPDATE, and the move is limited to the locked stores (failure caught: #2552 returning)');
select ok(pg_temp.cnt(pg_temp.src('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'), 'FOR KEY SHARE') = 1
      and position('FOR KEY SHARE' in pg_temp.src('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)')) > position('SELECT p_store_id AS id' in pg_temp.src('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'))
      and position('FOR NO KEY UPDATE' in pg_temp.src('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)')) < position('UPDATE public.mcdo_stores' in pg_temp.src('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)')),
  'T5 unlink: the only FOR KEY SHARE is inside the union loop, and the post lock + client check come before the first store write (failure caught: #2529 returning, a write to a reassigned post)');
create function pg_temp.pos(p_src text, p_pat text, p_after int default 0) returns int language sql as $$ select case when strpos(substr(p_src, p_after + 1), p_pat) = 0 then 0 else strpos(substr(p_src, p_after + 1), p_pat) + p_after end $$;
select ok(pg_temp.pos(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'mcdo_lock_send_rows(') between 1 and pg_temp.pos(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'DELETE FROM public.mcdo_detachment_recon')
      and pg_temp.cnt(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'invalidate_mcdo_sends(') = 1
      and pg_temp.pos(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'IS DISTINCT FROM p_client_id THEN',
                      pg_temp.pos(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'FOR NO KEY UPDATE'))
          between pg_temp.pos(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'FOR NO KEY UPDATE') + 1
              and pg_temp.pos(pg_temp.src('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'), 'UPDATE public.mcdo_stores SET'),
  'T5 save: the lock-only helper runs before the recon DELETE, exactly one invalidate_mcdo_sends is left, and the client re-check sits after the posts lock and before the store UPDATE (failure caught: #2551 and the stale-client write)');
select ok(position('for update' in pg_temp.src('public.mcdo_delete_stores(uuid[])')) < position('for no key update' in pg_temp.src('public.mcdo_delete_stores(uuid[])'))
      and position('for no key update' in pg_temp.src('public.mcdo_delete_stores(uuid[])')) < position('delete from public.mcdo_stores' in pg_temp.src('public.mcdo_delete_stores(uuid[])')),
  'T5 delete_stores: the stores are locked FOR UPDATE, then the linked posts FOR NO KEY UPDATE, both before the DELETE (failure caught: the delete trigger taking posts in scan order)');

select * from finish();
rollback;
