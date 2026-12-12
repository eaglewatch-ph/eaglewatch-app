-- Proof for the RLS, grants and RPC EXECUTE closure of the UIR -> McDo auto-send tables
-- (plan docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, Task 2). Executed as the real session roles
-- (`set local role` + request.jwt.claims). Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261119100000_uir_mcdo_sends.sql):
--   uir_mcdo_sends / uir_mcdo_attempts / uir_mcdo_send_events / mcdo_receipts : SELECT for admin tier, or for a supervisor /
--     scoped SA who can also see the UIR (never via submitted_by). Every other new table: admin tier SELECT only.
--   No session role can write any of them; anon has nothing; no RPC is executable by PUBLIC, anon or authenticated.
--   Franchise list scope (McDo franchise A2): the list, count and export read `skipped_franchise` rows through this same policy as the
--   caller's session. An SA profile is {guard, supervisor, sa} (lib/roles.ts), so the supervisor arm admits whatever the SA can read in
--   guard_uirs: own posts and a temporary-coverage window (owner answer a, 2026-11-20: every franchise report the SA can already open).
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- ---- fixtures (privileged connection) --------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-000000000001', 'pgtap-mcdo-admin@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000002', 'pgtap-mcdo-sa@pgtap.invalid',         'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000003', 'pgtap-mcdo-sa-none@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000004', 'pgtap-mcdo-guard-sub@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000005', 'pgtap-mcdo-guard-other@pgtap.invalid','authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000006', 'pgtap-mcdo-admin-off@pgtap.invalid',  'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'a0000000-0000-4000-8000-000000000001';
update public.profiles set roles = array['sa'],    status = 'active'   where id in ('a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003');
update public.profiles set roles = array['guard'], status = 'active'   where id in ('a0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000005');
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'a0000000-0000-4000-8000-000000000006';

insert into public.clients (id, name) values ('c0000000-0000-4000-8000-000000000001', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date)
  values ('d0000000-0000-4000-8000-000000000001', 'pgTAP McDo D1', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id)
  values ('50000000-0000-4000-8000-000000000001', 'pgTAP McDo S1', 'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001');
insert into public.employees (id, employee_type, user_id) values
  ('e0000000-0000-4000-8000-000000000001', 'sa',    'a0000000-0000-4000-8000-000000000002'),
  ('e0000000-0000-4000-8000-000000000002', 'guard', 'a0000000-0000-4000-8000-000000000004');
insert into public.sa_store_assignments (sa_id, store_id) values ('e0000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001');

update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-000000000001';

-- One approved McDo UIR submitted by guard A (…04); its send row is created by the trigger.
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
values ('b0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004',
        '50000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic');

insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase)
values ('a7700000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'test', '{}'::jsonb, 'h', 'd', 'dispatching');
insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source) values ('b0000000-0000-4000-8000-000000000001', 'received', 'queued', 'classifier');
insert into public.mcdo_receipts (response_id, uir_id, source) values ('1', 'b0000000-0000-4000-8000-000000000001', 'manual');
-- The migration seeds the real mapping; the count assertions below need exactly this one row.
delete from public.mcdo_type_mappings;
insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active) values ('blue', 'Theft', 'Theft', false, true);
insert into public.mcdo_chain_dirty (chain_group, generation) values ('g', 1);
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values ('b0000000-0000-4000-8000-000000000001', 'XX000');
insert into public.mcdo_form_imports (id, filename) values ('1b000000-0000-4000-8000-000000000001', 'synthetic.csv');
insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency) values ('1b000000-0000-4000-8000-000000000001', '2', '1', 'EAGLEWATCH');

-- ===== reads ===============================================================================================================
set local role authenticated;

select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select 'sends=' || (select count(*) from public.uir_mcdo_sends) || ',attempts=' || (select count(*) from public.uir_mcdo_attempts) || ',events=' || (select count(*) from public.uir_mcdo_send_events) || ',receipts=' || (select count(*) from public.mcdo_receipts)), 'sends=1,attempts=1,events=2,receipts=1', 'admin tier reads all four UIR-scoped tables');
select is((select (select count(*) from public.mcdo_form_settings) || '/' || (select count(*) from public.mcdo_form_targets) || '/' || (select count(*) from public.mcdo_type_mappings) || '/' || (select count(*) from public.mcdo_chain_dirty) || '/' || (select count(*) from public.mcdo_trigger_errors) || '/' || (select count(*) from public.mcdo_form_imports) || '/' || (select count(*) from public.mcdo_form_import_rows)), '1/2/1/1/1/1/1', 'admin tier reads the seven admin-only tables (targets: test + mcdo rows)');

