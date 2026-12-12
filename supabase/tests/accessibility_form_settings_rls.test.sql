-- Proof for migration 20270103100000_accessibility_form_settings, executed as the real session roles (`set local role` +
-- request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--   * catalog: RLS on both tables; sessions hold SELECT only; anon and PUBLIC hold nothing; service_role keeps its writes; the save RPC
--     is executable by authenticated only; one single-row key
--   * allow: a super admin and an unrestricted classified admin save (first insert AND update); every signed-in user reads the live row;
--     the admin tier reads the history
--   * deny: a Deployment-restricted classified admin, an unclassified admin, a supervisor, a guard, an inactive super admin, anon:
--     the RPC is refused; direct INSERT / UPDATE / DELETE on the table is refused at the grant for every session role
--   * revision: first save = 1, a stale or NULL expected revision is refused with the conflict error and writes nothing
--   * payload: a crafted save (unknown key, bad status, wrong type, oversize) writes nothing; a locked field is stored as 'required'
--   * atomicity: an audit failure rolls the settings and history rows back
-- Read-backs run as the privileged connection, so a row counts only if it really landed. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(68);

-- ---- fixtures ------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('f6000000-0000-4000-8000-000000000001', 'pgtap-af-super@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000002', 'pgtap-af-deploy@pgtap.invalid',  'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000003', 'pgtap-af-viewer@pgtap.invalid',  'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000004', 'pgtap-af-nocls@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000005', 'pgtap-af-sup@pgtap.invalid',     'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000006', 'pgtap-af-guard@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000007', 'pgtap-af-inact@pgtap.invalid',   'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin','super_admin'], status = 'active' where id = 'f6000000-0000-4000-8000-000000000001';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = 'f6000000-0000-4000-8000-000000000002';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = 'f6000000-0000-4000-8000-000000000003';
update public.profiles set roles = array['admin'], status = 'active' where id = 'f6000000-0000-4000-8000-000000000004';
update public.profiles set roles = array['supervisor'], status = 'active', admin_classifications = array['materials'] where id = 'f6000000-0000-4000-8000-000000000005';
update public.profiles set roles = array['guard'], status = 'active' where id = 'f6000000-0000-4000-8000-000000000006';
update public.profiles set roles = array['admin','super_admin'], status = 'inactive' where id = 'f6000000-0000-4000-8000-000000000007';
-- the Deployment restriction matrix this file reasons about, nothing else: materials may write; hr may only read
delete from public.admin_section_restrictions where section_key = 'deployment';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'deployment', 'write');

