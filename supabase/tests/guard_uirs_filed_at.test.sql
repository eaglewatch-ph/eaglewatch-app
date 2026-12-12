-- Proof for guard_uirs.filed_at (migration 20261122110100_guard_uirs_filed_at), run by `supabase test db` as real session roles.
--
-- Under test:
--   * guard_uirs_clamp_filed_at (BEFORE INSERT): NULL or future => now(); older than the offline queue's 14-day stale window
--     (STALE_MS, lib/offline/queue.ts) => now() - 14 days; a time inside the window is kept (exactly 14 days is kept). Checked on a
--     real guard identity inserting through RLS, and as service_role.
--   * guard_uirs_keep_filed_at (BEFORE UPDATE OF filed_at): a signed-in caller (guard on a revision, admin) can never move it, and
--     the update itself still succeeds (silent keep, never an error); a legacy NULL row stays NULL for them; service_role and the
--     privileged connection may correct it. An update that does not name filed_at leaves it alone.
--   * uir_queue_section now returns filed_at (RETURNS TABLE extended by DROP + CREATE): one overload, INVOKER, search_path=public
--     pinned, EXECUTE for authenticated/service_role and not anon, and the row carries the stored value.
--   * created_at is the server receipt time the "Filed late" marker trusts: a signed-in guard inserting with a back-dated created_at gets
--     now() stored; no signed-in update can move it; service_role (and the privileged connection) may still set / correct it.
--   * Catalog: both trigger functions are SECURITY INVOKER with a pinned search_path and closed to session roles.
-- Synthetic data only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(41);

insert into auth.users (id, email, aud, role) values
  ('c6c60000-0000-4000-8000-0000000000a1', 'pgtap-fa-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c6c60000-0000-4000-8000-0000000000a3', 'pgtap-fa-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'c6c60000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'c6c60000-0000-4000-8000-0000000000a3';
insert into public.detachments (id, name, area, city) values ('c6c60000-0000-4000-8000-0000000000d1', 'PGTAP-FA det', 'NCR', 'Manila');
insert into public.employees (id, employee_type, user_id) values ('c6c60000-0000-4000-8000-000000000001', 'guard', 'c6c60000-0000-4000-8000-0000000000a3');

-- ---- catalog -----------------------------------------------------------------------------------------------------------------------
select has_column('public', 'guard_uirs', 'filed_at', 'guard_uirs.filed_at exists');
select col_is_null('public', 'guard_uirs', 'filed_at', 'filed_at is nullable (rows filed before the change stay NULL)');
select ok((select count(*) = 2 from pg_proc where proname in ('guard_uirs_clamp_filed_at', 'guard_uirs_keep_filed_at') and pronamespace = 'public'::regnamespace
             and not prosecdef and proconfig @> array['search_path=public, pg_temp']),
  'both trigger functions are SECURITY INVOKER with a pinned search_path');
select ok(not has_function_privilege('authenticated', 'public.guard_uirs_clamp_filed_at()', 'execute')
      and not has_function_privilege('anon', 'public.guard_uirs_keep_filed_at()', 'execute'), 'the trigger functions are closed to session roles');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.guard_uirs'::regclass and tgname = 'trg_guard_uirs_filed_at_clamp' and (tgtype & 4) = 4 and (tgtype & 2) = 2),
  'the clamp is a BEFORE INSERT row trigger');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.guard_uirs'::regclass and tgname = 'trg_guard_uirs_filed_at_keep' and (tgtype & 16) = 16 and (tgtype & 2) = 2),
  'the keep-old guard is a BEFORE UPDATE row trigger');

