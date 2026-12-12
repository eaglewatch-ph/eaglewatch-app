-- Proof for 20261230100200_delete_pending_account_atomic.sql, run by `supabase test db`.
--
-- Under test: public.delete_pending_account(...) (SECURITY DEFINER, service_role-only EXECUTE): deletes ONLY a pending, unlinked sign-up,
-- in one transaction, after re-checking the actor and the gate's read under row locks. A linked or active login is never removed.
-- Every deny test asserts the auth.users row AND the profile row survive.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

create function pg_temp.a(n int) returns uuid language sql immutable as $f$ select ('c3c3c3c3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('c4c4c4c4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.acct(n int, p_status text default 'pending', p_roles text[] default array['guard']) returns uuid language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role) values (pg_temp.a(n), 'pgtap-dp-' || n || '@pgtap.invalid', 'authenticated', 'authenticated');
  update public.profiles set status = p_status, roles = p_roles where id = pg_temp.a(n);
  return pg_temp.a(n);
end $f$;
-- what the TS gate reads, then the call (the gate's roles/status are the target's CURRENT ones unless a test mutates afterwards)
create function pg_temp.gate_roles(n int) returns text[] language sql as $f$ select roles from public.profiles where id = pg_temp.a(n) $f$;
create function pg_temp.gate_status(n int) returns text language sql as $f$ select status from public.profiles where id = pg_temp.a(n) $f$;
-- p_form = the profile_form_submitted_at the gate read (the single-account action sends NULL, the bulk action the gate's value)
create function pg_temp.dp(p_actor uuid, n int, p_roles text[], p_status text, p_form timestamptz default null) returns jsonb language sql as $f$
  select public.delete_pending_account(p_actor, pg_temp.a(n), p_roles, p_status, p_form)
$f$;
-- 'auth+profile' presence of an account
create function pg_temp.alive(n int) returns text language sql as $f$
  select (case when exists (select 1 from auth.users where id = pg_temp.a(n)) then 'auth' else '-' end) || '+' ||
         (case when exists (select 1 from public.profiles where id = pg_temp.a(n)) then 'profile' else '-' end)
$f$;

-- actors: regular admins 901-903, super admin 951
select pg_temp.acct(n, 'active', array['admin']) from generate_series(901, 903) n;
select pg_temp.acct(951, 'active', array['admin', 'super_admin']);

-- ===== allow ==================================================================================================================
select pg_temp.acct(1);
create temp table t_r(k text primary key, r jsonb);
insert into t_r select 'ok', pg_temp.dp(pg_temp.a(901), 1, pg_temp.gate_roles(1), pg_temp.gate_status(1));
select is((select r ->> 'status' from t_r where k = 'ok'), 'ok', 'pending signup: ok');
select is((select r ->> 'email' from t_r where k = 'ok'), 'pgtap-dp-1@pgtap.invalid', 'pending signup: the deleted login''s email is returned (for the audit event)');
select is(pg_temp.alive(1), '-+-', 'pending signup: the auth.users row and the profile row are gone');

-- ===== deny: linked or active ================================================================================================
select pg_temp.acct(2);
insert into public.employees (id, employee_type, status, guard_code, user_id) values (pg_temp.e(2), 'guard', 'on_duty', 'PGT-DP-2', pg_temp.a(2));
select is((pg_temp.dp(pg_temp.a(901), 2, pg_temp.gate_roles(2), pg_temp.gate_status(2))) ->> 'status', 'refused_linked', 'linked as primary: refused_linked');
select is(pg_temp.alive(2), 'auth+profile', 'linked as primary: the login and its profile survive');
select pg_temp.acct(3);
insert into public.employees (id, employee_type, status, guard_code, linked_user_ids) values (pg_temp.e(3), 'guard', 'on_duty', 'PGT-DP-3', array[pg_temp.a(3)]);
select is((pg_temp.dp(pg_temp.a(901), 3, pg_temp.gate_roles(3), pg_temp.gate_status(3))) ->> 'status', 'refused_linked', 'linked only as alias: refused_linked');
select is(pg_temp.alive(3), 'auth+profile', 'linked as alias: the login and its profile survive');
select pg_temp.acct(4, 'active');
select is((pg_temp.dp(pg_temp.a(901), 4, pg_temp.gate_roles(4), pg_temp.gate_status(4))) ->> 'status', 'refused_active', 'active, unlinked: refused_active');
select is(pg_temp.alive(4), 'auth+profile', 'active, unlinked: the login and its profile survive');
-- R1-B1: an INACTIVE unlinked login (a deactivated account) is not a pending signup
select pg_temp.acct(12, 'inactive');
select is((pg_temp.dp(pg_temp.a(901), 12, pg_temp.gate_roles(12), pg_temp.gate_status(12))) ->> 'status', 'refused_active', 'inactive, unlinked: refused (only a pending signup is deleted)');
select is(pg_temp.alive(12), 'auth+profile', 'inactive, unlinked: the login and its profile survive');
-- R1-B3: the built-in System actor is never deleted (it is inactive and unlinked)
select is((public.delete_pending_account(pg_temp.a(901), '00000000-0000-0000-0000-0000000005A5'::uuid, array[]::text[], 'inactive', null)) ->> 'status', 'forbidden', 'the System actor id, any spelling: forbidden');
select is(exists (select 1 from auth.users where id = '00000000-0000-0000-0000-0000000005a5'::uuid) and exists (select 1 from public.profiles where id = '00000000-0000-0000-0000-0000000005a5'::uuid), true, 'the System actor login and profile survive');

-- ===== deny: actor and gate staleness =========================================================================================
select pg_temp.acct(5); create temp table t_g5 as select pg_temp.gate_roles(5) as r, pg_temp.gate_status(5) as s;
update public.profiles set roles = array['guard', 'admin'] where id = pg_temp.a(5);
select is((pg_temp.dp(pg_temp.a(902), 5, (select r from t_g5), (select s from t_g5))) ->> 'status', 'forbidden', 'not-active, unlinked target promoted to admin after the gate, regular admin actor: forbidden');
select is(pg_temp.alive(5), 'auth+profile', 'promoted target: the login and its profile survive');
select is((pg_temp.dp(pg_temp.a(951), 5, (select r from t_g5), (select s from t_g5))) ->> 'status', 'changed', 'the same stale roles for a super admin actor: changed');
select is(pg_temp.alive(5), 'auth+profile', 'stale roles, super admin: the login and its profile survive');
select pg_temp.acct(6); create temp table t_g6 as select pg_temp.gate_roles(6) as r, pg_temp.gate_status(6) as s;
update public.profiles set status = 'active' where id = pg_temp.a(6);
select is((pg_temp.dp(pg_temp.a(901), 6, (select r from t_g6), (select s from t_g6))) ->> 'status', 'changed', 'status changed to active after the gate read: changed (never refused_active by accident, never deleted)');
select is(pg_temp.alive(6), 'auth+profile', 'status changed: the login and its profile survive');
select pg_temp.acct(7);
update public.profiles set status = 'inactive' where id = pg_temp.a(903);
select is((pg_temp.dp(pg_temp.a(903), 7, pg_temp.gate_roles(7), pg_temp.gate_status(7))) ->> 'status', 'forbidden', 'actor deactivated after the gate: forbidden');
select is(pg_temp.alive(7), 'auth+profile', 'actor deactivated: the login and its profile survive');
select pg_temp.acct(8, 'pending', array['guard', 'admin', 'super_admin']);
select is((pg_temp.dp(pg_temp.a(901), 8, pg_temp.gate_roles(8), pg_temp.gate_status(8))) ->> 'status', 'forbidden', 'a pending profile holding the super_admin role: forbidden for a regular actor');
select is(pg_temp.alive(8), 'auth+profile', 'super_admin target: the login and its profile survive');

-- ===== R1-B2: a profile-setup form submitted after the gate read =================================================================
select pg_temp.acct(13);
update public.profiles set profile_form_submitted_at = now() where id = pg_temp.a(13);
select is((pg_temp.dp(pg_temp.a(901), 13, pg_temp.gate_roles(13), pg_temp.gate_status(13))) ->> 'status', 'changed', 'single delete (gate saw no submission), form submitted since: changed');
select is(pg_temp.alive(13), 'auth+profile', 'form submitted since the gate: the login and its profile survive');
select is((pg_temp.dp(pg_temp.a(901), 13, pg_temp.gate_roles(13), pg_temp.gate_status(13), (select profile_form_submitted_at from public.profiles where id = pg_temp.a(13)))) ->> 'status', 'ok',
          'bulk delete (gate saw the submitted stamp), submitted-but-unlinked pending signup: ok');
select is(pg_temp.alive(13), '-+-', 'bulk delete: the login and its profile are gone');

-- ===== inconsistent / not found ==================================================================================================
select pg_temp.acct(9); delete from public.profiles where id = pg_temp.a(9);
select is((pg_temp.dp(pg_temp.a(901), 9, null, null)) ->> 'status', 'inconsistent', 'profile missing and auth.users row present: inconsistent');
select is(pg_temp.alive(9), 'auth+-', 'inconsistent: the auth row survives (not reported as deleted)');
select is((pg_temp.dp(pg_temp.a(901), 10, null, null)) ->> 'status', 'not_found', 'neither row exists: not_found');

-- ===== a row elsewhere still references the login ================================================================================
select pg_temp.acct(11);
insert into public.clients (id, name) values ('c5c5c5c5-0000-4000-8000-0000000000d1', 'pgTAP DP client');
insert into public.detachments (id, name, area, city, client_id, start_date) values ('c6c6c6c6-0000-4000-8000-0000000000d1', 'pgTAP DP D1', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.ddo_regen_requests (detachment_id, requested_by) values ('c6c6c6c6-0000-4000-8000-0000000000d1', pg_temp.a(11));
select is((pg_temp.dp(pg_temp.a(901), 11, pg_temp.gate_roles(11), pg_temp.gate_status(11))) ->> 'status', 'blocked', 'a row elsewhere still references the login (non-cascading FK): blocked');
select is(pg_temp.alive(11), 'auth+profile', 'blocked: the profile and the login survive (a failed delete did not leave the cascade half-done)');

-- ===== grants =================================================================================================================
select is((select prosecdef from pg_proc where oid = 'public.delete_pending_account(uuid,uuid,text[],text,timestamptz)'::regprocedure), true, 'delete_pending_account is SECURITY DEFINER');
select ok((select proconfig from pg_proc where oid = 'public.delete_pending_account(uuid,uuid,text[],text,timestamptz)'::regprocedure) @> array['search_path=public, pg_temp'], 'search_path is pinned to public, pg_temp');
select is(has_function_privilege('service_role', 'public.delete_pending_account(uuid,uuid,text[],text,timestamptz)', 'EXECUTE'), true, 'service_role may execute');
select is(has_function_privilege('authenticated', 'public.delete_pending_account(uuid,uuid,text[],text,timestamptz)', 'EXECUTE')
          or has_function_privilege('anon', 'public.delete_pending_account(uuid,uuid,text[],text,timestamptz)', 'EXECUTE')
          or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.delete_pending_account(uuid,uuid,text[],text,timestamptz)'::regprocedure and a.grantee = 0), false,
          'neither authenticated, anon nor PUBLIC may execute');
select is(has_table_privilege('postgres', 'auth.users', 'DELETE'), true, 'the function owner (postgres) may delete from auth.users');
set local role authenticated;
select throws_ok($$ select public.delete_pending_account(null, null, null, null, null) $$, '42501', null, 'authenticated is refused (42501)');
set local role anon;
select throws_ok($$ select public.delete_pending_account(null, null, null, null, null) $$, '42501', null, 'anon is refused (42501)');
reset role;

select * from finish();
rollback;