select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select 'sends=' || (select count(*) from public.uir_mcdo_sends) || ',attempts=' || (select count(*) from public.uir_mcdo_attempts) || ',events=' || (select count(*) from public.uir_mcdo_send_events) || ',receipts=' || (select count(*) from public.mcdo_receipts)), 'sends=1,attempts=1,events=2,receipts=1', 'a scoped SA (store assignment) reads the in-scope UIR rows');
select is((select (select count(*) from public.mcdo_form_settings) || '/' || (select count(*) from public.mcdo_form_targets) || '/' || (select count(*) from public.mcdo_type_mappings) || '/' || (select count(*) from public.mcdo_chain_dirty) || '/' || (select count(*) from public.mcdo_trigger_errors) || '/' || (select count(*) from public.mcdo_form_imports) || '/' || (select count(*) from public.mcdo_form_import_rows)), '0/0/0/0/0/0/0', 'a scoped SA reads none of the admin-only tables');

select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is((select 'sends=' || (select count(*) from public.uir_mcdo_sends) || ',attempts=' || (select count(*) from public.uir_mcdo_attempts) || ',events=' || (select count(*) from public.uir_mcdo_send_events) || ',receipts=' || (select count(*) from public.mcdo_receipts)), 'sends=0,attempts=0,events=0,receipts=0', 'an unscoped SA reads nothing');

select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select 'sends=' || (select count(*) from public.uir_mcdo_sends) || ',attempts=' || (select count(*) from public.uir_mcdo_attempts) || ',events=' || (select count(*) from public.uir_mcdo_send_events) || ',receipts=' || (select count(*) from public.mcdo_receipts)), 'sends=0,attempts=0,events=0,receipts=0', 'the guard who submitted the UIR reads nothing (never via submitted_by)');

select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is((select 'sends=' || (select count(*) from public.uir_mcdo_sends) || ',attempts=' || (select count(*) from public.uir_mcdo_attempts) || ',events=' || (select count(*) from public.uir_mcdo_send_events) || ',receipts=' || (select count(*) from public.mcdo_receipts)), 'sends=0,attempts=0,events=0,receipts=0', 'another guard reads nothing');

select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is((select 'sends=' || (select count(*) from public.uir_mcdo_sends) || ',attempts=' || (select count(*) from public.uir_mcdo_attempts) || ',events=' || (select count(*) from public.uir_mcdo_send_events) || ',receipts=' || (select count(*) from public.mcdo_receipts)), 'sends=0,attempts=0,events=0,receipts=0', 'an inactive admin reads nothing');

-- ===== writes: no session role may write any new table =====================================================================
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ update public.uir_mcdo_sends set state = 'queued' $$, '42501', null, 'admin cannot UPDATE uir_mcdo_sends');
select throws_ok($$ insert into public.mcdo_receipts (response_id, uir_id, source) values ('9', 'b0000000-0000-4000-8000-000000000001', 'manual') $$,
                 '42501', null, 'admin cannot INSERT mcdo_receipts');
select throws_ok($$ delete from public.uir_mcdo_attempts $$, '42501', null, 'admin cannot DELETE uir_mcdo_attempts');
select throws_ok($$ update public.mcdo_form_settings set new_enabled = true $$, '42501', null, 'admin cannot UPDATE mcdo_form_settings (service role writes it)');

reset role;