-- ===== catalog =============================================================================================================
select ok((select relrowsecurity from pg_class where oid = 'public.accessibility_form_settings'::regclass), 'RLS is enabled on the settings table');
select ok((select relrowsecurity from pg_class where oid = 'public.accessibility_form_settings_history'::regclass), 'RLS is enabled on the history table');
select ok(has_table_privilege('authenticated', 'public.accessibility_form_settings', 'SELECT'), 'authenticated reads the settings table');
select ok(not has_table_privilege('authenticated', 'public.accessibility_form_settings', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
          'authenticated holds no write privilege on the settings table (the RPC is the only writer)');
select ok(has_table_privilege('authenticated', 'public.accessibility_form_settings_history', 'SELECT')
          and not has_table_privilege('authenticated', 'public.accessibility_form_settings_history', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
          'authenticated holds SELECT only on the history table');
select ok(not exists (select 1 from pg_attribute where attrelid in ('public.accessibility_form_settings'::regclass, 'public.accessibility_form_settings_history'::regclass)
                        and attnum > 0 and not attisdropped
                        and (has_column_privilege('authenticated', attrelid, attnum, 'INSERT') or has_column_privilege('authenticated', attrelid, attnum, 'UPDATE'))),
          'no column of either table is insertable or updatable by authenticated');
select ok(not has_table_privilege('anon', 'public.accessibility_form_settings', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege('anon', 'public.accessibility_form_settings_history', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
          'anon holds nothing on either table');
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a
            where c.oid in ('public.accessibility_form_settings'::regclass, 'public.accessibility_form_settings_history'::regclass) and a.grantee = 0),
          0, 'PUBLIC holds nothing on either table');
select ok((select bool_and(has_table_privilege('service_role', t, p))
             from unnest(array['public.accessibility_form_settings', 'public.accessibility_form_settings_history']) as t,
                  unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) as p),
          'service_role keeps SELECT, INSERT, UPDATE and DELETE on both tables (each checked individually)');
select is((select array_agg(polname::text order by polname) from pg_policy where polrelid = 'public.accessibility_form_settings'::regclass),
          array['accessibility_form_settings: read signed-in'], 'the settings table has the one SELECT policy and no write policy');
select is((select array_agg(polname::text order by polname) from pg_policy where polrelid = 'public.accessibility_form_settings_history'::regclass),
          array['accessibility_form_settings_history: admin tier read'], 'the history table has the one admin-tier SELECT policy and no write policy');
select ok(has_function_privilege('authenticated', 'public.save_accessibility_form_settings(jsonb, integer)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.save_accessibility_form_settings(jsonb, integer)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, lateral aclexplode(p.proacl) a
                           where p.oid = 'public.save_accessibility_form_settings(jsonb, integer)'::regprocedure and a.grantee = 0),
          'the save RPC is executable by authenticated; anon and PUBLIC hold no EXECUTE');
select ok((select prosecdef and exists (select 1 from unnest(proconfig) c where c like 'search_path=%')
             and prosrc like '%accessibility_form_can_edit%' from pg_proc where oid = 'public.save_accessibility_form_settings(jsonb, integer)'::regprocedure),
          'the save RPC is SECURITY DEFINER with a pinned search_path and calls the edit gate');
select throws_ok($$ insert into public.accessibility_form_settings (id, settings, revision) values (false, '{}', 1) $$,
                 '23514', null, 'a row with id = false is refused by the check');

-- ===== the edit gate (as each real caller) ================================================================================
create temp table _gate (who text, ok boolean);
grant all on _gate to public;
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
insert into _gate select 'super', public.accessibility_form_can_edit();
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
insert into _gate select 'deploy', public.accessibility_form_can_edit();
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
insert into _gate select 'viewer', public.accessibility_form_can_edit();
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
insert into _gate select 'nocls', public.accessibility_form_can_edit();
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
insert into _gate select 'sup', public.accessibility_form_can_edit();
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
insert into _gate select 'guard', public.accessibility_form_can_edit();
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000007","role":"authenticated"}', true);
insert into _gate select 'inactive', public.accessibility_form_can_edit();
reset role;
select ok((select ok from _gate where who = 'super'), 'gate: an active super admin may edit');
select ok((select ok from _gate where who = 'deploy'), 'gate: a classified admin whose classification is not write-restricted on deployment may edit');
select ok(not (select ok from _gate where who = 'viewer'), 'gate: a classified admin restricted from writing deployment may not');
select ok(not (select ok from _gate where who = 'nocls'), 'gate: an admin with no classification (not super admin / manager) may not');
select ok(not (select ok from _gate where who = 'sup'), 'gate: a supervisor (not admin tier) may not, whatever their classification');
select ok(not (select ok from _gate where who = 'guard'), 'gate: a guard may not');
select ok(not (select ok from _gate where who = 'inactive'), 'gate: an inactive super admin may not');

-- ===== deny: the RPC and direct writes, before any row exists ==============================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 0) $$,
                 '42501', 'accessibility_form: not allowed', 'a guard cannot save through the RPC');
select throws_ok($$ insert into public.accessibility_form_settings (id, settings, revision) values (true, '{"title":"Hacked"}', 1) $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'a guard cannot INSERT the table directly');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 0) $$,
                 '42501', 'accessibility_form: not allowed', 'a supervisor cannot save through the RPC');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 0) $$,
                 '42501', 'accessibility_form: not allowed', 'a Deployment-restricted admin is refused on the first insert');
