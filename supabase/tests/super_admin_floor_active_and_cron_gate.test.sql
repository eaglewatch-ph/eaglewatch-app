-- RLS/guard proof for issue #2119 (super_admin floor counts ONLY active super_admins) and the cron-gate coalesce
-- (migration 20270110100000). Executed as REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
--   floor : the trigger trg_super_admin_floor refuses an UPDATE or DELETE that would leave no OTHER active super_admin
--           (role dropped, status moved to 'inactive' / 'pending', or row deleted); with a second ACTIVE super_admin each of those
--           succeeds; removing or deactivating an already inactive/pending super_admin is never blocked.
--   cron  : get_cron_job_meta / get_cron_job_recent_runs refuse a CLAIMLESS direct session (auth.role() is NULL there, so the old gate
--           was NULL and the RAISE never fired), allow the service_role claim and an active admin, refuse an inactive/pending admin.
--   F1    : offboarding the employee linked to the LAST active super_admin is refused (the offboard trigger sets the profile inactive, the
--           floor raises 23514, the employee status change rolls back); with a second active super_admin it succeeds.
--   lock  : removals are serialised by a transaction-level advisory lock (concurrent-deactivation write skew); a single session cannot
--           interleave two transactions, so the proof here is that the lock is taken BEFORE the count in the installed function text.
-- Every case runs in a sub-transaction that is rolled back, so the cases are independent. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

-- ---------------------------------------------------------------------------------------------------------------------------------
-- identities: one auth user + profile per tag
-- ---------------------------------------------------------------------------------------------------------------------------------
create temp table ft_id (tag text primary key, id uuid not null unique, status text not null, roles text[] not null);
insert into ft_id (tag, id, status, roles) values
  ('sa_active',    '21190000-0000-4000-8000-000000000001', 'active',   array['super_admin', 'admin']),  -- the only ACTIVE super_admin (phase 1)
  ('sa_inactive',  '21190000-0000-4000-8000-000000000002', 'inactive', array['super_admin', 'admin']),
  ('sa_pending',   '21190000-0000-4000-8000-000000000003', 'pending',  array['super_admin', 'admin']),
  ('sa_second',    '21190000-0000-4000-8000-000000000004', 'active',   array['guard']),                 -- becomes the second active super_admin in phase 2
  ('admin_active', '21190000-0000-4000-8000-000000000005', 'active',   array['admin']),
  ('admin_inact',  '21190000-0000-4000-8000-000000000006', 'inactive', array['admin']),
  ('admin_pend',   '21190000-0000-4000-8000-000000000007', 'pending',  array['admin']),
  ('guard',        '21190000-0000-4000-8000-000000000008', 'active',   array['guard']);
insert into auth.users (id, email, aud, role)
select id, 'pgtap-floor-' || tag || '@pgtap.invalid', 'authenticated', 'authenticated' from ft_id;
update public.profiles p set roles = i.roles, status = i.status from ft_id i where p.id = i.id;

-- Isolate the fixtures: any super_admin that already exists in this database (seed data) is set inactive with triggers off, so the
-- fixture sa_active really is the ONLY active super_admin. Rolled back with everything else.
set local session_replication_role = replica;
update public.profiles set status = 'inactive'
 where roles @> array['super_admin']::text[] and id not in (select id from ft_id);
set local session_replication_role = origin;

-- an employee linked to the only active super_admin (user_id -> sa_active) and one linked to the second one (phase 2)
create temp table ft_emp (tag text primary key, id uuid not null unique, user_tag text not null);
insert into ft_emp values
  ('emp_sa',     '21190000-0000-4000-8000-0000000000e1', 'sa_active'),
  ('emp_second', '21190000-0000-4000-8000-0000000000e2', 'sa_second');
insert into public.employees (id, employee_type, status, user_id)
  select e.id, 'guard', 'on_duty', i.id from ft_emp e join ft_id i on i.tag = e.user_tag;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- the harness: run one statement (or ';'-separated statements) under one session identity, inside a sub-transaction that is rolled back.