-- ---- inserts through RLS as a real guard ------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a3"}', true);
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, filed_at, detachment_id) values
  ('c6c60000-0000-4000-8000-000000000101', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', null,                           'c6c60000-0000-4000-8000-0000000000d1'),
  ('c6c60000-0000-4000-8000-000000000102', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() + interval '1 day',     'c6c60000-0000-4000-8000-0000000000d1'),
  ('c6c60000-0000-4000-8000-000000000103', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() - interval '30 days',   'c6c60000-0000-4000-8000-0000000000d1'),
  ('c6c60000-0000-4000-8000-000000000104', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() - interval '3 hours',   'c6c60000-0000-4000-8000-0000000000d1'),
  ('c6c60000-0000-4000-8000-000000000105', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() - interval '14 days',   'c6c60000-0000-4000-8000-0000000000d1'),
  ('c6c60000-0000-4000-8000-000000000106', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() - interval '14 days 1 second', 'c6c60000-0000-4000-8000-0000000000d1'),
  ('c6c60000-0000-4000-8000-000000000107', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() + interval '1 second', 'c6c60000-0000-4000-8000-0000000000d1');

select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000101'), now(), 'insert with NULL filed_at => now()');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000102'), now(), 'insert with a future filed_at (+1 day) => now()');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000107'), now(), 'insert with a barely-future filed_at (+1 s) => now()');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000103'), now() - interval '14 days', 'insert older than the queue window (30 days) => now() - 14 days');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000106'), now() - interval '14 days', 'insert 1 second past the window => clamped to the window edge');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), now() - interval '3 hours', 'insert inside the window (3 hours ago) is kept as sent');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000105'), now() - interval '14 days', 'insert exactly 14 days ago is kept (the edge itself is in the window)');

-- ---- updates: a signed-in caller can never move it ----------------------------------------------------------------------------------
reset role;
update public.guard_uirs set review_status = 'for_revision' where id = 'c6c60000-0000-4000-8000-000000000104';
-- a legacy row (filed before the column existed): NULL, for_revision
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, review_status, detachment_id)
  values ('c6c60000-0000-4000-8000-000000000201', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', 'for_revision', 'c6c60000-0000-4000-8000-0000000000d1');
update public.guard_uirs set filed_at = null where id = 'c6c60000-0000-4000-8000-000000000201';

set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a3"}', true);
-- the guard's revision re-save, trying to rewrite filed_at as well
update public.guard_uirs set review_status = 'pending', filed_at = now() - interval '10 days', description = 'revised' where id = 'c6c60000-0000-4000-8000-000000000104';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), now() - interval '3 hours', 'guard revision: filed_at is kept');
select is((select review_status || '/' || description from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), 'pending/revised',
  'guard revision: the rest of the update still applied (a silent keep, not an error)');
update public.guard_uirs set review_status = 'pending', filed_at = now() - interval '1 hour' where id = 'c6c60000-0000-4000-8000-000000000201';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000201'), null, 'guard: a legacy NULL filed_at stays NULL');

-- an admin (still the `authenticated` database role) cannot move it either
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;
update public.guard_uirs set filed_at = now() - interval '5 days' where id = 'c6c60000-0000-4000-8000-000000000104';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), now() - interval '3 hours', 'admin: filed_at is kept');
update public.guard_uirs set filed_at = null where id = 'c6c60000-0000-4000-8000-000000000104';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), now() - interval '3 hours', 'admin: cannot null it either');
update public.guard_uirs set reviewer_notes = 'note' where id = 'c6c60000-0000-4000-8000-000000000104';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), now() - interval '3 hours', 'an update that does not name filed_at leaves it alone');

-- ---- uir_queue_section carries filed_at (as admin) ----------------------------------------------------------------------------------
select is((select filed_at from public.uir_queue_section('{}'::uuid[], array['c6c60000-0000-4000-8000-0000000000d1']::uuid[], 'pending', null, null, null, null, null, false, 1, 50)
            where id = 'c6c60000-0000-4000-8000-000000000101'), now(), 'uir_queue_section returns the stored filed_at');
select is((select count(*)::int from public.uir_queue_section('{}'::uuid[], array['c6c60000-0000-4000-8000-0000000000d1']::uuid[], 'pending', null, null, null, null, null, false, 1, 50)
            where filed_at is not null), (select count(*)::int from public.guard_uirs where review_status = 'pending' and filed_at is not null and detachment_id = 'c6c60000-0000-4000-8000-0000000000d1'),
  'uir_queue_section: every pending row of the scope comes back with its filed_at');

