-- Proof for the guard-phone lock (PR B migrations F1 20261219100400_guard_phone_gated_reads.sql + F2 20261219100500_guard_phone_column_lock.sql):
-- guard phone numbers (branch_guard_slots.guard_phone, temp_out_guards.guard_phone, guard_slot_history.old_/new_guard_phone) are readable only by
-- the admin tier (company-wide) and by the SA / supervisors of THEIR OWN client or detachments (#2448, 20270118100100_guard_phone_reads_client_scope.sql),
-- through gated DEFINER readers, and no signed-in role can SELECT the columns directly.
-- Executed as the REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db`; everything rolls back; synthetic data only.
--
-- TWO STATES, ONE SUITE. `supabase test db` applies every migration, so the committed state is F1 + F2. The slot writers (set_guard_slot,
-- move_guard_slot, link_temp_out_guard) must work in BOTH states (the prod window between F1 and F2 is real), so the writer block runs twice:
-- first in the F1 + F2 state, then, inside this transaction, with the column privileges put back to the F1-only state
-- (`grant select on <table> to authenticated`), and finally the F2 lock is re-applied and compared with the privilege snapshot taken at the start.
--
-- Fixture users (n): 1 admin, 2 department_manager, 3 SA (profile role sa, supervises D1), 4 linked-alias SA (supervises D2, same client as D1),
-- 5 head SA of client C2, 6 WRITER-ONLY SA (supervises D4, same client as D1, through detachment_supervisors, profile role 'guard': no display role),
-- 7 supervisor-only (profile role supervisor, no supervisor row), 8 plain guard, 9 inactive SA (supervises D5), 10 SA of D3 only (client C2),
-- 11 sa+supervisor SA of D6 (C2), 12 supervisor with a 'Detachment Commander' row at D1, 13 MIXED sa+supervisor: SA of D7 (C1) and commander at D8 (C2),
-- 14 guard-role profile holding a commander row at D1, 15 linked-login supervisor (linked_user_ids) with a commander row at D1,
-- 16 supervisor login that is PRIMARY on employee 16 (commander at D2) and also an ALIAS of employee 17 (commander at D7): the portal's pick rule resolves
-- employee 16 only, 17 supervisor login that is an alias of TWO employees (18: commander at D1, 19: commander at D2) and primary on none: no employee,
-- 18 supervisor login that is PRIMARY on TWO employees (22: commander at D1, 23: commander at D2; legacy duplicate holders): the lowest employee id only (beyond12__caller_employee_id).
-- D1, D2, D4, D5, D7 belong to client C1, D3, D6, D8 to client C2. (A detachment has at most one SA: the writer predicate is CLIENT-wide, so the writer-only SA
-- supervises D4 and the inactive SA D5, and both are judged on D1.)
begin;
create extension if not exists pgtap with schema extensions;
select plan(323);

-- ---- helpers -----------------------------------------------------------------------------------------------------------------------------
create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('a1a1a1a1-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('a1a1a1a1-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('d1d1d1d1-0000-4000-8000-00000000000' || n::text)::uuid $$;
create function pg_temp.tid(n int) returns uuid language sql immutable as $$ select ('7e7e7e7e-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.w(n int) returns void language plpgsql as $$
begin
  execute 'set local role authenticated';
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
end $$;
create function pg_temp.svc() returns void language plpgsql as $$
begin
  execute 'set local role service_role';
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
end $$;
create function pg_temp.root() returns void language plpgsql as $$ begin execute 'reset role'; end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- privileged readers (SECURITY DEFINER in pg_temp: owned by the test connection) so a role-switched caller can verify what it did
create function pg_temp.ph(p_det uuid, p_slot int) returns text language sql security definer as $$
  select guard_phone from public.branch_guard_slots where detachment_id = p_det and slot_number = p_slot $$;
create function pg_temp.nm(p_det uuid, p_slot int) returns text language sql security definer as $$
  select guard_name from public.branch_guard_slots where detachment_id = p_det and slot_number = p_slot $$;
create function pg_temp.rowc(p_det uuid, p_slot int) returns int language sql security definer as $$
  select count(*)::int from public.branch_guard_slots where detachment_id = p_det and slot_number = p_slot $$;
create function pg_temp.hc(p_det uuid) returns int language sql security definer as $$
  select count(*)::int from public.guard_slot_history where detachment_id = p_det $$;
-- history rows of (slot, action) with exactly these phones (NULL-safe)
create function pg_temp.hq(p_det uuid, p_slot int, p_action text, p_old text, p_new text) returns int language sql security definer as $$
  select count(*)::int from public.guard_slot_history where detachment_id = p_det and slot_number = p_slot and action = p_action
     and old_guard_phone is not distinct from p_old and new_guard_phone is not distinct from p_new $$;
create function pg_temp.tphone(p_id uuid) returns text language sql security definer as $$ select guard_phone from public.temp_out_guards where id = p_id $$;
create function pg_temp.temp_emp(p_id uuid) returns uuid language sql security definer as $$ select employee_id from public.temp_out_guards where id = p_id $$;
-- rows an UPDATE of the slots of one detachment touched, as the calling role (0 = the write policies hid every row)
create function pg_temp.upd_ok(p_det uuid) returns boolean language plpgsql as $$
declare c int;
begin update public.branch_guard_slots set updated_at = updated_at where detachment_id = p_det; get diagnostics c = row_count; return c > 0; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.tid(int), pg_temp.w(int), pg_temp.svc(), pg_temp.root(), pg_temp.st(text),
  pg_temp.ph(uuid, int), pg_temp.nm(uuid, int), pg_temp.rowc(uuid, int), pg_temp.hc(uuid), pg_temp.hq(uuid, int, text, text, text),
  pg_temp.tphone(uuid), pg_temp.temp_emp(uuid), pg_temp.upd_ok(uuid) to public;

-- ---- fixtures (privileged) ---------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-phone-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 18) n;
update public.profiles set roles = array['admin'],              status = 'active'   where id = pg_temp.u(1);
update public.profiles set roles = array['admin', 'department_manager'], status = 'active' where id = pg_temp.u(2);   -- the check profiles_elevated_implies_admin requires the literal
update public.profiles set roles = array['sa'],                 status = 'active'   where id in (pg_temp.u(3), pg_temp.u(4), pg_temp.u(5), pg_temp.u(10));
update public.profiles set roles = array['guard'],              status = 'active'   where id in (pg_temp.u(6), pg_temp.u(8), pg_temp.u(14));
update public.profiles set roles = array['supervisor'],         status = 'active'   where id in (pg_temp.u(7), pg_temp.u(12), pg_temp.u(15), pg_temp.u(16), pg_temp.u(17), pg_temp.u(18));
update public.profiles set roles = array['sa', 'supervisor'],   status = 'active'   where id in (pg_temp.u(11), pg_temp.u(13));   -- every real SA also carries 'supervisor'
update public.profiles set roles = array['sa'],                 status = 'inactive' where id = pg_temp.u(9);

insert into public.clients (id, name) values ('c1c1c1c1-0000-4000-8000-0000000000a1', 'pgTAP phone C1'), ('c1c1c1c1-0000-4000-8000-0000000000a2', 'pgTAP phone C2');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP phone D1', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP phone D2', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  (pg_temp.d(3), 'pgTAP phone D3', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a2', '2025-01-01'),
  (pg_temp.d(4), 'pgTAP phone D4', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  (pg_temp.d(5), 'pgTAP phone D5', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  (pg_temp.d(6), 'pgTAP phone D6', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a2', '2025-01-01'),
  (pg_temp.d(7), 'pgTAP phone D7', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  (pg_temp.d(8), 'pgTAP phone D8', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a2', '2025-01-01');
-- employees 16-19 give one login two employee rows (a primary plus an alias, two aliases) and 22-23 two primary rows: data the one-holder trigger now refuses but prod may still hold (#2448)
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  (pg_temp.e(3), 'sa', pg_temp.u(3), '{}'),
  (pg_temp.e(4), 'sa', null, array[pg_temp.u(4)]),
  (pg_temp.e(5), 'sa', pg_temp.u(5), '{}'),
  (pg_temp.e(6), 'sa', pg_temp.u(6), '{}'),
  (pg_temp.e(9), 'sa', pg_temp.u(9), '{}'),
  (pg_temp.e(10), 'sa', pg_temp.u(10), '{}'),
  (pg_temp.e(11), 'sa', pg_temp.u(11), '{}'),
  (pg_temp.e(12), 'supervisor', pg_temp.u(12), '{}'),
  (pg_temp.e(13), 'sa', pg_temp.u(13), '{}'),
  (pg_temp.e(14), 'supervisor', pg_temp.u(14), '{}'),
  (pg_temp.e(15), 'supervisor', null, array[pg_temp.u(15)]),
  (pg_temp.e(16), 'supervisor', pg_temp.u(16), '{}'),
  (pg_temp.e(17), 'supervisor', null, array[pg_temp.u(16)]),
  (pg_temp.e(18), 'supervisor', null, array[pg_temp.u(17)]),
  (pg_temp.e(19), 'supervisor', null, array[pg_temp.u(17)]),
  (pg_temp.e(21), 'guard', null, '{}'),
  (pg_temp.e(22), 'supervisor', pg_temp.u(18), '{}'),
  (pg_temp.e(23), 'supervisor', pg_temp.u(18), '{}');
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(3), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(4), 'Security Assistant'),
  (pg_temp.d(4), pg_temp.e(6), 'Security Assistant'),
  (pg_temp.d(5), pg_temp.e(9), 'Security Assistant'),
  (pg_temp.d(3), pg_temp.e(10), 'Security Assistant'),
  (pg_temp.d(6), pg_temp.e(11), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(12), 'Detachment Commander'),
  (pg_temp.d(7), pg_temp.e(13), 'Security Assistant'),
  (pg_temp.d(8), pg_temp.e(13), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(14), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(15), 'Detachment Commander'),
  (pg_temp.d(2), pg_temp.e(16), 'Detachment Commander'),
  (pg_temp.d(7), pg_temp.e(17), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(18), 'Detachment Commander'),
  (pg_temp.d(2), pg_temp.e(19), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(22), 'Detachment Commander'),
  (pg_temp.d(2), pg_temp.e(23), 'Detachment Commander');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.e(5), 'c1c1c1c1-0000-4000-8000-0000000000a2');

-- display fixtures (slot 90 of D1 / D3; temp-out; history with phones)
insert into public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone) values
  (pg_temp.d(1), 90, 'Disp1', '9001'), (pg_temp.d(3), 90, 'Disp3', '9003'), (pg_temp.d(1), 91, 'NoPhone', null),
  (pg_temp.d(2), 90, 'Disp2', '9002'), (pg_temp.d(6), 90, 'Disp6', '9006'), (pg_temp.d(7), 90, 'Disp7', '9007'), (pg_temp.d(8), 90, 'Disp8', '9008');
insert into public.temp_out_guards (id, detachment_id, guard_name, guard_phone) values (pg_temp.tid(9001), pg_temp.d(1), 'TempDisp', '9101'),
  (pg_temp.tid(9002), pg_temp.d(1), 'TempNoPhone', null), (pg_temp.tid(9003), null, 'TempNoDet', '9103'),
  (pg_temp.tid(9004), pg_temp.d(2), 'TempD2', '9102'), (pg_temp.tid(9005), pg_temp.d(6), 'TempD6', '9106'), (pg_temp.tid(9006), pg_temp.d(8), 'TempD8', '9108');
insert into public.guard_slot_history (id, detachment_id, slot_number, action, old_guard_name, old_guard_phone, new_guard_name, new_guard_phone) values
  (pg_temp.tid(8001), pg_temp.d(1), 90, 'reassign', 'A', '8001', 'B', '8002'),
  (pg_temp.tid(8003), pg_temp.d(3), 90, 'remove', 'C', '8003', null, null),
  (pg_temp.tid(8004), pg_temp.d(1), 91, 'assign', null, null, 'D', null),
  (pg_temp.tid(8012), pg_temp.d(2), 90, 'remove', 'E', '8012', null, null),
  (pg_temp.tid(8016), pg_temp.d(6), 90, 'remove', 'F', '8016', null, null),
  (pg_temp.tid(8018), pg_temp.d(8), 90, 'remove', 'G', '8018', null, null);

-- the column privileges F2 produced: the writer block is re-run after they are put back to the F1-only state, and compared at the end
create temp table pgl_acl as
select c.relname, a.attname, has_column_privilege('authenticated', c.oid, a.attnum, 'select') as sel
  from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
 where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history');

-- ===== A. shape and lockdown of the nine functions ==========================================================================================
create temp table pgl_fn (sig text primary key, definer boolean not null);
insert into pgl_fn values
  ('public.can_read_guard_phones()', true), ('public.can_write_guard_slot_phones(uuid)', true), ('public.branch_guard_slot_phones(uuid[])', true),
  ('public.temp_out_guard_phones()', true), ('public.guard_slot_history_phones(uuid[])', true), ('public.guard_slot_locked_phones(uuid,int[])', true),
  ('public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)', false),
  ('public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)', false),
  ('public.link_temp_out_guard(uuid,uuid,text,text,text,text)', false);
select is((select count(*)::int from pgl_fn where to_regprocedure(sig) is not null), 9, 'all nine F1 functions exist');
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public' where p.proname = 'set_guard_slot'), 1,
          'exactly ONE set_guard_slot signature (no PostgREST overload)');
select is((select count(*)::int from pgl_fn where has_function_privilege('anon', sig, 'execute')), 0, 'anon can execute none of the nine');
select is((select count(*)::int from pgl_fn f join pg_proc p on p.oid = f.sig::regprocedure
            cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'), 0,
          'PUBLIC holds EXECUTE on none of the nine (proacl has no =X entry)');
select is((select count(*)::int from pgl_fn where has_function_privilege('authenticated', sig, 'execute') and has_function_privilege('service_role', sig, 'execute')), 9,
          'authenticated and service_role can execute all nine');
select is((select count(*)::int from pgl_fn f join pg_proc p on p.oid = f.sig::regprocedure where p.prosecdef = f.definer), 9,
          'the six readers/gates are SECURITY DEFINER; set_guard_slot, move_guard_slot, link_temp_out_guard stay SECURITY INVOKER');
select is((select count(*)::int from pgl_fn f join pg_proc p on p.oid = f.sig::regprocedure where f.definer and p.proconfig @> array['search_path=""']), 6,
          'every DEFINER function pins search_path = ""');
select is((select count(*)::int from pgl_fn f join pg_proc p on p.oid = f.sig::regprocedure
            where not f.definer and p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s']), 3,
          'the three INVOKER functions carry search_path = public, pg_temp and lock_timeout = 5s (the #2233 SET clauses)');
select is((select count(*)::int from pg_proc p where p.oid = 'public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)'::regprocedure
            and pg_get_function_arguments(p.oid) like '%p_keep_phone boolean DEFAULT false'), 1, 'set_guard_slot ends with p_keep_phone boolean DEFAULT false');
select is((select count(*)::int from pg_proc where oid = 'public.guard_slot_locked_phones(uuid,int[])'::regprocedure and prosrc !~* 'for update'), 1,
          'the locked reader takes no lock of its own (the caller holds the row lock)');

-- anon: a real call is refused
set local role anon;
select throws_ok($$ select public.branch_guard_slot_phones() $$, '42501', null, 'anon calling branch_guard_slot_phones: permission denied');
select throws_ok($$ select public.temp_out_guard_phones() $$, '42501', null, 'anon calling temp_out_guard_phones: permission denied');
select throws_ok($$ select public.can_read_guard_phones() $$, '42501', null, 'anon calling can_read_guard_phones: permission denied');
select throws_ok($$ select public.guard_phone_readable_detachment_ids(false) $$, '42501', null, 'anon calling guard_phone_readable_detachment_ids: permission denied');
reset role;
-- the scope helper (#2448) is reachable only by the DEFINER readers (which run as the owner) and the service role
select is((select count(*)::int from pg_proc p where p.oid = 'public.guard_phone_readable_detachment_ids(boolean)'::regprocedure
            and p.prosecdef and p.proconfig @> array['search_path=""']), 1, 'guard_phone_readable_detachment_ids(boolean) is SECURITY DEFINER with search_path = ""');
select is((select count(*)::int from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.guard_phone_readable_detachment_ids(boolean)'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)), 0,
          'the scope helper: PUBLIC, anon and authenticated hold no EXECUTE');
select is(has_function_privilege('service_role', 'public.guard_phone_readable_detachment_ids(boolean)', 'execute'), true, 'the scope helper: service_role can execute');
select pg_temp.w(3);
select is(pg_temp.st($$ select public.guard_phone_readable_detachment_ids(false) $$), '42501', 'authenticated calling the scope helper directly: 42501');
select pg_temp.root();

-- ===== B. the gates ===========================================================================================================================
create function pg_temp.gate_checks() returns setof text language plpgsql as $f$
declare
  n int;
  -- #2448: the company-wide gate is the admin tier only (users 1, 2); SA / supervisor reads are per detachment (section C)
  v_read constant boolean[] := array[true, true, false, false, false, false, false, false, false, false, false, false, false, false, false];   -- by user n 1..15
begin
  for n in 1..15 loop
    perform pg_temp.w(n);
    return next is(public.can_read_guard_phones(), v_read[n], format('can_read_guard_phones() for user %s', n));
  end loop;
  for n in 1..10 loop
    perform pg_temp.w(n);
    -- the writer predicate EQUALS what the write policies let the same user do to the rows of the detachment (never drifts from the policies)
    return next is(public.can_write_guard_slot_phones(pg_temp.d(1)), pg_temp.upd_ok(pg_temp.d(1)), format('can_write_guard_slot_phones(D1) = a direct UPDATE of D1 slots, user %s', n));
    return next is(public.can_write_guard_slot_phones(pg_temp.d(3)), pg_temp.upd_ok(pg_temp.d(3)), format('can_write_guard_slot_phones(D3) = a direct UPDATE of D3 slots, user %s', n));
  end loop;
  perform pg_temp.root();
end $f$;
-- the writer predicate matrix is itself pinned (so an equal-but-both-wrong result cannot pass)
select * from pg_temp.gate_checks();
select pg_temp.svc();
select is(public.can_read_guard_phones(), true, 'can_read_guard_phones() is true for the service role');
reset role;
create function pg_temp.writer_matrix() returns text language plpgsql as $f$
declare n int; r text := '';
begin
  for n in 1..10 loop
    perform pg_temp.w(n);
    r := r || n || ':' || case when public.can_write_guard_slot_phones(pg_temp.d(1)) then 'D1' else '' end || case when public.can_write_guard_slot_phones(pg_temp.d(3)) then 'D3' else '' end || ' ';
  end loop;
  perform pg_temp.root();
  return r;
end $f$;
select is(pg_temp.writer_matrix(), '1:D1D3 2:D1D3 3:D1 4:D1 5:D3 6:D1 7: 8: 9: 10:D3 ',
          'writer matrix: admin/dm both; SA and linked and writer-only D1; head and D3 SA D3; supervisor-only, plain, inactive none');
-- the set of write policies on the three tables is exactly the set can_write_guard_slot_phones was copied from
select is((select string_agg(c.relname || '.' || pol.polname, ', ' order by c.relname, pol.polname)
             from pg_policy pol join pg_class c on c.oid = pol.polrelid
            where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history') and pol.polcmd in ('a', 'w', 'd', '*')),
          'branch_guard_slots.branch_guard_slots_admin_delete, branch_guard_slots.branch_guard_slots_admin_insert, branch_guard_slots.branch_guard_slots_admin_update, '
          || 'branch_guard_slots.branch_guard_slots_sa_delete, branch_guard_slots.branch_guard_slots_sa_insert, branch_guard_slots.branch_guard_slots_sa_update, '
          || 'guard_slot_history.Admins can insert guard slot history, guard_slot_history.guard_slot_history_sa_insert, '
          || 'temp_out_guards.temp_out_admin_delete, temp_out_guards.temp_out_admin_insert, temp_out_guards.temp_out_admin_update',
          'write-policy drift pin: a new write policy on these tables must be covered by can_write_guard_slot_phones (and this list updated)');

-- ===== C. display readers ======================================================================================================================
-- n = 0 is the service role. disp: slots 9001 (D1) / 9003 (D3), temp-outs 9101 (D1) / 9103 (NO detachment), history 8001 (D1) / 8003 (D3);
-- disp2: slots 9002 (D2, C1) / 9006 (D6, C2) / 9007 (D7, C1) / 9008 (D8, C2), temp-outs 9102 / 9106 / 9108 (same detachments), history 8012 / 8016 / 8018
create function pg_temp.dsess(n int) returns void language plpgsql as $f$
begin
  if n = 0 then perform pg_temp.svc(); else perform pg_temp.w(n); end if;
end $f$;
create function pg_temp.disp(n int) returns text language plpgsql as $f$
declare r text;
begin
  perform pg_temp.dsess(n);
  select coalesce(string_agg(guard_phone, ',' order by detachment_id, slot_number), '-') into r
    from public.branch_guard_slot_phones() where guard_phone in ('9001', '9003');
  r := r || '|' || coalesce((select string_agg(t.guard_phone, ',' order by t.guard_phone) from public.temp_out_guard_phones() t where t.guard_phone in ('9101', '9103')), '-')
         || '|' || coalesce((select string_agg(h.id::text || ':' || coalesce(h.old_guard_phone, '') || '>' || coalesce(h.new_guard_phone, ''), ',' order by h.id)
                              from public.guard_slot_history_phones(array[pg_temp.tid(8001), pg_temp.tid(8003), pg_temp.tid(8004)]) h), '-');
  perform pg_temp.root();
  return r;
end $f$;
create function pg_temp.disp2(n int) returns text language plpgsql as $f$
declare r text;
begin
  perform pg_temp.dsess(n);
  select coalesce(string_agg(guard_phone, ',' order by detachment_id, slot_number), '-') into r
    from public.branch_guard_slot_phones() where guard_phone in ('9002', '9006', '9007', '9008');
  r := r || '|' || coalesce((select string_agg(t.guard_phone, ',' order by t.guard_phone) from public.temp_out_guard_phones() t where t.guard_phone in ('9102', '9106', '9108')), '-')
         || '|' || coalesce((select string_agg(h.id::text || ':' || coalesce(h.old_guard_phone, '') || '>' || coalesce(h.new_guard_phone, ''), ',' order by h.id)
                              from public.guard_slot_history_phones(array[pg_temp.tid(8012), pg_temp.tid(8016), pg_temp.tid(8018)]) h), '-');
  perform pg_temp.root();
  return r;
end $f$;
create function pg_temp.hs(p_id int, p_old text, p_new text) returns text language sql immutable as $$ select pg_temp.tid(p_id)::text || ':' || p_old || '>' || p_new $$;
create temp table pgl_disp (n int primary key, main text not null, extra text not null, why text not null);
insert into pgl_disp values
  (0,  '9001,9003|9101,9103|' || pg_temp.hs(8001, '8001', '8002') || ',' || pg_temp.hs(8003, '8003', ''), '9002,9006,9007,9008|9102,9106,9108|' || pg_temp.hs(8012, '8012', '') || ',' || pg_temp.hs(8016, '8016', '') || ',' || pg_temp.hs(8018, '8018', ''), 'service role reads everything'),
  (1,  '9001,9003|9101,9103|' || pg_temp.hs(8001, '8001', '8002') || ',' || pg_temp.hs(8003, '8003', ''), '9002,9006,9007,9008|9102,9106,9108|' || pg_temp.hs(8012, '8012', '') || ',' || pg_temp.hs(8016, '8016', '') || ',' || pg_temp.hs(8018, '8018', ''), 'admin reads every display phone, incl. the temp-out with no detachment'),
  (2,  '9001,9003|9101,9103|' || pg_temp.hs(8001, '8001', '8002') || ',' || pg_temp.hs(8003, '8003', ''), '9002,9006,9007,9008|9102,9106,9108|' || pg_temp.hs(8012, '8012', '') || ',' || pg_temp.hs(8016, '8016', '') || ',' || pg_temp.hs(8018, '8018', ''), 'department_manager (admin tier) reads every display phone'),
  (3,  '9001|9101|' || pg_temp.hs(8001, '8001', '8002'), '9002,9007|9102|' || pg_temp.hs(8012, '8012', ''), 'SA of client C1: every C1 detachment (D1 D2 D7), nothing of C2'),
  (4,  '9001|9101|' || pg_temp.hs(8001, '8001', '8002'), '9002,9007|9102|' || pg_temp.hs(8012, '8012', ''), 'linked-alias SA of C1: the same'),
  (5,  '9003|-|' || pg_temp.hs(8003, '8003', ''), '9006,9008|9106,9108|' || pg_temp.hs(8016, '8016', '') || ',' || pg_temp.hs(8018, '8018', ''), 'head SA of C2: every C2 detachment, nothing of C1, no NULL-detachment temp-out'),
  (6,  '9001|-|' || pg_temp.hs(8001, '8001', '8002'), '9002,9007|-|' || pg_temp.hs(8012, '8012', ''), 'WRITER-ONLY SA (guard-role profile): slot and history phones of its client, never a temp-out'),
  (7,  '-|-|-', '-|-|-', 'supervisor with no detachment row: nothing'),
  (8,  '-|-|-', '-|-|-', 'plain guard: nothing'),
  (9,  '-|-|-', '-|-|-', 'inactive SA: nothing'),
  (10, '9003|-|' || pg_temp.hs(8003, '8003', ''), '9006,9008|9106,9108|' || pg_temp.hs(8016, '8016', '') || ',' || pg_temp.hs(8018, '8018', ''), 'SA of D3 (C2): NOT D1 (#2448: an SA of another client reads no phone of C1)'),
  (11, '9003|-|' || pg_temp.hs(8003, '8003', ''), '9006,9008|9106,9108|' || pg_temp.hs(8016, '8016', '') || ',' || pg_temp.hs(8018, '8018', ''), 'sa+supervisor of C2: the supervisor role does not reopen C1 (#2448)'),
  (12, '9001|9101|' || pg_temp.hs(8001, '8001', '8002'), '-|-|-', 'supervisor commander at D1: D1 yes, sibling D2 no (decision A)'),
  (13, '9001|9101|' || pg_temp.hs(8001, '8001', '8002'), '9002,9007,9008|9102,9108|' || pg_temp.hs(8012, '8012', '') || ',' || pg_temp.hs(8018, '8018', ''), 'MIXED sa(C1 at D7)+commander(D8, C2): all of C1 plus D8, NOT its sibling D6 and not D3'),
  (14, '-|-|-', '-|-|-', 'guard-role profile holding a non-SA detachment_supervisors row: nothing'),
  (15, '9001|9101|' || pg_temp.hs(8001, '8001', '8002'), '-|-|-', 'linked-login supervisor (linked_user_ids) at D1: the same as user 12'),
  (16, '-|-|-', '9002|9102|' || pg_temp.hs(8012, '8012', ''), 'login primary on employee 16 (D2) and alias of employee 17 (D7): only the primary employee''s detachment (portal pick rule, #2448)'),
  (17, '-|-|-', '-|-|-', 'login that is an alias of two employees and primary on none: no employee, so nothing (portal pick rule, #2448)'),
  (18, '9001|9101|' || pg_temp.hs(8001, '8001', '8002'), '-|-|-', 'login that is primary on two employees: the lowest id only (D1), never both detachment sets (beyond12__caller_employee_id, #2448)');
create function pg_temp.disp_checks() returns setof text language plpgsql as $f$
declare r record;
begin
  for r in select * from pgl_disp order by n loop
    return next is(pg_temp.disp(r.n), r.main, 'display readers, user ' || r.n || ' (D1/D3 set): ' || r.why);
    return next is(pg_temp.disp2(r.n), r.extra, 'display readers, user ' || r.n || ' (D2/D6/D7/D8 set): ' || r.why);
  end loop;
end $f$;
select * from pg_temp.disp_checks();
select is((select count(*)::int from pg_proc where oid = 'public.branch_guard_slot_phones(uuid[])'::regprocedure and prosrc ~* 'order by s\.detachment_id, s\.slot_number'), 1,
          'branch_guard_slot_phones carries its own order by (detachment_id, slot_number) for paging');
select pg_temp.w(1);
select is((select count(*)::int from public.branch_guard_slot_phones(array[pg_temp.d(3)]) where guard_phone = '9003'), 1, 'branch_guard_slot_phones(p_detachment_ids) narrows to the given detachments');
select is((select count(*)::int from public.branch_guard_slot_phones(array[pg_temp.d(3)]) where guard_phone = '9001'), 0, '... and only those');
select is(pg_temp.st($$ select * from public.guard_slot_history_phones((select array_agg(gen_random_uuid()) from generate_series(1, 1001))) $$), '22023',
          'guard_slot_history_phones refuses more than 1000 ids');
select is((select count(*)::int from public.guard_slot_history_phones(array[pg_temp.tid(8004)])), 0, 'a history row with no phone at all is not returned');
select pg_temp.root();
select pg_temp.w(3);
select is((select count(*)::int from public.branch_guard_slot_phones(array[pg_temp.d(3)])), 0, 'an explicit filter cannot widen: SA of C1 asking for D3 gets 0 rows (no error)');
select pg_temp.w(10);
select is((select count(*)::int from public.guard_slot_history_phones(array[pg_temp.tid(8001)])), 0, 'an explicit id list cannot widen: SA of C2 asking for the D1 history row gets 0 rows (no error)');
select pg_temp.root();
select pg_temp.w(8);
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(1), array[90]) $$), '42501', 'plain guard calling the mutation reader: 42501 (fails closed, unlike the display readers)');
select pg_temp.w(6);
select is((select guard_phone from public.guard_slot_locked_phones(pg_temp.d(1), array[90])), '9001', 'writer-only SA reads the locked phone of its own detachment');
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(3), array[90]) $$), '42501', 'writer-only SA on a foreign detachment: 42501');
select pg_temp.w(7);
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(3), array[90]) $$), '42501', 'supervisor-only on D3: 42501 (was the company-wide display gate; a supervisor never writes a slot)');
select pg_temp.w(10);
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(1), array[90]) $$), '42501', 'SA of another client (C2) on D1: 42501');
select pg_temp.w(11);
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(1), array[90]) $$), '42501', 'sa+supervisor of C2 on D1: 42501 (the supervisor role does not reopen it)');
select pg_temp.w(12);
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(1), array[90]) $$), '42501', 'supervisor commander at D1 calling the mutation reader on D1: 42501 (supervisors never write)');
select pg_temp.w(13);
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(8), array[90]) $$), '42501', 'mixed user 13 on D8 (commander row, other client): 42501');
select is(pg_temp.st($$ select * from public.guard_slot_locked_phones(pg_temp.d(6), array[90]) $$), '42501', 'mixed user 13 on D6 (sibling of D8): 42501');
select pg_temp.w(3);
select is((select guard_phone from public.guard_slot_locked_phones(pg_temp.d(1), array[90])), '9001', 'the SA of D1 still reads the locked phone of its own detachment');
select pg_temp.root();

-- ===== D. the column lock (F2 state) ================================================================================================================
select pg_temp.w(8);
select is(pg_temp.st($$ select guard_phone from public.branch_guard_slots $$), '42501', 'guard: select guard_phone from branch_guard_slots: 42501');
select is(pg_temp.st($$ select guard_phone from public.temp_out_guards $$), '42501', 'guard: select guard_phone from temp_out_guards: 42501');
select is(pg_temp.st($$ select old_guard_phone from public.guard_slot_history $$), '42501', 'guard: select old_guard_phone: 42501');
select is(pg_temp.st($$ select new_guard_phone from public.guard_slot_history $$), '42501', 'guard: select new_guard_phone: 42501');
select is(pg_temp.st($$ select * from public.branch_guard_slots $$), '42501', 'guard: select * from branch_guard_slots: 42501');
select is(pg_temp.st($$ select * from public.temp_out_guards $$), '42501', 'guard: select * from temp_out_guards: 42501');
select is(pg_temp.st($$ select * from public.guard_slot_history $$), '42501', 'guard: select * from guard_slot_history: 42501');
select is(pg_temp.st($$ select id from public.branch_guard_slots where guard_phone = '9001' $$), '42501', 'guard: a WHERE on the phone column: 42501');
select is(pg_temp.st($$ select id from public.branch_guard_slots order by guard_phone $$), '42501', 'guard: an ORDER BY on the phone column: 42501');
select is(pg_temp.st($$ select count(guard_phone) from public.temp_out_guards $$), '42501', 'guard: an aggregate over the phone column: 42501');
select is(pg_temp.st($$ select row_to_json(t) from public.branch_guard_slots t $$), '42501', 'guard: row_to_json(whole row): 42501 (the whole-row reference reads the phone)');
select is(pg_temp.st($$ select id, guard_name, slot_number, employee_id, detachment_id, created_at, updated_at from public.branch_guard_slots $$), 'ok',
          'guard: the non-phone columns of branch_guard_slots still read');
select is(pg_temp.st($$ select id, detachment_id, guard_name, reason, created_at, start_date, end_date, employee_id from public.temp_out_guards $$), 'ok',
          'guard: the non-phone columns of temp_out_guards still read');
select is(pg_temp.st($$ select id, detachment_id, slot_number, action, old_guard_name, new_guard_name, changed_at from public.guard_slot_history $$), 'ok',
          'guard: the non-phone columns of guard_slot_history still read');
select pg_temp.root();
-- every other role is locked out of the columns too (shared role by design): they read through the gated RPCs
select pg_temp.w(3);
select is(pg_temp.st($$ select guard_phone from public.branch_guard_slots $$), '42501', 'SA: a direct select of guard_phone is ALSO 42501 (shared role; the SA reads through the RPC)');
select pg_temp.w(7);
select is(pg_temp.st($$ select old_guard_phone from public.guard_slot_history $$), '42501', 'supervisor: a direct select of old_guard_phone: 42501');
select pg_temp.w(1);
select is(pg_temp.st($$ select guard_phone from public.temp_out_guards $$), '42501', 'admin: a direct select of temp_out_guards.guard_phone: 42501');
select is(pg_temp.st($$ insert into public.temp_out_guards (id, detachment_id, guard_name, guard_phone) values (pg_temp.tid(5001), pg_temp.d(1), 'AdminTemp', '5001') $$), 'ok',
          'admin: INSERT of a temp-out row with a phone still works (no RETURNING)');
select is(pg_temp.st($$ insert into public.temp_out_guards (id, detachment_id, guard_name, guard_phone) values (pg_temp.tid(5002), pg_temp.d(1), 'AdminTemp2', '5002') returning guard_phone $$), '42501',
          'admin: INSERT ... RETURNING guard_phone: 42501 (why no caller may chain .select() onto a phone write)');
select is(pg_temp.st($$ update public.temp_out_guards set guard_phone = '5003', guard_name = 'AdminTemp3' where id = pg_temp.tid(5001) $$), 'ok', 'admin: UPDATE of a temp-out phone by id still works');
select is(pg_temp.st($$ delete from public.temp_out_guards where id = pg_temp.tid(5001) $$), 'ok', 'admin: DELETE of a temp-out row still works');
select is(pg_temp.st($$ insert into public.guard_slot_history (detachment_id, slot_number, action, old_guard_phone, new_guard_phone) values (pg_temp.d(1), 70, 'swap', '7001', '7002') $$), 'ok',
          'admin: INSERT of a history row with phones still works');
select pg_temp.w(3);
select is(pg_temp.st($$ insert into public.guard_slot_history (detachment_id, slot_number, action, old_guard_phone, new_guard_phone) values (pg_temp.d(1), 71, 'swap', '7101', '7102') $$), 'ok',
          'SA: INSERT of a history row with phones still works');
select pg_temp.root();
select is((select count(*)::int from pg_class c where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history') and c.relnamespace = 'public'::regnamespace
            and exists (select 1 from aclexplode(c.relacl) a where a.grantee = 'authenticated'::regrole and a.privilege_type = 'SELECT')), 0,
          'no table-level SELECT for authenticated remains on the three tables (relacl)');
select is((select count(*)::int from pg_class c where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history') and c.relnamespace = 'public'::regnamespace
            and has_table_privilege('authenticated', c.oid, 'insert') and has_table_privilege('authenticated', c.oid, 'update') and has_table_privilege('authenticated', c.oid, 'delete')), 3,
          'INSERT / UPDATE / DELETE stay granted on all three tables');
-- drift pin: every column except the phone columns is selectable, anon holds nothing
select is((select count(*)::int from pgl_acl where sel = (attname in ('guard_phone', 'old_guard_phone', 'new_guard_phone'))), 0,
          'DRIFT PIN: a column was added to branch_guard_slots / temp_out_guards / guard_slot_history without being added to the column SELECT grant of 20261219100500_guard_phone_column_lock.sql (or a phone column is selectable). Add the new column to the grant in your migration.');
select is((select count(*)::int from pgl_acl where attname in ('guard_phone', 'old_guard_phone', 'new_guard_phone')), 4, 'exactly four phone columns exist on the three tables');
select is((select count(*)::int from pg_attribute a join pg_class c on c.oid = a.attrelid
            where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history') and c.relnamespace = 'public'::regnamespace and a.attnum > 0 and not a.attisdropped
              and (has_column_privilege('anon', c.oid, a.attnum, 'select') or has_column_privilege('anon', c.oid, a.attnum, 'insert') or has_column_privilege('anon', c.oid, a.attnum, 'update'))), 0,
          'anon holds no privilege on any column of the three tables');

-- ===== E. containment ===========================================================================================================================
select is((select count(*)::int from pg_depend d join pg_rewrite r on r.oid = d.objid join pg_class v on v.oid = r.ev_class
            where d.refobjid in ('public.branch_guard_slots'::regclass, 'public.temp_out_guards'::regclass, 'public.guard_slot_history'::regclass) and v.relkind in ('v', 'm')), 0,
          'no view or materialized view depends on the three tables');
select is((select count(*)::int from pg_publication_tables where schemaname = 'public' and tablename in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history')), 0,
          'supabase_realtime publishes none of the three tables');
-- the phone is named by exactly the DEFINER readers and the three INVOKER writers (whose behaviour under F2 the writer block below asserts);
-- none of them reads the table with SELECT * or a ROWTYPE (a whole-row read would need the phone column)
select is((select string_agg(p.oid::regprocedure::text, ', ' order by p.proname) from pg_proc p
            where p.pronamespace = 'public'::regnamespace and not p.prosecdef and p.prosrc ~* '(old_|new_)?guard_phone'),
          'link_temp_out_guard(uuid,uuid,text,text,text,text), move_guard_slot(uuid,integer,integer,uuid,text,text,boolean,uuid,text,text), set_guard_slot(uuid,integer,text,text,uuid,boolean,uuid,text,text,boolean)',
          'only set_guard_slot, move_guard_slot and link_temp_out_guard (INVOKER) name a phone column; no other invoker function does');
select is((select count(*)::int from pg_proc p where p.oid in ('public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)'::regprocedure,
            'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)'::regprocedure, 'public.link_temp_out_guard(uuid,uuid,text,text,text,text)'::regprocedure)
            and (p.prosrc ~* 'select\s+\*' or p.prosrc ~* 'rowtype' or p.prosrc ~* 'returning')), 0,
          'the three writers never SELECT *, use a ROWTYPE or RETURNING (all would read the closed phone column)');
select is((select count(*)::int from pg_policy pol join pg_class c on c.oid = pol.polrelid
            where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history')
              and (coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '')) ~* 'guard_phone'), 0,
          'no policy on the three tables reads a phone column');
select is((select count(*)::int from pg_trigger t where t.tgrelid in ('public.branch_guard_slots'::regclass, 'public.temp_out_guards'::regclass, 'public.guard_slot_history'::regclass) and not t.tgisinternal), 0,
          'no trigger on the three tables (none can read a phone column under the caller role)');

-- ===== F. the writer block, run in BOTH states ==================================================================================================
-- p_off keeps the two runs on different slots; p_tag names the state in the assertion text.
create function pg_temp.wb(p_off int, p_tag text) returns setof text language plpgsql as $f$
declare
  d1 constant uuid := pg_temp.d(1);
  d3 constant uuid := pg_temp.d(3);
  n int;
  h0 int;
begin
  perform pg_temp.root();
  insert into public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id) values
    (d1, p_off + 1, 'Ann',  '0101', null),
    (d1, p_off + 2, 'Ben',  '0202', null),
    (d1, p_off + 3, null,   '0303', null),
    (d1, p_off + 4, '',     ' 0404 ', null),
    (d1, p_off + 5, 'Cy',   '0505', null),
    (d1, p_off + 6, 'Dee',  '0606', null),
    (d1, p_off + 7, 'Eli',  '0707', null),
    (d1, p_off + 8, 'Fay',  '0808', null),
    (d1, p_off + 9, 'Gus',  '0909', null),
    (d1, p_off + 10, 'Hal', '1010', null),
    (d1, p_off + 11, 'Ivy', '1111', null),
    (d1, p_off + 12, 'Jon', '1212', null),
    (d1, p_off + 13, 'Kim', '1313', null),
    (d3, p_off + 1, 'Occ3', '3030', null),
    (d3, p_off + 2, 'Occ3b', '3131', null);
  insert into public.temp_out_guards (id, detachment_id, guard_name, guard_phone, employee_id) values
    (pg_temp.tid(p_off + 1), d1, 'Typed1', '0601', null),
    (pg_temp.tid(p_off + 2), d1, 'Typed2', null,   null),
    (pg_temp.tid(p_off + 3), d1, 'Typed3', '0603', pg_temp.e(21));

  -- ---- admin ----
  perform pg_temp.w(1);
  return next is(public.set_guard_slot(d1, p_off + 1, 'Ann', '  0111 ', null), 'saved', p_tag || ': admin save with a new phone');
  return next is(pg_temp.ph(d1, p_off + 1), '0111', p_tag || ': the new phone is trimmed and stored');
  return next is(pg_temp.hq(d1, p_off + 1, 'reassign', '0101', '0111'), 1, p_tag || ': history carries old and new phone (old read through the locked reader)');
  return next is(public.set_guard_slot(d1, p_off + 1, 'Ann B', 'IGNORED', null, p_keep_phone => true), 'saved', p_tag || ': keep_phone save with a new name');
  return next is(pg_temp.ph(d1, p_off + 1), '0111', p_tag || ': keep_phone leaves guard_phone byte-identical (the p_phone argument is ignored)');
  return next is(pg_temp.nm(d1, p_off + 1), 'Ann B', p_tag || ': ... and the name changed');
  return next is(pg_temp.hq(d1, p_off + 1, 'reassign', '0111', '0111'), 1, p_tag || ': the keep-save history row carries the LOCKED phone as old and new');
  return next is(public.set_guard_slot(d1, p_off + 4, 'Legacy', null, null, p_keep_phone => true), 'saved', p_tag || ': keep_phone on a legacy padded phone');
  return next is(pg_temp.ph(d1, p_off + 4), ' 0404 ', p_tag || ': the padded phone is kept verbatim');
  return next is(public.set_guard_slot(d1, p_off + 3, null, null, null, p_keep_phone => true), 'saved', p_tag || ': keep_phone with the name cleared on a phone-only row');
  return next is(pg_temp.rowc(d1, p_off + 3), 1, p_tag || ': the phone-only row is NOT deleted (the empty rule uses the locked phone)');
  return next is(pg_temp.ph(d1, p_off + 3), '0303', p_tag || ': ... and keeps its phone');
  return next is(public.set_guard_slot(d1, p_off + 3, null, null, null), 'cleared', p_tag || ': keep_phone=false with nothing left clears the row');
  return next is(pg_temp.hq(d1, p_off + 3, 'remove', '0303', null), 1, p_tag || ': the remove history row carries the old phone');
  return next is(public.set_guard_slot(d1, p_off + 2, 'Ben', null, null), 'saved', p_tag || ': keep_phone=false with a NULL phone is an intentional clear');
  return next is(pg_temp.ph(d1, p_off + 2), null, p_tag || ': ... the phone is NULL');
  -- compare-and-swap uses the locked phone
  return next is(public.set_guard_slot(d1, p_off + 5, 'Cy2', '0515', null, true, null, 'Cy', '0505'), 'saved', p_tag || ': CAS on name and phone matches');
  return next is(public.set_guard_slot(d1, p_off + 5, 'Cy3', '0525', null, true, null, 'Cy', '0505'), 'stale', p_tag || ': CAS with the OLD phone: stale');
  return next is(pg_temp.ph(d1, p_off + 5), '0515', p_tag || ': a stale call changed nothing');
  -- move keeps phones, writes the right swap history
  return next is(public.move_guard_slot(d1, p_off + 5, p_off + 6, null, 'Cy2', '0515', true, null, 'Dee', '0606')->>'status', 'moved', p_tag || ': move with source and destination expectations incl. phones');
  return next is(pg_temp.ph(d1, p_off + 5) || '/' || pg_temp.ph(d1, p_off + 6), '0606/0515', p_tag || ': the phones traveled with their guards (byte-identical)');
  return next is(pg_temp.hq(d1, p_off + 6, 'swap', '0606', '0515') + pg_temp.hq(d1, p_off + 5, 'swap', '0515', '0606'), 2, p_tag || ': two swap history rows with the right old and new phones');
  return next is(public.move_guard_slot(d1, p_off + 6, p_off + 5, null, 'Cy2', 'WRONG')->>'status', 'stale', p_tag || ': a move expecting the wrong source phone: stale');
  return next is(public.move_guard_slot(d1, p_off + 6, p_off + 5, null, 'Cy2', '0515')->>'status', 'moved', p_tag || ': the right source phone moves');
  -- department_manager (admin tier)
  perform pg_temp.w(2);
  return next is(public.set_guard_slot(d1, p_off + 12, 'Jon2', null, null, p_keep_phone => true), 'saved', p_tag || ': department_manager keep_phone save');
  return next is(pg_temp.ph(d1, p_off + 12), '1212', p_tag || ': ... phone kept');
  -- SA (profile role sa, supervisor row at D1)
  perform pg_temp.w(3);
  return next is(public.set_guard_slot(d1, p_off + 13, 'Kim2', null, null, p_keep_phone => true), 'saved', p_tag || ': SA keep_phone save');
  return next is(pg_temp.ph(d1, p_off + 13), '1313', p_tag || ': ... phone kept');
  return next is(public.move_guard_slot(d1, p_off + 13, p_off + 14, null, 'Kim2', '1313')->>'status', 'moved', p_tag || ': SA move');
  return next is(pg_temp.ph(d1, p_off + 14), '1313', p_tag || ': ... phone traveled');
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''X'', ''1'', null)', d3, p_off + 1)), '42501', p_tag || ': SA of D1 writing a D3 slot (foreign client): 42501');
  -- linked-alias SA (supervises D2, same client as D1)
  perform pg_temp.w(4);
  return next is(public.set_guard_slot(d1, p_off + 11, 'Ivy2', null, null, p_keep_phone => true), 'saved', p_tag || ': linked-alias SA keep_phone save');
  return next is(pg_temp.ph(d1, p_off + 11), '1111', p_tag || ': ... phone kept');
  -- head SA of C2
  perform pg_temp.w(5);
  return next is(public.set_guard_slot(d3, p_off + 1, 'Occ3x', null, null, p_keep_phone => true), 'saved', p_tag || ': head SA keep_phone save on D3');
  return next is(pg_temp.ph(d3, p_off + 1), '3030', p_tag || ': ... phone kept');
  -- WRITER-ONLY SA (no profile role: fails the display gate, passes the writer predicate of D1)
  perform pg_temp.w(6);
  return next is(public.can_read_guard_phones(), false, p_tag || ': the writer-only SA fails the display gate');
  return next is(public.set_guard_slot(d1, p_off + 7, 'Eli2', null, null, p_keep_phone => true), 'saved', p_tag || ': writer-only SA keep_phone save (the locked reader admits the writer of that detachment)');
  return next is(pg_temp.ph(d1, p_off + 7), '0707', p_tag || ': ... phone kept');
  return next is(public.move_guard_slot(d1, p_off + 7, p_off + 15, null, 'Eli2', '0707')->>'status', 'moved', p_tag || ': writer-only SA move with a phone expectation');
  return next is(pg_temp.ph(d1, p_off + 15), '0707', p_tag || ': ... phone traveled');
  -- SA of D3 only (client C2)
  perform pg_temp.w(10);
  return next is(public.set_guard_slot(d3, p_off + 2, 'Occ3y', null, null, p_keep_phone => true), 'saved', p_tag || ': SA of D3 keep_phone save on D3');
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''X'', ''1'', null)', d1, p_off + 8)), '42501', p_tag || ': SA of D3 writing a D1 slot: 42501');
  -- service role
  perform pg_temp.svc();
  return next is(public.set_guard_slot(d1, p_off + 9, 'Gus2', null, null, p_keep_phone => true), 'saved', p_tag || ': service role keep_phone save');
  return next is(pg_temp.ph(d1, p_off + 9), '0909', p_tag || ': ... phone kept');
  perform pg_temp.root();

  -- ---- DENY: rows unchanged, no history row ----
  h0 := pg_temp.hc(d1);
  perform pg_temp.w(8);
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, null, null, null)', d1, p_off + 8)), '42501', p_tag || ': plain guard clearing an occupied slot: 42501');
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''X'', null, null, p_keep_phone => true)', d1, p_off + 8)), '42501', p_tag || ': plain guard keep_phone save: 42501');
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''X'', ''1'', null)', d1, p_off + 40)), '42501', p_tag || ': plain guard assigning an EMPTY slot: 42501');
  return next is(pg_temp.st(format('select public.move_guard_slot(%L, %s, %s, null, ''Fay'', ''0808'')', d1, p_off + 8, p_off + 41)), '42501', p_tag || ': plain guard moving: 42501');
  return next is(pg_temp.upd_ok(d1), false, p_tag || ': ... and a direct UPDATE of the slots touches no row either (same denial set)');
  perform pg_temp.w(7);
  return next is(public.can_read_guard_phones(), false, p_tag || ': supervisor-only no longer passes the company-wide gate (#2448)');
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, null, null, null)', d1, p_off + 10)), '42501', p_tag || ': supervisor-only (can read phones, cannot write slots) clearing: 42501');
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''X'', null, null, p_keep_phone => true)', d1, p_off + 10)), '42501', p_tag || ': supervisor-only keep_phone save: 42501');
  return next is(pg_temp.st(format('select public.move_guard_slot(%L, %s, %s, null, ''Hal'', ''1010'')', d1, p_off + 10, p_off + 42)), '42501', p_tag || ': supervisor-only moving: 42501');
  perform pg_temp.w(9);
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''X'', null, null, p_keep_phone => true)', d1, p_off + 12)), '42501', p_tag || ': inactive SA keep_phone save: 42501');
  return next is(pg_temp.st(format('select public.move_guard_slot(%L, %s, %s, null, ''Jon2'', ''1212'')', d1, p_off + 12, p_off + 43)), '42501', p_tag || ': inactive SA moving: 42501');
  perform pg_temp.root();
  return next is(pg_temp.hc(d1), h0, p_tag || ': the denied callers wrote no history');
  return next is(pg_temp.nm(d1, p_off + 8) || '/' || pg_temp.ph(d1, p_off + 8) || '/' || pg_temp.nm(d1, p_off + 10) || '/' || pg_temp.ph(d1, p_off + 10) || '/' || pg_temp.nm(d1, p_off + 12),
                  'Fay/0808/Hal/1010/Jon2', p_tag || ': the denied callers changed no row');

  -- ---- a failed phone read aborts the mutation (nothing half-written, no history) ----
  execute 'revoke execute on function public.guard_slot_locked_phones(uuid, int[]) from authenticated';
  h0 := pg_temp.hc(d1);
  perform pg_temp.w(3);
  return next is(pg_temp.st(format('select public.set_guard_slot(%L, %s, ''Lost'', null, null, p_keep_phone => true)', d1, p_off + 8)), '42501', p_tag || ': keep_phone save with the phone read failing: raises');
  return next is(pg_temp.st(format('select public.move_guard_slot(%L, %s, %s, null, ''Fay'', ''0808'')', d1, p_off + 8, p_off + 44)), '42501', p_tag || ': move with the phone read failing: raises');
  perform pg_temp.root();
  execute 'grant execute on function public.guard_slot_locked_phones(uuid, int[]) to authenticated';
  return next is(pg_temp.nm(d1, p_off + 8) || '/' || pg_temp.ph(d1, p_off + 8) || '/' || pg_temp.rowc(d1, p_off + 44) || '/' || pg_temp.hc(d1) - h0, 'Fay/0808/0/0',
                  p_tag || ': the failed phone read left the rows and the history unchanged');

  -- ---- temp-out link ----
  perform pg_temp.w(1);
  return next is(public.link_temp_out_guard(pg_temp.tid(p_off + 1), pg_temp.e(21), 'Linked One', '0999', 'Typed1', '0601'), 'linked', p_tag || ': admin links a temp-out row it saw as typed');
  return next is(pg_temp.tphone(pg_temp.tid(p_off + 1)) || '/' || pg_temp.temp_emp(pg_temp.tid(p_off + 1))::text, '0999/' || pg_temp.e(21)::text, p_tag || ': the phone and employee were written');
  return next is(public.link_temp_out_guard(pg_temp.tid(p_off + 1), pg_temp.e(21), 'Again', '0888', 'Linked One', '0999'), 'stale', p_tag || ': a row that is already linked: stale');
  return next is(public.link_temp_out_guard(pg_temp.tid(p_off + 2), pg_temp.e(21), 'X', '1', 'Typed2', '0602'), 'stale', p_tag || ': an expected phone that is not the stored one (NULL): stale');
  return next is(public.link_temp_out_guard(pg_temp.tid(p_off + 2), pg_temp.e(21), 'Linked Two', '0998', 'Typed2', null), 'linked', p_tag || ': a NULL stored phone matches an expected NULL');
  return next is(public.link_temp_out_guard(pg_temp.tid(p_off + 3), pg_temp.e(21), 'X', '1', 'Typed3', '0603'), 'stale', p_tag || ': a row linked to an employee already: stale');
  return next is(public.link_temp_out_guard(gen_random_uuid(), pg_temp.e(21), 'X', '1', 'n', null), 'stale', p_tag || ': an unknown id: stale');
  perform pg_temp.w(2);
  return next is(pg_temp.st(format('select public.link_temp_out_guard(%L, %L, ''X'', ''1'', ''n'', null)', gen_random_uuid(), pg_temp.e(21))), 'ok', p_tag || ': department_manager (admin tier) may call it');
  -- an SA sees the row but cannot lock it (temp_out_admin_update) -> 42501, never a quiet stale
  for n in 3..5 loop
    perform pg_temp.w(n);
    return next is(pg_temp.st(format('select public.link_temp_out_guard(%L, %L, ''X'', ''1'', ''Typed2'', null)', pg_temp.tid(p_off + 2), pg_temp.e(21))), '42501',
                   format('%s: user %s cannot link a temp-out row (42501, same denial as a direct UPDATE)', p_tag, n));
  end loop;
  -- guards and a supervisor do not see the row (temp_out_read): the same answer as an unknown id, and nothing written
  for n in 6..8 loop
    perform pg_temp.w(n);
    return next is(public.link_temp_out_guard(pg_temp.tid(p_off + 2), pg_temp.e(21), 'X', '1', 'Typed2', null), 'stale',
                   format('%s: user %s cannot see the temp-out row: stale', p_tag, n));
  end loop;
  perform pg_temp.w(9);
  return next is(pg_temp.st(format('select public.link_temp_out_guard(%L, %L, ''X'', ''1'', ''Typed2'', null)', pg_temp.tid(p_off + 2), pg_temp.e(21))), '42501', p_tag || ': inactive SA cannot link a temp-out row');
  perform pg_temp.root();
  return next is(pg_temp.tphone(pg_temp.tid(p_off + 2)), '0998', p_tag || ': the denied callers left the temp-out row as the admin linked it');
end $f$;

select * from pg_temp.wb(100, 'F1+F2');

-- ===== G. the F1-only state: columns selectable again, the same block must still pass ====================================================
grant select on public.branch_guard_slots, public.temp_out_guards, public.guard_slot_history to authenticated;
select pg_temp.w(8);
select is(pg_temp.st($$ select guard_phone from public.branch_guard_slots $$), 'ok', 'F1-only state: the phone columns are still selectable (F1 is additive; only F2 closes them)');
select pg_temp.root();
select * from pg_temp.wb(300, 'F1');

-- ===== H. re-apply the F2 lock, compare with the privileges the migration produced =============================================================
do $relock$
declare v_t text; v_cols text;
begin
  foreach v_t in array array['branch_guard_slots', 'temp_out_guards', 'guard_slot_history'] loop
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into v_cols from pg_attribute a
     where a.attrelid = ('public.' || v_t)::regclass and a.attnum > 0 and not a.attisdropped and a.attname not in ('guard_phone', 'old_guard_phone', 'new_guard_phone');
    execute format('revoke select on public.%I from authenticated', v_t);
    execute format('grant select (%s) on public.%I to authenticated', v_cols, v_t);
  end loop;
end $relock$;
select is((select count(*)::int from (select c.relname, a.attname, has_column_privilege('authenticated', c.oid, a.attnum, 'select') as sel
              from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
             where c.relnamespace = 'public'::regnamespace and c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history')) cur
            full join pgl_acl s using (relname, attname) where cur.sel is distinct from s.sel), 0,
          'the re-applied lock equals the column privileges the F2 migration produced');
select pg_temp.w(8);
select is(pg_temp.st($$ select guard_phone from public.branch_guard_slots $$), '42501', 'after the re-lock the plain guard is refused again');
select pg_temp.root();

-- a claim-less service_role session (psql / SET ROLE / direct-pg): no JWT claims at all, only the database role
select pg_temp.root();
select set_config('request.jwt.claims', '', true);
select set_config('request.jwt.claim.role', '', true);
set local role service_role;
select is(public.can_read_guard_phones(), true, 'can_read_guard_phones() is true for a claim-less service_role session');
select is(public.set_guard_slot(pg_temp.d(1), 90, 'Disp1 Edited', null, null, false, null, null, null, true), 'saved',
          'a claim-less service_role session can keep-phone save an existing slot (as before F1)');
select pg_temp.root();

-- ===== I. guard_picker_phones: the guard picker's numbers, entitlement and number in one statement (#2448 R3-B1) ============================
-- g31 current guard of D1 (C1), g32 of D3 (C2), g33 with no detachment, g34 dismissed (D1), g36 of D1 with no number (status is NOT NULL, so there is no NULL-status guard to list).
insert into public.employees (id, employee_type, status, detachment_id, contact_number) values
  (pg_temp.e(31), 'guard', 'on_duty',   pg_temp.d(1), '0931'),
  (pg_temp.e(32), 'guard', 'on_duty',   pg_temp.d(3), '0932'),
  (pg_temp.e(33), 'guard', 'on_duty',   null,         '0933'),
  (pg_temp.e(34), 'guard', 'dismissed', pg_temp.d(1), '0934'),
  (pg_temp.e(36), 'guard', 'on_duty',   pg_temp.d(1), null);
-- the numbers the caller (user n; 0 = service role) gets for the six fixture guards, in one call
create function pg_temp.pp(n int, p_one uuid default null) returns text language plpgsql as $f$
declare r text;
begin
  perform pg_temp.dsess(n);
  select coalesce(string_agg(contact_number, ',' order by employee_id), '-') into r
    from public.guard_picker_phones(p_one)
   where employee_id in (pg_temp.e(31), pg_temp.e(32), pg_temp.e(33), pg_temp.e(34), pg_temp.e(36));
  perform pg_temp.root();
  return r;
end $f$;
select is((select count(*)::int from pg_proc p where p.oid = 'public.guard_picker_phones(uuid)'::regprocedure and p.prosecdef and p.proconfig @> array['search_path=""']), 1,
          'guard_picker_phones(uuid) is SECURITY DEFINER with search_path = ""');
select is((select count(*)::int from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.guard_picker_phones(uuid)'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee in (0, 'anon'::regrole)), 0,
          'guard_picker_phones: PUBLIC and anon hold no EXECUTE');
select is(has_function_privilege('authenticated', 'public.guard_picker_phones(uuid)', 'execute') and has_function_privilege('service_role', 'public.guard_picker_phones(uuid)', 'execute'), true,
          'guard_picker_phones: authenticated and service_role can execute');
set local role anon;
select throws_ok($$ select * from public.guard_picker_phones() $$, '42501', null, 'anon calling guard_picker_phones: permission denied');
reset role;
-- allow: the admin tier and the service role read every CURRENT guard's number (a dismissed guard and a guard with no number are not listed)
select is(pg_temp.pp(1), '0931,0932,0933', 'admin: every current guard with a number, including the one with no detachment');
select is(pg_temp.pp(2), '0931,0932,0933', 'department_manager (admin tier): same');
select is(pg_temp.pp(0), '0931,0932,0933', 'service role: same');
-- allow / deny by client: an SA reads only the guards of a client it may edit; a guard with no detachment shows no number
select is(pg_temp.pp(3), '0931', 'SA of D1 (client C1): the C1 guard only (not C2, not the guard with no detachment)');
select is(pg_temp.pp(4), '0931', 'linked-account SA of D2 (client C1): the C1 guard only');
select is(pg_temp.pp(5), '0932', 'head SA of client C2: the C2 guard only');
select is(pg_temp.pp(10), '0932', 'SA of D3 (client C2): the C2 guard only');
select is(pg_temp.pp(6), '-', 'writer-only SA of D4 (profile role guard, no sa role): no number (the picker page needs the sa role; R4-B1)');
select is(pg_temp.pp(13), '0931', 'sa+supervisor of D7 (C1), commander at D8 (C2): the C1 guard only (a commander row grants no picker number)');
select is(pg_temp.pp(7) || '|' || pg_temp.pp(8) || '|' || pg_temp.pp(9) || '|' || pg_temp.pp(12), '-|-|-|-',
          'supervisor-only, plain guard, inactive SA and a commander get no number');
-- the one-guard form applies the same entitlement
select is(pg_temp.pp(3, pg_temp.e(31)) || '|' || pg_temp.pp(3, pg_temp.e(32)), '0931|-', 'one-guard read: the SA gets its own client''s guard and nothing for another client''s');
select is(pg_temp.pp(1, pg_temp.e(34)), '-', 'one-guard read: a dismissed guard has no number even for the admin tier');
-- a head assignment revoked, or a guard moved to another client, takes effect in the very next call (nothing is cached or passed in)
delete from public.sa_client_heads where employee_id = pg_temp.e(5);
select is(pg_temp.pp(5), '-', 'head SA whose head assignment was just revoked: no number');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.e(5), 'c1c1c1c1-0000-4000-8000-0000000000a2');
update public.employees set detachment_id = pg_temp.d(1) where id = pg_temp.e(32);
select is(pg_temp.pp(5), '-', 'a guard transferred out of client C2: the C2 head SA gets no number');
select is(pg_temp.pp(3), '0931,0932', 'the same guard is now a client C1 guard: the C1 SA gets its number');
update public.employees set detachment_id = pg_temp.d(3) where id = pg_temp.e(32);
-- one login, ONE employee (R4-B2): a login that is PRIMARY on one SA employee and an alias of another matches two SA employees and gets no
-- numbers (user 19: primary on e41, SA of X4 (C2); alias of e42, SA of X1 (C1)), and a login that is an alias of two SA employees with no primary
-- gets none either, as loadSaAccess does (user 20: aliases of e43 (SA of X2, C1) and e44 (SA of X3, C2)). Legacy rows the one-holder trigger now refuses but prod may hold.
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-phone-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(19, 20) n;
update public.profiles set roles = array['sa'], status = 'active' where id in (pg_temp.u(19), pg_temp.u(20));
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  (pg_temp.e(41), 'sa', pg_temp.u(19), '{}'),
  (pg_temp.e(42), 'sa', null, array[pg_temp.u(19)]),
  (pg_temp.e(43), 'sa', null, array[pg_temp.u(20)]),
  (pg_temp.e(44), 'sa', null, array[pg_temp.u(20)]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
-- a detachment has at most one SA, so the extra assignments sit on four more detachments: X1 and X2 of client C1, X3 and X4 of client C2
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1d1d1d1-0000-4000-8000-0000000000b1', 'pgTAP phone X1', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  ('d1d1d1d1-0000-4000-8000-0000000000b2', 'pgTAP phone X2', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a1', '2025-01-01'),
  ('d1d1d1d1-0000-4000-8000-0000000000b3', 'pgTAP phone X3', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a2', '2025-01-01'),
  ('d1d1d1d1-0000-4000-8000-0000000000b4', 'pgTAP phone X4', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-0000000000a2', '2025-01-01');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d1d1d1d1-0000-4000-8000-0000000000b4', pg_temp.e(41), 'Security Assistant'),
  ('d1d1d1d1-0000-4000-8000-0000000000b1', pg_temp.e(42), 'Security Assistant'),
  ('d1d1d1d1-0000-4000-8000-0000000000b2', pg_temp.e(43), 'Security Assistant'),
  ('d1d1d1d1-0000-4000-8000-0000000000b3', pg_temp.e(44), 'Security Assistant');
select is(pg_temp.pp(19), '-', 'login primary on one SA employee and an alias of another: no number (loadSaAccess fails closed on two SA matches)');
select is(pg_temp.pp(20), '-', 'login that is an alias of two SA employees and primary on none: no number (ambiguous = none)');

select * from finish();
rollback;