--   p_claims  null = a CLAIMLESS session (no request.jwt.claims at all), else the claims JSON
--   p_role    the database role to switch to (null = stay the table owner / superuser)
--   returns 'rows:N' (a SELECT's row count or the last DML's affected rows) or 'err:XXXXX' (the SQLSTATE it raised)
-- `{tag}` in a statement is replaced by that fixture's id.
-- ---------------------------------------------------------------------------------------------------------------------------------
create function pg_temp.ft_try(p_claims text, p_role text, p_stmt text) returns text language plpgsql as $f$
declare
  v_sql text := p_stmt;
  v_claims text := p_claims;
  r record;
  n bigint := 0;
begin
  for r in select tag, id from ft_id union all select tag, id from ft_emp loop
    v_sql := replace(v_sql, '{' || r.tag || '}', r.id::text);
    v_claims := replace(v_claims, '{' || r.tag || '}', r.id::text);
  end loop;
  begin
    perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
    perform set_config('request.jwt.claim.role', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    if p_role is not null then execute 'set local role ' || quote_ident(p_role); end if;
    if v_sql ~* '^\s*select' then
      execute 'select count(*) from (' || v_sql || ') q' into n;
    else
      execute v_sql;
      get diagnostics n = row_count;
    end if;
    raise exception using errcode = 'P0099', message = 'rollback';   -- undo the case; n survives (plpgsql variables are not rolled back)
  exception
    when sqlstate 'P0099' then return 'rows:' || n;
    when others then return 'err:' || sqlstate;
  end;
end $f$;

create function pg_temp.sr(p_stmt text) returns text language sql as $$
  select pg_temp.ft_try('{"role":"service_role"}', 'service_role', p_stmt)
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- FLOOR, phase 1: sa_active is the ONLY active super_admin (an inactive and a pending one exist). Removing it is refused (23514 =
-- check_violation), whichever way; the inactive/pending ones are free to go.
-- ---------------------------------------------------------------------------------------------------------------------------------
create temp table ft_floor (n int, label text, stmt text, want text);
insert into ft_floor values
  (1,  'last active: status -> inactive is refused',             $$update public.profiles set status = 'inactive' where id = '{sa_active}'$$, 'err:23514'),
  (2,  'last active: status -> pending is refused',              $$update public.profiles set status = 'pending' where id = '{sa_active}'$$, 'err:23514'),
  (3,  'last active: dropping the super_admin role is refused',  $$update public.profiles set roles = array['admin'] where id = '{sa_active}'$$, 'err:23514'),
  (4,  'last active: role dropped AND status changed is refused', $$update public.profiles set roles = array['admin'], status = 'inactive' where id = '{sa_active}'$$, 'err:23514'),
  (5,  'last active: delete is refused',                         $$delete from public.profiles where id = '{sa_active}'$$, 'err:23514'),
  (6,  'last active: a no-op status write is allowed',           $$update public.profiles set status = 'active' where id = '{sa_active}'$$, 'rows:1'),
  (7,  'last active: an unrelated role added is allowed',        $$update public.profiles set roles = array['super_admin', 'admin', 'supervisor'] where id = '{sa_active}'$$, 'rows:1'),
  (8,  'inactive super_admin: status -> pending is allowed',     $$update public.profiles set status = 'pending' where id = '{sa_inactive}'$$, 'rows:1'),
  (9,  'inactive super_admin: role drop is allowed',             $$update public.profiles set roles = array['admin'] where id = '{sa_inactive}'$$, 'rows:1'),
  (10, 'inactive super_admin: delete is allowed',                $$delete from public.profiles where id = '{sa_inactive}'$$, 'rows:1'),
  (11, 'pending super_admin: status -> inactive is allowed',     $$update public.profiles set status = 'inactive' where id = '{sa_pending}'$$, 'rows:1'),
  (12, 'pending super_admin: role drop is allowed',              $$update public.profiles set roles = array['admin'] where id = '{sa_pending}'$$, 'rows:1'),
  (13, 'pending super_admin: delete is allowed',                 $$delete from public.profiles where id = '{sa_pending}'$$, 'rows:1'),
  (14, 'activating an inactive super_admin is allowed',          $$update public.profiles set status = 'active' where id = '{sa_inactive}'$$, 'rows:1'),
  (15, 'a non-super_admin can be deactivated',                   $$update public.profiles set status = 'inactive' where id = '{admin_active}'$$, 'rows:1'),
  (16, 'a non-super_admin can be deleted',                       $$delete from public.profiles where id = '{guard}'$$, 'rows:1'),
  -- an inactive super_admin must NOT count as the survivor: removing the active one stays refused while it exists (cases 1-5 run with it present)
  (17, 'two removals in a row: deactivating the only active one is still refused after an inactive one was removed',
       $$delete from public.profiles where id = '{sa_inactive}'; update public.profiles set status = 'inactive' where id = '{sa_active}'$$, 'err:23514');
select is(pg_temp.sr(stmt), want, 'floor (service_role), only one active super_admin: ' || label) from ft_floor order by n;

-- F1: offboarding the employee linked to the last active super_admin is refused (the profile would go inactive), whichever terminal status
select is(pg_temp.sr($$update public.employees set status = 'resigned' where id = '{emp_sa}'$$), 'err:23514',
          'F1, one active super_admin: offboarding (resigned) their linked employee is refused');
select is(pg_temp.sr($$update public.employees set status = 'dismissed' where id = '{emp_sa}'$$), 'err:23514',
          'F1, one active super_admin: offboarding (dismissed) their linked employee is refused');
select is(pg_temp.sr($$update public.employees set status = 'on_sick_leave' where id = '{emp_sa}'$$), 'rows:1',
          'F1, one active super_admin: a non-offboard status change on the linked employee is allowed');
select is(pg_temp.sr($$update public.employees set status = 'resigned' where id = '{emp_second}'$$), 'rows:1',
          'F1, one active super_admin: offboarding the employee of a NON-super_admin profile (sa_second is guard-only in phase 1) is allowed');

-- the same refusal for a claimless direct session (psql / the dashboard SQL editor): the trigger is role-agnostic
select is(pg_temp.ft_try(null, null, $$update public.profiles set status = 'inactive' where id = '{sa_active}'$$), 'err:23514',
          'floor (claimless superuser session): deactivating the last active super_admin is refused');
select is(pg_temp.ft_try(null, null, $$delete from public.profiles where id = '{sa_active}'$$), 'err:23514',
          'floor (claimless superuser session): deleting the last active super_admin is refused');

-- ---------------------------------------------------------------------------------------------------------------------------------
-- FLOOR, phase 2: a SECOND active super_admin exists, so removing either one is allowed (each case is rolled back on its own).
-- ---------------------------------------------------------------------------------------------------------------------------------
update public.profiles set roles = array['super_admin', 'admin'] where id = '21190000-0000-4000-8000-000000000004';
select is(pg_temp.sr($$update public.profiles set status = 'inactive' where id = '{sa_active}'$$), 'rows:1', 'floor, two active super_admins: status -> inactive is allowed');
select is(pg_temp.sr($$update public.profiles set status = 'pending' where id = '{sa_active}'$$), 'rows:1', 'floor, two active super_admins: status -> pending is allowed');
select is(pg_temp.sr($$update public.profiles set roles = array['admin'] where id = '{sa_active}'$$), 'rows:1', 'floor, two active super_admins: dropping the role is allowed');
select is(pg_temp.sr($$delete from public.profiles where id = '{sa_active}'$$), 'rows:1', 'floor, two active super_admins: delete is allowed');
select is(pg_temp.sr($$update public.profiles set status = 'inactive' where id = '{sa_second}'$$), 'rows:1', 'floor, two active super_admins: the second one can be deactivated too');
-- F1: with a second active super_admin the offboarding succeeds (and the profile is deactivated)
select is(pg_temp.sr($$update public.employees set status = 'resigned' where id = '{emp_sa}'$$), 'rows:1', 'F1, two active super_admins: offboarding the linked employee succeeds');
select is(pg_temp.sr($$update public.employees set status = 'resigned' where id = '{emp_sa}'; update public.employees set status = 'resigned' where id = '{emp_second}'$$), 'err:23514',
          'F1, two active super_admins: offboarding both linked employees is refused at the second');
-- ... but only ONE of them: the second removal in the same case is refused (the survivor is now the last active one)
select is(pg_temp.sr($$update public.profiles set status = 'inactive' where id = '{sa_active}'; update public.profiles set status = 'inactive' where id = '{sa_second}'$$), 'err:23514',
          'floor, two active super_admins: deactivating both in turn is refused at the second');
select is(pg_temp.sr($$update public.profiles set roles = array['admin'] where id = '{sa_active}'; delete from public.profiles where id = '{sa_second}'$$), 'err:23514',
          'floor, two active super_admins: demoting one then deleting the other is refused at the second');
-- an INACTIVE super_admin does not count as the survivor even when it is the only other row holding the role
select is(pg_temp.sr($$update public.profiles set status = 'inactive' where id = '{sa_second}'; update public.profiles set status = 'inactive' where id = '{sa_active}'$$), 'err:23514',
          'floor: the inactive former super_admin is not a survivor');

-- lock: the removal path serialises on an advisory lock taken BEFORE it counts survivors (write skew between concurrent deactivations)
select ok((select p.prosrc ~ 'pg_advisory_xact_lock' from pg_proc p where p.oid = 'public.enforce_super_admin_floor()'::regprocedure),
          'lock: enforce_super_admin_floor() takes a transaction-level advisory lock');
select ok((select strpos(p.prosrc, 'pg_advisory_xact_lock') between 1 and strpos(p.prosrc, 'SELECT COUNT(*)') - 1 from pg_proc p where p.oid = 'public.enforce_super_admin_floor()'::regprocedure),
          'lock: the advisory lock is taken before the survivor count');
-- the trigger fires on every update (no column list, no WHEN), so a status-only write reaches the floor
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.profiles'::regclass and t.tgname = 'trg_super_admin_floor'
                    and t.tgattr::text = '' and t.tgqual is null),
          'trigger: trg_super_admin_floor has no column list and no WHEN (fires on a status-only update)');