-- ---- service_role may correct it; so may the privileged connection ---------------------------------------------------------------------
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
update public.guard_uirs set filed_at = now() - interval '4 days' where id = 'c6c60000-0000-4000-8000-000000000104';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000104'), now() - interval '4 days', 'service_role can correct filed_at');
reset role;
update public.guard_uirs set filed_at = now() - interval '6 days' where id = 'c6c60000-0000-4000-8000-000000000201';
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000201'), now() - interval '6 days', 'the privileged connection can backfill a legacy NULL row');

-- ---- uir_queue_section catalog ---------------------------------------------------------------------------------------------------------
select is((select count(*)::int from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace), 1, 'uir_queue_section: exactly one overload (the DROP removed the old row type)');
select ok(exists (select 1 from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace
                    and not prosecdef and provolatile = 's' and proconfig @> array['search_path=public']),
  'uir_queue_section: INVOKER, STABLE, search_path=public carried');
select ok(has_function_privilege('authenticated', (select oid from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace), 'execute')
      and has_function_privilege('service_role',  (select oid from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace), 'execute')
      and not has_function_privilege('anon',      (select oid from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace), 'execute'),
  'uir_queue_section: EXECUTE for authenticated and service_role, not anon');

-- ---- service_role insert path --------------------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, filed_at)
  values ('c6c60000-0000-4000-8000-000000000301', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', now() - interval '1 day');
select is((select filed_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000301'), now() - interval '1 day', 'service_role insert inside the window is kept');
-- ---- created_at is a server receipt time: a session role cannot back-date it ---------------------------------------------------------
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.guard_uirs'::regclass and tgname = 'trg_guard_uirs_filed_at_keep'
                    and pg_get_triggerdef(oid) like '%UPDATE OF filed_at, created_at%'), 'the keep-old guard also fires on UPDATE OF created_at');
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a3"}', true);
set local role authenticated;
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, filed_at, created_at, detachment_id)
  values ('c6c60000-0000-4000-8000-000000000401', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3',
          now() - interval '3 days', now() - interval '3 days', now() - interval '3 days', 'c6c60000-0000-4000-8000-0000000000d1');
