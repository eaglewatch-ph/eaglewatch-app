-- public.audit_log and public.admin_impersonations are deny-all for session roles after
-- 20261224100400_audit_impersonation_deny_all.sql (public-copy item 1c). Executed as the REAL roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`.
--
-- Named failures this catches:
--   * a session role (an active super_admin included) regains direct read, write or PURGE of the audit
--     trail or the impersonation log (a policy or a table grant comes back);
--   * the service-role paths the app depends on break (audit writes, the impersonation stop action's
--     ended_at update, the rate-limit / last-activity views, audit_log_stats()).
-- The OLD state also refused every session statement with 42501 (its predicate read auth.users, which
-- `authenticated` cannot select), so a bare 42501 cannot tell the states apart: the refusals below pin the
-- message "permission denied for table ..." (the table-privilege refusal, which a policy never produces)
-- and the catalog is asserted directly (0 policies, no session grant of any kind).
-- profiles_elevated_implies_admin: super_admin and department_manager fixtures carry `admin` too.
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(23);

insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-aid-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a2', 'pgtap-aid-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a3', 'pgtap-aid-dm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a4', 'pgtap-aid-insuper@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['super_admin', 'admin'], status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'active'                  where id = 'a7a7a7a7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['department_manager', 'admin'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['super_admin', 'admin'], status = 'inactive' where id = 'a7a7a7a7-0000-4000-8000-0000000000a4';

-- seed rows (as postgres): one audit event, one rate-limit event (feeds v_rate_limit_hits_recent), one OPEN impersonation
insert into public.audit_log (id, actor_id, actor_role, action, metadata) values
  ('a7a7a7a7-0000-4000-8000-0000000000b1', 'a7a7a7a7-0000-4000-8000-0000000000a1', 'super_admin', 'pgtap.seed', '{}'),
  ('a7a7a7a7-0000-4000-8000-0000000000b2', 'a7a7a7a7-0000-4000-8000-0000000000a2', 'admin', 'rate_limit.exceeded', '{"limit_name":"pgtap-limit"}');
insert into public.admin_impersonations (id, impersonator_id, target_user_id) values
  ('a7a7a7a7-0000-4000-8000-0000000000c1', 'a7a7a7a7-0000-4000-8000-0000000000a1', 'a7a7a7a7-0000-4000-8000-0000000000a2');

-- Runs one statement as the named actor (a user id, 'anon' or 'service'), in its own sub-transaction, and
-- returns 'ok:<rows>' or '<sqlstate>:<message>'. Created by postgres, called as postgres.
create function pg_temp.attempt(actor text, stmt text) returns text language plpgsql as $f$
declare n bigint;
begin
  if actor = 'anon' then
    set local role anon;
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  elsif actor = 'service' then
    set local role service_role;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  else
    set local role authenticated;
    perform set_config('request.jwt.claims', json_build_object('sub', actor, 'role', 'authenticated')::text, true);
  end if;
  begin
    execute stmt;
    get diagnostics n = row_count;
    reset role;
    return 'ok:' || n;
  exception when others then
    reset role;
    return sqlstate || ':' || sqlerrm;
  end;
end
$f$;

create temp table stmts (n int, label text, tbl text, sql text);
insert into stmts values
  (1, 'audit_log select',            'audit_log',            'select id from public.audit_log'),
  (2, 'audit_log insert',            'audit_log',            $$insert into public.audit_log (actor_role, action) values ('system', 'pgtap.deny')$$),
  (3, 'audit_log update',            'audit_log',            $$update public.audit_log set action = 'pgtap.tamper'$$),
  (4, 'audit_log delete',            'audit_log',            'delete from public.audit_log'),
  (5, 'admin_impersonations select', 'admin_impersonations', 'select id from public.admin_impersonations'),
  (6, 'admin_impersonations insert', 'admin_impersonations', $$insert into public.admin_impersonations (impersonator_id, target_user_id) values ('a7a7a7a7-0000-4000-8000-0000000000a1', 'a7a7a7a7-0000-4000-8000-0000000000a2')$$),
  (7, 'admin_impersonations update', 'admin_impersonations', 'update public.admin_impersonations set ended_at = now()'),
  (8, 'admin_impersonations delete', 'admin_impersonations', 'delete from public.admin_impersonations'),
  -- authenticated holds SELECT on this view; as a security_invoker view it is judged on audit_log itself
  (9, 'v_rate_limit_hits_recent select', 'audit_log',        'select hour from public.v_rate_limit_hits_recent');

-- ---- catalog: the state itself, not only its symptoms --------------------------------------------------------------
select is((select count(*)::int from pg_class where oid in ('public.audit_log'::regclass, 'public.admin_impersonations'::regclass) and relrowsecurity), 2,
  'row level security stays enabled on both tables');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename in ('audit_log', 'admin_impersonations')), 0,
  'neither table has any policy (the three address-based policies are gone)');
select is((select count(*)::int from unnest(array['anon', 'authenticated']) r, unnest(array['public.audit_log', 'public.admin_impersonations']) t,
                  unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) v
            where has_table_privilege(r, t, v) or has_any_column_privilege(r, t, 'SELECT, INSERT, UPDATE, REFERENCES')), 0,
  'anon and authenticated hold no table or column privilege of any kind on either table');
select is((select count(*)::int from pg_class c, aclexplode(c.relacl) a
            where c.oid in ('public.audit_log'::regclass, 'public.admin_impersonations'::regclass) and a.grantee = 0), 0,
  'no grant to PUBLIC on either table');
select ok(has_table_privilege('service_role', 'public.audit_log', 'SELECT') and has_table_privilege('service_role', 'public.audit_log', 'INSERT')
      and has_table_privilege('service_role', 'public.audit_log', 'DELETE') and has_table_privilege('service_role', 'public.admin_impersonations', 'SELECT')
      and has_table_privilege('service_role', 'public.admin_impersonations', 'INSERT') and has_table_privilege('service_role', 'public.admin_impersonations', 'UPDATE')
      and has_table_privilege('service_role', 'public.admin_impersonations', 'DELETE'),
  'service_role keeps the privileges the app uses on both tables');
select is((select count(*)::int from pg_proc where oid = 'public.audit_log_stats()'::regprocedure and prosecdef), 1,
  'audit_log_stats() is still the definer function the storage panel calls');

-- ---- DENY: every session actor, every verb, both tables, the invoker view ------------------------------------------------
select results_eq($$ select label || ' => ' || pg_temp.attempt('a7a7a7a7-0000-4000-8000-0000000000a1', sql) from stmts order by n $$,
                  $$ select label || ' => 42501:permission denied for table ' || tbl from stmts order by n $$,
  'an active super_admin (+admin): refused on every verb of both tables and the view');
select results_eq($$ select label || ' => ' || pg_temp.attempt('a7a7a7a7-0000-4000-8000-0000000000a2', sql) from stmts order by n $$,
                  $$ select label || ' => 42501:permission denied for table ' || tbl from stmts order by n $$,
  'an active admin: refused on every verb of both tables and the view');
select results_eq($$ select label || ' => ' || pg_temp.attempt('a7a7a7a7-0000-4000-8000-0000000000a3', sql) from stmts order by n $$,
                  $$ select label || ' => 42501:permission denied for table ' || tbl from stmts order by n $$,
  'an active department_manager (+admin): refused on every verb of both tables and the view');
select results_eq($$ select label || ' => ' || pg_temp.attempt('a7a7a7a7-0000-4000-8000-0000000000a4', sql) from stmts order by n $$,
                  $$ select label || ' => 42501:permission denied for table ' || tbl from stmts order by n $$,
  'an inactive super_admin (+admin): refused on every verb of both tables and the view');
-- anon holds no grant on the view at all, so it is refused earlier than on the base table: the eight table statements only
select results_eq($$ select label || ' => ' || pg_temp.attempt('anon', sql) from stmts where n <= 8 order by n $$,
                  $$ select label || ' => 42501:permission denied for table ' || tbl from stmts where n <= 8 order by n $$,
  'anon: refused on every verb of both tables');

-- the refusals changed nothing (checked as postgres)
select is((select count(*)::int from public.audit_log where id in ('a7a7a7a7-0000-4000-8000-0000000000b1', 'a7a7a7a7-0000-4000-8000-0000000000b2') and action in ('pgtap.seed', 'rate_limit.exceeded')), 2,
  'both seeded audit rows are intact (not deleted, not rewritten)');
select is((select count(*)::int from public.admin_impersonations where id = 'a7a7a7a7-0000-4000-8000-0000000000c1' and ended_at is null), 1,
  'the seeded impersonation is intact and still open');

-- ---- ALLOW: the service role (every real app path) ------------------------------------------------------------------------
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action) values ('system', 'pgtap.service')$$), 'ok:1',
  'service_role inserts an audit event');
select is(pg_temp.attempt('service', $$select id from public.audit_log where id = 'a7a7a7a7-0000-4000-8000-0000000000b1'$$), 'ok:1',
  'service_role reads the audit log');
select is(pg_temp.attempt('service', $$insert into public.admin_impersonations (impersonator_id, target_user_id) values ('a7a7a7a7-0000-4000-8000-0000000000a1', 'a7a7a7a7-0000-4000-8000-0000000000a3')$$), 'ok:1',
  'service_role starts an impersonation');
select is(pg_temp.attempt('service', $$update public.admin_impersonations set ended_at = now() where id = 'a7a7a7a7-0000-4000-8000-0000000000c1' and ended_at is null$$), 'ok:1',
  'service_role stops the open impersonation (the stop action does not check its update result)');
select is((select count(*)::int from public.admin_impersonations where id = 'a7a7a7a7-0000-4000-8000-0000000000c1' and ended_at is not null), 1,
  'read-back: ended_at is now set on the row the service role updated');
select is(pg_temp.attempt('service', $$delete from public.audit_log where action = 'pgtap.service'$$), 'ok:1',
  'service_role purges an audit event');
select is(pg_temp.attempt('service', $$delete from public.admin_impersonations where target_user_id = 'a7a7a7a7-0000-4000-8000-0000000000a3'$$), 'ok:1',
  'service_role deletes an impersonation row');
select is(pg_temp.attempt('service', $$select hour from public.v_rate_limit_hits_recent where limit_name = 'pgtap-limit'$$), 'ok:1',
  'service_role reads v_rate_limit_hits_recent (the rate-limits page)');
select is(pg_temp.attempt('service', $$select uid from public.v_user_last_activity where uid = 'a7a7a7a7-0000-4000-8000-0000000000a1'$$), 'ok:1',
  'service_role reads v_user_last_activity (the users page)');
select is(pg_temp.attempt('service', 'select * from public.audit_log_stats()'), 'ok:1',
  'service_role calls audit_log_stats() (the storage panel)');

select * from finish();
rollback;