-- ---------------------------------------------------------------------------------------------------------------------------------
-- CRON gate: get_cron_job_meta / get_cron_job_recent_runs. A claimless direct session used to pass (auth.role() NULL -> gate NULL).
-- ---------------------------------------------------------------------------------------------------------------------------------
create temp table ft_cron (n int, label text, claims text, rl text, tag text, want_meta text, want_runs text);
insert into ft_cron values
  (1, 'claimless superuser session',          null,                                       null,            null,           'err:P0001', 'err:P0001'),
  (2, 'claimless authenticated session',      null,                                       'authenticated', null,           'err:P0001', 'err:P0001'),
  (3, 'claimless anon session (no EXECUTE)',  null,                                       'anon',          null,           'err:42501', 'err:42501'),
  (4, 'service_role claim',                   '{"role":"service_role"}',                  'service_role',  null,           'rows:1',    'rows:0'),
  (5, 'active admin',                         '{"sub":"{admin_active}","role":"authenticated"}', 'authenticated', 'admin_active', 'rows:1', 'rows:0'),
  (6, 'active super_admin',                   '{"sub":"{sa_active}","role":"authenticated"}',    'authenticated', 'sa_active',    'rows:1', 'rows:0'),
  (7, 'inactive admin',                       '{"sub":"{admin_inact}","role":"authenticated"}',  'authenticated', 'admin_inact',  'err:P0001', 'err:P0001'),
  (8, 'pending admin',                        '{"sub":"{admin_pend}","role":"authenticated"}',   'authenticated', 'admin_pend',   'err:P0001', 'err:P0001'),
  (9, 'active non-admin (guard)',             '{"sub":"{guard}","role":"authenticated"}',        'authenticated', 'guard',        'err:P0001', 'err:P0001');
select is(pg_temp.ft_try(claims, rl, $$select 1 from public.get_cron_job_meta('pgtap-floor')$$), want_meta, 'get_cron_job_meta(): ' || label) from ft_cron order by n;
select is(pg_temp.ft_try(claims, rl, $$select 1 from public.get_cron_job_recent_runs('pgtap-floor', 1)$$), want_runs, 'get_cron_job_recent_runs(): ' || label) from ft_cron order by n;

select finish();
rollback;