-- ===== Franchise list scope: real roles, two SAs on two posts, a coverage-only SA ==========================================
-- Posts P2 / P3 (McDonalds client); SA-A is the Security Assistant of P2, SA-B of P3, SA-cov only covers P3 for 2026-11-10..12,
-- SA-none holds the SA profile but no assignment. Synthetic names only.
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-000000000007', 'pgtap-fr-sa-a@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000008', 'pgtap-fr-sa-b@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000009', 'pgtap-fr-sa-cov@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-00000000000a', 'pgtap-fr-sa-none@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['guard', 'supervisor', 'sa'], status = 'active'
 where id in ('a0000000-0000-4000-8000-000000000007', 'a0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000009', 'a0000000-0000-4000-8000-00000000000a');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000002', 'pgTAP McDo P2', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000003', 'pgTAP McDo P3', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.employees (id, employee_type, user_id) values
  ('e0000000-0000-4000-8000-000000000003', 'sa', 'a0000000-0000-4000-8000-000000000007'),
  ('e0000000-0000-4000-8000-000000000004', 'sa', 'a0000000-0000-4000-8000-000000000008'),
  ('e0000000-0000-4000-8000-000000000005', 'sa', 'a0000000-0000-4000-8000-000000000009'),
  ('e0000000-0000-4000-8000-000000000006', 'sa', 'a0000000-0000-4000-8000-00000000000a');
update public.employees set full_name = 'Pgtap Franchise Guard' where id = 'e0000000-0000-4000-8000-000000000002';
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000003', 'Security Assistant'),
  ('d0000000-0000-4000-8000-000000000003', 'e0000000-0000-4000-8000-000000000004', 'Security Assistant');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
  values ('d0000000-0000-4000-8000-000000000003', 'e0000000-0000-4000-8000-000000000005', '2026-11-10', '2026-11-12');