select throws_ok($$ insert into public.accessibility_form_settings (id, settings, revision) values (true, '{"title":"Hacked"}', 1) $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'the restricted admin cannot INSERT the table directly either');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 0) $$,
                 '42501', 'accessibility_form: not allowed', 'an unclassified admin is refused');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 0) $$,
                 '42501', 'accessibility_form: not allowed', 'an inactive super admin is refused');

reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 0) $$,
                 '42501', 'permission denied for function save_accessibility_form_settings', 'anon cannot execute the RPC');
select throws_ok($$ select count(*) from public.accessibility_form_settings $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'anon cannot SELECT the table');

reset role;
select is((select count(*)::int from public.accessibility_form_settings) + (select count(*)::int from public.accessibility_form_settings_history)
          + (select count(*)::int from public.audit_log where action = 'accessibility_form.update'),
          0, 'every refused attempt so far wrote no settings, history or audit row');

-- ===== allow: the first save (revision 0 -> 1) =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select (public.save_accessibility_form_settings(
             '{"title":"Pgtap Title","fields":{"city":{"label":"Lungsod","status":"hidden"},"civil_status":{"label":"Civil","status":"hidden"}}}'::jsonb, 0)) ->> 'revision'),
          '1', 'an unrestricted classified admin saves the first revision (the insert) and gets revision 1 back');

reset role;
select is((select revision from public.accessibility_form_settings), 1, 'the row landed at revision 1');
select is((select updated_by from public.accessibility_form_settings), 'f6000000-0000-4000-8000-000000000002'::uuid, 'updated_by is the caller');
select is((select settings #>> '{fields,civil_status,status}' from public.accessibility_form_settings), 'required',
          'a locked field sent as hidden is stored as required');
select is((select settings #>> '{fields,city,status}' from public.accessibility_form_settings), 'hidden', 'an ordinary field keeps the status it was sent');
select is((select count(*)::int from public.accessibility_form_settings_history where revision = 1), 1, 'the history row for revision 1 exists');
select is((select count(*)::int from public.audit_log where action = 'accessibility_form.update' and (metadata ->> 'revision')::int = 1
             and actor_id = 'f6000000-0000-4000-8000-000000000002' and resource_id = 'singleton'), 1, 'one audit row names the revision and the actor');
select ok((select metadata -> 'changedKeys' @> '["title", "city", "civil_status"]'::jsonb and metadata -> 'statusChanges' ->> 'city' = 'hidden'
             and not (metadata::text like '%Pgtap Title%') and not (metadata::text like '%Lungsod%')
             from public.audit_log where action = 'accessibility_form.update' and (metadata ->> 'revision')::int = 1),
          'the audit row lists the changed keys and status values and none of the free text');

-- ===== reads: every signed-in role sees the live row; only the admin tier sees the history ================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is((select revision from public.accessibility_form_settings), 1, 'a guard reads the live row');
select is((select count(*)::int from public.accessibility_form_settings_history), 0, 'a guard reads no history row (admin tier only)');
select throws_ok($$ update public.accessibility_form_settings set settings = '{"title":"Hacked"}' $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'a guard cannot UPDATE the live row');
select throws_ok($$ delete from public.accessibility_form_settings $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'a guard cannot DELETE the live row');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is((select count(*)::int from public.accessibility_form_settings_history), 1, 'the admin tier reads the history (even a write-restricted admin: it is a read)');
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Hacked"}'::jsonb, 1) $$,
                 '42501', 'accessibility_form: not allowed', 'the Deployment-restricted admin is refused on an update too');
select throws_ok($$ update public.accessibility_form_settings set settings = '{"title":"Hacked"}' $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'the restricted admin cannot UPDATE the table directly');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ update public.accessibility_form_settings set settings = '{"title":"Hacked"}' $$,
                 '42501', 'permission denied for table accessibility_form_settings', 'even a super admin cannot UPDATE the table directly');
select throws_ok($$ insert into public.accessibility_form_settings_history (revision, settings) values (9, '{}') $$,
                 '42501', 'permission denied for table accessibility_form_settings_history', 'even a super admin cannot INSERT a history row directly');

-- ===== revision rules ======================================================================================================
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Stale"}'::jsonb, 0) $$,
                 'P0001', 'accessibility_form_conflict', 'saving from revision 0 once the row exists is a conflict');
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Stale"}'::jsonb, 5) $$,
                 'P0001', 'accessibility_form_conflict', 'a wrong expected revision is a conflict');
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Null"}'::jsonb, null) $$,
                 'P0001', 'accessibility_form_bad_payload', 'a NULL expected revision is refused');
