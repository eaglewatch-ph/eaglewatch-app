-- Proof for public.guard_request_file (#2218; migration 20261213100000), executed as the REAL session roles (`set local role` + request.jwt.claims).
-- Run by `supabase test db` (scripts/verify.mjs `db` step).
-- Filing is ONE transaction: the request INSERT (explicit allowlisted columns, so id / filed_at / created_at defaults fire for EVERY caller, admin
-- tier included: Fable F1), its null -> pending supervisor audit row and, for swap / consecutive-DO, the no_response vote seed (ids filtered to the
-- request's store, never the subject guard: F4). SECURITY INVOKER: scoped_insert, the filer write guard and the audit policy judge every row.
-- TWIN RULE: every refusal sits next to an ALLOW twin that differs in one fact, and asserts that NOTHING was written.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

insert into auth.users (id, email, aud, role) values
  ('c5c5c5c5-0000-4000-8000-0000000000a1', 'pgtap-fi-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c5c5c5c5-0000-4000-8000-0000000000b1', 'pgtap-fi-filer@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c5c5c5c5-0000-4000-8000-0000000000b2', 'pgtap-fi-other@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'c5c5c5c5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('c5c5c5c5-0000-4000-8000-0000000000b1', 'c5c5c5c5-0000-4000-8000-0000000000b2');
insert into public.clients (id, name) values ('c5c5c5c5-0000-4000-8000-0000000000d1', 'pgTAP FI Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP FI Store',       'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('c5c5c5c5-0000-4000-8000-000000000002', 'pgTAP FI Other Store', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-0000000000d1', '2025-01-01');
-- 1 = the subject guard, 2 / 3 = co-guards of the store, 4 = a guard of the other store
insert into public.employees (id, employee_type, status, detachment_id) values
  ('c5c5c5c5-0000-4000-8000-0000000000e1', 'guard', 'on_duty', 'c5c5c5c5-0000-4000-8000-000000000001'),
  ('c5c5c5c5-0000-4000-8000-0000000000e2', 'guard', 'on_duty', 'c5c5c5c5-0000-4000-8000-000000000001'),
  ('c5c5c5c5-0000-4000-8000-0000000000e3', 'guard', 'on_duty', 'c5c5c5c5-0000-4000-8000-000000000001'),
  ('c5c5c5c5-0000-4000-8000-0000000000e4', 'guard', 'on_duty', 'c5c5c5c5-0000-4000-8000-000000000002');
-- the supervisors' own employee rows (status dismissed: never a co-guard, so the derived sets below are unchanged). fil supervises store 1 (the filing scope of
-- 20261221100000, #2312); oth has an employee row and NO assignment; e8 is a store-2 guard fil does not supervise at store 2.
insert into public.employees (id, employee_type, status, detachment_id, user_id) values
  ('c5c5c5c5-0000-4000-8000-0000000000e8', 'guard', 'dismissed', 'c5c5c5c5-0000-4000-8000-000000000001', 'c5c5c5c5-0000-4000-8000-0000000000b1'),
  ('c5c5c5c5-0000-4000-8000-0000000000e9', 'guard', 'dismissed', 'c5c5c5c5-0000-4000-8000-000000000001', 'c5c5c5c5-0000-4000-8000-0000000000b2');
insert into public.detachment_supervisors (detachment_id, employee_id) values ('c5c5c5c5-0000-4000-8000-000000000001', 'c5c5c5c5-0000-4000-8000-0000000000e8');

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'c5c5c5c5-0000-4000-8000-0000000000a1' when 'fil' then 'c5c5c5c5-0000-4000-8000-0000000000b1' when 'oth' then 'c5c5c5c5-0000-4000-8000-0000000000b2' end::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('c5c5c5c5-0000-4000-8000-0000000000e' || n::text)::uuid $f$;
create function pg_temp.as_user(p_sub uuid) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true) $f$;
-- the createRequest body; p_mod overrides / adds keys (a key set to JSON null stays a key)
create function pg_temp.body(p_type text, p_filer text, p_mod jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('request_type', p_type, 'status', 'pending', 'subject_guard_id', pg_temp.e(1), 'filing_supervisor_id', pg_temp.u(p_filer),
         'detachment_id', 'c5c5c5c5-0000-4000-8000-000000000001', 'start_date', current_date + 20, 'end_date', current_date + 20, 'date_submitted', current_date,
         'reason', p_type || ' filing') || p_mod $f$;
create function pg_temp.file(p_req jsonb, p_co uuid[] default null) returns text language sql as $f$ select format('select public.guard_request_file(%L::jsonb, %L::uuid[])', p_req, p_co) $f$;
create function pg_temp.go(p_sql text) returns jsonb language plpgsql as $f$ declare r jsonb; begin execute p_sql into r; return r; end $f$;
-- 'requests|audit rows|votes' for the filing reason p_reason
create function pg_temp.cnt(p_reason text) returns text language sql as $f$
  select (select count(*) from public.guard_requests r where r.reason = p_reason)::text
         || '|' || (select count(*) from public.guard_request_audit a join public.guard_requests r on r.id = a.request_id where r.reason = p_reason)::text
         || '|' || (select count(*) from public.guard_request_coguard_votes v join public.guard_requests r on r.id = v.request_id where r.reason = p_reason)::text $f$;
create temp table filed (k text primary key, reply jsonb);
grant all on filed to authenticated, service_role;

-- ===== shape =======================================================================================================================
select ok(not (select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.guard_request_file(jsonb,uuid[])')), 'guard_request_file is SECURITY INVOKER');
select ok((select p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc p where p.oid = to_regprocedure('public.guard_request_file(jsonb,uuid[])')), 'it carries search_path and lock_timeout (h33)');
select ok(has_function_privilege('authenticated', 'public.guard_request_file(jsonb,uuid[])', 'execute') and not has_function_privilege('anon', 'public.guard_request_file(jsonb,uuid[])', 'execute'), 'authenticated may call it, anon may not (h28)');

-- ===== the filer ===================================================================================================================
set local role authenticated;
select pg_temp.as_user(pg_temp.u('fil'));
insert into filed select 'swap', pg_temp.go(pg_temp.file(pg_temp.body('swap_day_off', 'fil'),
  array[pg_temp.e(2), pg_temp.e(3), pg_temp.e(4), pg_temp.e(1)]));   -- a co-guard list with another store's guard AND the subject guard in it (F4)
select is((select reply->>'status' from filed where k = 'swap'), 'pending', 'ALLOW: the filer files a swap request; the reply carries the new row (status pending)');
select is(pg_temp.cnt('swap_day_off filing'), '1|1|2', 'ALLOW: ONE call wrote the request, its audit row and the two DERIVED store co-guard votes (since 20261216100000 the seed trigger derives them; the list, with the other-store guard and the subject guard in it, is ignored)');
select is((select a.from_status is null and a.to_status = 'pending' and a.actor_role = 'supervisor' and a.actor_id = pg_temp.u('fil') from public.guard_request_audit a
            where a.request_id = (select (reply->>'id')::uuid from filed where k = 'swap')), true, 'ALLOW: the audit row is null -> pending, the supervisor label, written by the filer');
select is((select (v.vote = 'no_response' and v.voted_at is null)::text from public.guard_request_coguard_votes v where v.request_id = (select (reply->>'id')::uuid from filed where k = 'swap') limit 1), 'true', 'ALLOW: the seeded votes are no_response with voted_at null');
select is((select (r.id is not null and r.filed_at = now() and r.created_at = now())::text from public.guard_requests r where r.id = (select (reply->>'id')::uuid from filed where k = 'swap')), 'true', 'ALLOW: id, filed_at and created_at are set (defaults fire; the filer trigger forces the two timestamps)');
-- a vacation-leave request ignores a co-guard list (twin of the swap filing)
select is(pg_temp.go(pg_temp.file(pg_temp.body('vacation_leave', 'fil', jsonb_build_object('end_date', current_date + 22))))->>'status', 'pending', 'ALLOW: a vacation-leave request files without co-guards');
select is(pg_temp.cnt('vacation_leave filing'), '1|1|0', 'ALLOW: ... one request, one audit row, no votes');
select is(pg_temp.go(pg_temp.file(pg_temp.body('vacation_leave', 'fil', jsonb_build_object('reason', 'vl with list', 'end_date', current_date + 22)), array[pg_temp.e(2)]))->>'status', 'pending', 'ALLOW twin: a vacation-leave request WITH a co-guard list');
select is(pg_temp.cnt('vl with list'), '1|1|0', 'ALLOW: ... the list is ignored for a type without votes');
select is(pg_temp.cnt('swap_day_off filing') || '|' || (select string_agg(right(v.coguard_id::text, 2), ',' order by v.coguard_id) from public.guard_request_coguard_votes v join public.guard_requests r on r.id = v.request_id where r.reason = 'swap_day_off filing'),
          '1|1|2|e2,e3', 'the derived set is the store''s employees minus the subject: e2 and e3 (never the other store''s e4, never the subject e1)');

-- refusals: nothing written
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', '{"materialized_movement_id":null,"reason":"fk key"}')), '22023', null, 'DENY: a key outside the createRequest set (twin: the swap filing)');
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', '{"id":"c5c5c5c5-0000-4000-8000-0000000000ff","reason":"id key"}')), '22023', null, 'DENY: the caller cannot choose the id');
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', '{"status":"approved","reason":"filed approved"}')), '42501', null, 'DENY: a filer files an APPROVED request (the filer write guard judges the INSERT; twin: the pending swap filing)');
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'oth', '{"reason":"as someone else"}')), '42501', null, 'DENY: filing as another supervisor (scoped_insert; twin: filing as yourself)');
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', '{"request_type":"not_a_type","reason":"bad type"}'), array[pg_temp.e(2)]), '23514', null, 'DENY: an invalid request type fails the CHECK after nothing else was written (twin: the swap filing)');
select is(pg_temp.cnt('fk key') || '|' || pg_temp.cnt('id key') || '|' || pg_temp.cnt('filed approved') || '|' || pg_temp.cnt('as someone else') || '|' || pg_temp.cnt('bad type'),
          '0|0|0|0|0|0|0|0|0|0|0|0|0|0|0'::text, 'DENY x5: no request, audit row or vote exists for any refused filing');

-- FILING SCOPE (#2312): the RPC is SECURITY INVOKER, so the filer write guard judges it like a direct INSERT. Twin of every deny: the swap filing above (assigned supervisor, store-1 guard, store 1)
select pg_temp.as_user(pg_temp.u('oth'));
select throws_ok(pg_temp.file(pg_temp.body('vacation_leave', 'oth', '{"reason":"scope no assignment"}')), '42501', null, 'SCOPE DENY: a supervisor with an employee row but no detachment_supervisors row files for a store-1 guard through the RPC');
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(pg_temp.file(pg_temp.body('vacation_leave', 'fil', jsonb_build_object('reason', 'scope foreign guard', 'subject_guard_id', pg_temp.e(4)))), '42501', null, 'SCOPE DENY: the supervisor of store 1 names a guard who belongs to store 2');
select throws_ok(pg_temp.file(pg_temp.body('vacation_leave', 'fil', '{"reason":"scope foreign store","detachment_id":"c5c5c5c5-0000-4000-8000-000000000002"}')), '42501', null, 'SCOPE DENY: the supervisor of store 1 files at store 2, a store they do not supervise');
select is(pg_temp.cnt('scope no assignment') || '|' || pg_temp.cnt('scope foreign guard') || '|' || pg_temp.cnt('scope foreign store'), '0|0|0|0|0|0|0|0|0'::text, 'SCOPE DENY x3: no request, audit row or vote exists for any refused filing');

-- ===== an admin-tier filer (F1): the filer trigger does not act, so only the explicit column list keeps the defaults ================
select pg_temp.as_user(pg_temp.u('adm'));
insert into filed select 'adm', pg_temp.go(pg_temp.file(pg_temp.body('swap_day_off', 'adm', '{"reason":"admin filing"}'), array[pg_temp.e(2)]));
select is((select reply->>'status' from filed where k = 'adm'), 'pending', 'F1 ALLOW: an admin-tier user files a request');
select is((select (r.id is not null and r.filed_at is not null and r.created_at is not null and r.filed_at > now() - interval '1 minute')::text from public.guard_requests r where r.id = (select (reply->>'id')::uuid from filed where k = 'adm')),
          'true', 'F1: id, filed_at and created_at are set for the admin-tier filer too (defaults fired)');
select is(pg_temp.cnt('admin filing'), '1|1|2', 'F1: request, supervisor-label audit row and the two DERIVED votes (the list [e2] was ignored: the trigger seeds every store co-guard) together');
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'adm', '{"status":"approved","reason":"admin approved"}')), '42501', null, 'F1 DENY: even an admin-tier filer cannot file a non-pending request through the RPC (twin: the pending admin filing)');
select is(pg_temp.cnt('admin approved'), '0|0|0', 'F1 DENY: nothing written');

-- ===== not signed in ===============================================================================================================
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', '{"reason":"anon"}')), '42501', null, 'DENY: anon holds no EXECUTE');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '', true);
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', '{"reason":"service"}')), '42501', null, 'DENY: service_role has no auth.uid(), so no actor for the audit row (twin: the signed-in filings)');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