-- f1 + f4 at P2, f2 (inside the coverage window) + f3 (after it) at P3; the trigger creates each send row, then the state is forced.
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text) values
  ('b3000000-0000-4000-8000-0000000000f1', 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000002', 'approved', '2026-11-11 12:00+08', 'Theft', 'blue', 'narrative f1'),
  ('b3000000-0000-4000-8000-0000000000f2', 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000003', 'approved', '2026-11-11 12:00+08', 'Theft', 'blue', 'narrative f2'),
  ('b3000000-0000-4000-8000-0000000000f3', 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000003', 'approved', '2026-11-20 12:00+08', 'Theft', 'blue', 'narrative f3'),
  ('b3000000-0000-4000-8000-0000000000f4', 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000002', 'approved', '2026-11-25 12:00+08', 'Theft', 'blue', 'narrative f4');
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id::text like 'b3000000-0000-4000-8000-0000000000f%';

create function pg_temp.fr() returns text language sql stable as $$
  select coalesce(string_agg(right(uir_id::text, 2), ',' order by uir_id), '') from public.uir_mcdo_sends where state = 'skipped_franchise' $$;
-- the list's read: the send row, its UIR narrative and the guard's name, as the loader's embed reads them
create function pg_temp.fr_read() returns text language sql stable as $$
  select coalesce(string_agg(right(g.id::text, 2) || ':' || g.what_text || ':' || coalesce(e.full_name, '-'), ',' order by g.id), '')
    from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id left join public.employees e on e.id = g.guard_id where s.state = 'skipped_franchise' $$;
grant execute on function pg_temp.fr(), pg_temp.fr_read() to public;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is(pg_temp.fr(), 'f1,f2,f3,f4', 'an admin-tier session sees every franchise report');
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select is(pg_temp.fr(), 'f1,f4', 'the SA of post P2 sees only P2 franchise reports (an SA export of another post would leak its narrative)');
select is(pg_temp.fr_read(), 'f1:narrative f1:Pgtap Franchise Guard,f4:narrative f4:Pgtap Franchise Guard', 'that SA reads the UIR narrative and the guard name of each report the policy admits');
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000008","role":"authenticated"}', true);
select is(pg_temp.fr(), 'f2,f3', 'the SA of post P3 sees only P3 franchise reports');
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000009","role":"authenticated"}', true);
select is(pg_temp.fr(), 'f2', 'a coverage-only SA sees the covered post''s reports inside the coverage window and none outside it');
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
select is(pg_temp.fr(), '', 'an SA profile with no assignment sees no franchise report');
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is(pg_temp.fr(), '', 'the guard who submitted a franchise report does not see it (never via submitted_by)');
reset role;

-- ===== grants / RLS flags ==================================================================================================
select is(
  (select count(*)::int from unnest(array[
      'uir_mcdo_sends', 'uir_mcdo_attempts', 'uir_mcdo_send_events', 'mcdo_receipts', 'mcdo_form_settings', 'mcdo_form_targets',
      'mcdo_type_mappings', 'mcdo_chain_dirty', 'mcdo_trigger_errors', 'mcdo_form_imports', 'mcdo_form_import_rows']) t
    where not (select relrowsecurity from pg_class where oid = ('public.' || t)::regclass)),
  0, 'RLS is enabled on every new table');
select is(
  (select count(*)::int from unnest(array[
      'uir_mcdo_sends', 'uir_mcdo_attempts', 'uir_mcdo_send_events', 'mcdo_receipts', 'mcdo_form_settings', 'mcdo_form_targets',
      'mcdo_type_mappings', 'mcdo_chain_dirty', 'mcdo_trigger_errors', 'mcdo_form_imports', 'mcdo_form_import_rows']) t
    where has_table_privilege('anon', 'public.' || t, 'select,insert,update,delete')
       or has_table_privilege('authenticated', 'public.' || t, 'insert,update,delete,truncate')
       or not has_table_privilege('authenticated', 'public.' || t, 'select')),
  0, 'anon has nothing; authenticated has SELECT only on every new table');

-- ===== RPC EXECUTE closure =================================================================================================
create temp table rpcs(sig text);
insert into rpcs values
  ('public.mcdo_send_lease_acquire(uuid,integer)'), ('public.mcdo_send_lease_renew(uuid,integer)'), ('public.mcdo_send_lease_release(uuid)'),
  ('public.mcdo_send_claim(text,uuid,uuid)'),
  ('public.mcdo_send_begin_attempt(uuid,uuid,uuid,integer,jsonb,text,text,integer,text)'),
  ('public.mcdo_send_finish_attempt(uuid,text,integer,text,timestamptz)'),
  ('public.mcdo_test_begin_attempt(uuid,uuid,jsonb,text,text,text)'),
  ('public.mcdo_test_finish_attempt(uuid,text,integer,text)'),
  ('public.mcdo_send_recover(integer)'),
  ('public.mcdo_apply_chain_decisions(text,bigint,jsonb)'),
  ('public.mcdo_transition(uuid,text[],integer,text,jsonb,uuid,text,text)'),
  ('public.invalidate_mcdo_sends(uuid[],uuid,text,text)'), ('public.mcdo_save_type_mapping(bigint,text,text,text,boolean,boolean,uuid,boolean)'),
  ('public.mcdo_reconcile()'), ('public.mcdo_clear_duplicate(uuid,integer,uuid,text,text)'),
  ('public.mcdo_resolve_uncertain_sent(uuid,integer,text,uuid,text)'), ('public.mcdo_resolve_uncertain_not_sent(uuid,integer,boolean,uuid,uuid,text)'), ('public.mcdo_import_apply_match(uuid,text,integer,text,uuid,uuid,text,text)'), ('public.mcdo_loose_preview_store(uuid,uuid,uuid,integer,jsonb,jsonb)'), ('public.mcdo_loose_apply_claim(uuid,uuid,uuid)'), ('public.mcdo_loose_apply_finish(uuid,uuid,boolean,jsonb)'), ('public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)'), ('public.mcdo_receipts_guard()'), ('public.mcdo_send_stash_response(uuid,text,integer)'),
  ('public.guard_uirs_mcdo_send_sync()'), ('public.mcdo_held_counts_by_detachment()');
select is((select count(*)::int from rpcs where has_function_privilege('anon', sig::regprocedure, 'execute')
                                              or has_function_privilege('authenticated', sig::regprocedure, 'execute')),
          0, 'no RPC or trigger function is executable by anon or authenticated');
select is((select count(*)::int from rpcs r, pg_proc p, lateral aclexplode(p.proacl) a
           where p.oid = r.sig::regprocedure and a.grantee = 0 and a.privilege_type = 'EXECUTE'),
          0, 'no RPC or trigger function grants EXECUTE to PUBLIC');
select is((select count(*)::int from rpcs where not has_function_privilege('service_role', sig::regprocedure, 'execute')),
          0, 'service_role can execute every RPC and the trigger function');
select is((select count(*)::int from pg_proc p join rpcs r on p.oid = r.sig::regprocedure
           where p.prosecdef and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')),
          0, 'every SECURITY DEFINER function here pins search_path');

select * from finish();
rollback;