select is((select created_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000401'), now(),
  'guard direct insert with created_at 3 days ago => stored as now() (the late marker cannot be hidden)');
-- the guard's own UPDATE policy admits a revision re-save (for_revision -> pending), so send the row back first
reset role;
update public.guard_uirs set review_status = 'for_revision' where id = 'c6c60000-0000-4000-8000-000000000401';
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a3"}', true);
update public.guard_uirs set review_status = 'pending', created_at = now() - interval '9 days', description = 'moved?' where id = 'c6c60000-0000-4000-8000-000000000401';
select is((select review_status || '/' || description from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000401'), 'pending/moved?',
  'the revision re-save did apply (so the created_at check below is not vacuous; a silent keep, not an error)');
select is((select created_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000401'), now(), 'guard update cannot move created_at');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, created_at)
  values ('c6c60000-0000-4000-8000-000000000402', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '3 days', now() - interval '3 days');
select is((select created_at from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000402'), now() - interval '3 days',
  'service_role is unaffected: an explicit created_at is kept (imports, repairs)');
reset role;
-- ---- roving stores (20261228100200): the BEFORE INSERT pick guard and the BEFORE UPDATE keep guard, as real session roles ---------------------------------------
insert into public.detachments (id, name, area, city) values
  ('c6c60000-0000-4000-8000-0000000000d2', 'PGTAP-FA roving post', 'NCR', 'Manila'),
  ('c6c60000-0000-4000-8000-0000000000d3', 'PGTAP-FA plain post', 'NCR', 'Manila');
insert into public.mcdo_stores (id, store_code, store_name) values
  ('c6c60000-0000-4000-8000-0000000000e1', 'FA001', 'PGTAP-FA listed store'),
  ('c6c60000-0000-4000-8000-0000000000e2', 'FA002', 'PGTAP-FA unlisted store');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('c6c60000-0000-4000-8000-0000000000d2', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('c6c60000-0000-4000-8000-0000000000d2', 'c6c60000-0000-4000-8000-0000000000e1');
insert into public.stores (id, name, area, detachment_id) values ('c6c60000-0000-4000-8000-0000000000f1', 'PGTAP-FA site on the roving post', 'NCR', 'c6c60000-0000-4000-8000-0000000000d2');
select ok((select count(*) = 2 and bool_and(not prosecdef) and bool_and(proconfig @> array['search_path=public, pg_temp']) from pg_proc
            where proname in ('guard_uirs_mcdo_pick_insert', 'guard_uirs_mcdo_pick_keep') and pronamespace = 'public'::regnamespace)
      and not has_function_privilege('authenticated', 'public.guard_uirs_mcdo_pick_insert()', 'execute') and not has_function_privilege('anon', 'public.guard_uirs_mcdo_pick_keep()', 'execute'),
  'both pick guards are SECURITY INVOKER with a pinned search_path and closed to session roles');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.guard_uirs'::regclass and tgname = 'trg_guard_uirs_mcdo_pick_insert' and (tgtype & 4) = 4 and (tgtype & 2) = 2)
      and exists (select 1 from pg_trigger where tgrelid = 'public.guard_uirs'::regclass and tgname = 'trg_guard_uirs_mcdo_pick_keep' and (tgtype & 16) = 16 and (tgtype & 2) = 2
                    and pg_get_triggerdef(oid) like '%UPDATE OF mcdo_store_id%'), 'the insert guard is BEFORE INSERT, the keep guard BEFORE UPDATE OF mcdo_store_id');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a3"}', true);
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, mcdo_store_id) values
  ('c6c60000-0000-4000-8000-000000000601', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', 'c6c60000-0000-4000-8000-0000000000d2', 'c6c60000-0000-4000-8000-0000000000e1'),
  ('c6c60000-0000-4000-8000-000000000602', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', 'c6c60000-0000-4000-8000-0000000000d2', 'c6c60000-0000-4000-8000-0000000000e2'),
  ('c6c60000-0000-4000-8000-000000000603', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', 'c6c60000-0000-4000-8000-0000000000d3', 'c6c60000-0000-4000-8000-0000000000e1');
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, store_id, detachment_id, mcdo_store_id) values
  ('c6c60000-0000-4000-8000-000000000604', 'c6c60000-0000-4000-8000-000000000001', 'c6c60000-0000-4000-8000-0000000000a3', now() - interval '2 hours', 'c6c60000-0000-4000-8000-0000000000f1', null, 'c6c60000-0000-4000-8000-0000000000e1');
select is((select mcdo_store_id from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000601'), 'c6c60000-0000-4000-8000-0000000000e1'::uuid, 'a guard''s pick for a listed store of a roving post is stored');
select is((select mcdo_store_id from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000602'), null::uuid,
  'a pick for a store NOT on the list is dropped and the report still files (failure caught: a stale offline pick refusing the guard''s report, or a forged pick becoming effective)');
select is((select mcdo_store_id from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000603'), null::uuid, 'a pick on a non-roving post is dropped');
select is((select mcdo_store_id from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000604'), 'c6c60000-0000-4000-8000-0000000000e1'::uuid,
  'a guard report with NO detachment_id, whose site is on a roving post, keeps a listed pick (failure caught: the insert guard checking only the nullable detachment_id and dropping every real pick)');
reset role;
-- an admin (an authenticated session) may still edit the row, but can never move the pick
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c6c60000-0000-4000-8000-0000000000a1"}', true);
update public.guard_uirs set reviewer_notes = 'ordinary edit' where id = 'c6c60000-0000-4000-8000-000000000601';
select is((select reviewer_notes from public.guard_uirs where id = 'c6c60000-0000-4000-8000-000000000601'), 'ordinary edit', 'an ordinary update of a row that carries a pick still works (failure caught: the guard breaking every edit)');
select throws_ok($$ update public.guard_uirs set mcdo_store_id = null where id = 'c6c60000-0000-4000-8000-000000000601' $$, '42501', null,
  'a session role cannot change the pick after insert (failure caught: a signed-in user re-pointing a sent report)');
reset role;
select lives_ok($$ update public.guard_uirs set mcdo_store_id = 'c6c60000-0000-4000-8000-0000000000e1' where id = 'c6c60000-0000-4000-8000-000000000602' $$,
  'the privileged connection (and service_role / DEFINER code) may set the pick');

select * from finish();
rollback;