select is((select (public.save_accessibility_form_settings('{"title":"Second","fields":{"city":{"status":"required"}}}'::jsonb, 1)) ->> 'revision'),
          '2', 'a super admin saves from revision 1 and gets revision 2');

reset role;
select is((select revision from public.accessibility_form_settings), 2, 'the row is at revision 2');
select is((select settings ->> 'title' from public.accessibility_form_settings), 'Second', 'the settings were replaced');
select is((select count(*)::int from public.accessibility_form_settings_history), 2, 'two history rows (one per saved revision)');
select is((select settings ->> 'title' from public.accessibility_form_settings_history where revision = 1), 'Pgtap Title', 'history keeps the earlier revision untouched (before / after)');
select is((select count(*)::int from public.audit_log where action = 'accessibility_form.update'), 2, 'two audit rows; the refused and conflicting calls wrote none');
select is((select count(*)::int from public.accessibility_form_settings), 1, 'still a single row');

-- ===== crafted payloads write nothing ======================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"evil":"x"}'::jsonb, 2) $$,
                 'P0001', 'accessibility_form_bad_payload', 'an unknown top-level key is refused');
select throws_ok($$ select public.save_accessibility_form_settings('{"fields":{"evil_key":{}}}'::jsonb, 2) $$,
                 'P0001', 'accessibility_form_bad_payload', 'an unknown field key is refused');
select throws_ok($$ select public.save_accessibility_form_settings('{"fields":{"city":{"status":"gone"}}}'::jsonb, 2) $$,
                 'P0001', 'accessibility_form_bad_payload', 'a status outside required / optional / hidden is refused');
select throws_ok($$ select public.save_accessibility_form_settings('{"fields":{"city":{"label":5}}}'::jsonb, 2) $$,
                 'P0001', 'accessibility_form_bad_payload', 'a non-string label is refused');
select throws_ok($$ select public.save_accessibility_form_settings('[]'::jsonb, 2) $$,
                 'P0001', 'accessibility_form_bad_payload', 'a non-object payload is refused');
select throws_ok($$ select public.save_accessibility_form_settings(jsonb_build_object('intro', repeat('x', 20000)), 2) $$,
                 'P0001', 'accessibility_form_bad_payload', 'a payload over 16 KB is refused');

reset role;
select is((select revision from public.accessibility_form_settings) * 100 + (select count(*)::int from public.accessibility_form_settings_history) * 10
            + (select count(*)::int from public.audit_log where action = 'accessibility_form.update'),
          222, 'the crafted saves changed neither the settings revision, the history nor the audit trail');

-- ===== atomicity: an audit failure rolls the save back =====================================================================
alter table public.audit_log add constraint _pgtap_af_block check (action <> 'accessibility_form.update') not valid;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.save_accessibility_form_settings('{"title":"Third"}'::jsonb, 2) $$,
                 '23514', null, 'an audit insert that fails fails the save');
reset role;
alter table public.audit_log drop constraint _pgtap_af_block;
select is((select revision from public.accessibility_form_settings) * 10 + (select count(*)::int from public.accessibility_form_settings_history),
          22, 'the settings row and the history stayed at revision 2 (nothing half-written)');
select is((select settings ->> 'title' from public.accessibility_form_settings), 'Second', 'the live title is still the last good one');

select * from finish();
rollback;
