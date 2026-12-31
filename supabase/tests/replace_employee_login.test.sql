-- Proof for 20270411100000_replace_employee_login.sql, run by `supabase test db`.
--
-- Under test: public.replace_employee_login(...), the marker table public.employee_replaced_logins with its two closing triggers, and the
-- skip in public._restore_rehired_logins. Every replace starts from a link made by the real link_account_to_employee, so the
-- "previewed links_version + 1" binding is pinned against what the link really does. The cross-session proofs (offboarding and other writes in flight) are
-- scripts/sql-arms/20270411100000-replace-login-race.mjs.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(90);

-- ---- helpers -------------------------------------------------------------------------------------------------------------------
create function pg_temp.a(n int) returns uuid language sql immutable as $f$ select ('d1d1d1d1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('d2d2d2d2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mail(n int) returns text language sql immutable as $f$ select 'pgtap-rp-' || n || '@pgtap.invalid' $f$;
create function pg_temp.acct(n int, p_status text default 'active', p_roles text[] default array['guard']) returns uuid language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role) values (pg_temp.a(n), pg_temp.mail(n), 'authenticated', 'authenticated');
  update public.profiles set status = p_status, roles = p_roles, email = pg_temp.mail(n) where id = pg_temp.a(n);
  return pg_temp.a(n);
end $f$;
create function pg_temp.mk(n int, p_user uuid default null, p_alias uuid[] default '{}') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, user_id, linked_user_ids)
  values (pg_temp.e(n), 'guard', 'on_duty', 'PGT-RP-' || n, p_user, p_alias);
  return pg_temp.e(n);
end $f$;
-- the version each employee had when the admin previewed it (read before the link)
create temp table t_v(e int primary key, v bigint);
grant all on t_v to service_role;
-- the real link, with the snapshot the server action sends
create function pg_temp.link(p_acct int, p_emp int, p_slot text, p_patch jsonb default '{}') returns text language plpgsql as $f$
declare v_r jsonb;
begin
  insert into t_v select p_emp, links_version from public.employees where id = pg_temp.e(p_emp) on conflict (e) do update set v = excluded.v;
  select public.link_account_to_employee(pg_temp.a(901), p.id, x.id, p_slot, array['guard'], p_patch,
           jsonb_build_object('profile_status', p.status, 'profile_roles', to_jsonb(p.roles), 'employee_status', x.status,
             'employee_type', x.employee_type, 'position', x.position, 'user_id', x.user_id, 'linked_user_ids', to_jsonb(array_remove(x.linked_user_ids, null)),
             'holder_ids', coalesce((select jsonb_agg(h.id order by h.id) from public.employees h where h.user_id = p.id or h.linked_user_ids @> array[p.id]), '[]'::jsonb),
             'guard_code', x.guard_code))
    into v_r
    from public.profiles p, public.employees x where p.id = pg_temp.a(p_acct) and x.id = pg_temp.e(p_emp);
  return v_r ->> 'status';
end $f$;
-- a guard with one working login (p_old) who was just linked to p_new. 'main': the old login holds the main slot; 'alias': an additional one.
create function pg_temp.world(p_emp int, p_old int, p_new int, p_shape text default 'main') returns text language plpgsql as $f$
begin
  perform pg_temp.acct(p_old);
  perform pg_temp.acct(p_new, 'pending');
  if p_shape = 'main' then
    perform pg_temp.mk(p_emp, pg_temp.a(p_old));
    return pg_temp.link(p_new, p_emp, 'alias');
  end if;
  perform pg_temp.mk(p_emp, null, array[pg_temp.a(p_old)]);
  return pg_temp.link(p_new, p_emp, 'primary');
end $f$;
create function pg_temp.rep(p_old int, p_new int, p_emp int, p_over jsonb default '{}', p_actor int default 901) returns text language sql as $f$
  select concat_ws('/', r ->> 'status', r ->> 'detail') from (
    select public.replace_employee_login(pg_temp.a(p_actor), pg_temp.a(p_old), pg_temp.a(p_new), pg_temp.e(p_emp),
             jsonb_build_object('employee_type', (select employee_type from public.employees where id = pg_temp.e(p_emp)),
               'links_version', (select v from t_v where e = p_emp),
               'old_roles', (select to_jsonb(roles) from public.profiles where id = pg_temp.a(p_old)),
               'new_roles', (select to_jsonb(roles) from public.profiles where id = pg_temp.a(p_new))) || p_over) as r) x
$f$;
-- everything the function may write
create function pg_temp.state() returns text language sql as $f$
  select coalesce((select string_agg(concat_ws('|', p.id, p.status, p.roles), ';' order by p.id) from public.profiles p where p.email like 'pgtap-rp-%'), '')
      || '#' || coalesce((select string_agg(concat_ws('|', x.id, x.user_id, x.linked_user_ids, x.links_version), ';' order by x.id) from public.employees x where x.guard_code like 'PGT-RP-%'), '')
      || '#' || (select count(*) from public.employee_replaced_logins)
      || '#' || (select count(*) from public.audit_log where action = 'user.login.replaced')
$f$;
-- a refusal: the answer, plus ' STATE CHANGED' if anything moved
create function pg_temp.no(p_old int, p_new int, p_emp int, p_over jsonb default '{}', p_actor int default 901) returns text language plpgsql as $f$
declare v_before text := pg_temp.state(); v_r text;
begin
  v_r := pg_temp.rep(p_old, p_new, p_emp, p_over, p_actor);
  return v_r || case when pg_temp.state() = v_before then '' else ' STATE CHANGED' end;
end $f$;
create function pg_temp.pstatus(n int) returns text language sql as $f$ select status from public.profiles where id = pg_temp.a(n) $f$;
create function pg_temp.slots(n int) returns text language sql as $f$ select concat(user_id, ' ', linked_user_ids) from public.employees where id = pg_temp.e(n) $f$;
create function pg_temp.want(p_user int, p_alias int[]) returns text language sql as $f$
  select concat(case when p_user is null then null else pg_temp.a(p_user) end, ' ', array(select pg_temp.a(x) from unnest(p_alias) with ordinality u(x, i) order by i)) $f$;
-- open / all markers of an account
create function pg_temp.open(n int) returns int language sql as $f$ select count(*)::int from public.employee_replaced_logins where account_id = pg_temp.a(n) and closed_at is null $f$;
create function pg_temp.markers(n int) returns int language sql as $f$ select count(*)::int from public.employee_replaced_logins where account_id = pg_temp.a(n) $f$;
create function pg_temp.go(n int, p_status text) returns void language sql as $f$ update public.employees set status = p_status where id = pg_temp.e(n) $f$;
create function pg_temp.undo(p_acct int, p_emp int) returns text language sql as $f$
  select public.turn_login_back_on(pg_temp.a(901), p.id, x.id, p.roles,
           jsonb_build_object('employee_status', x.status, 'employee_type', x.employee_type, 'profile_roles', to_jsonb(p.roles))) ->> 'status'
    from public.profiles p, public.employees x where p.id = pg_temp.a(p_acct) and x.id = pg_temp.e(p_emp) $f$;

-- actors: 901 edits Human Resources, 902 an admin who does not, 903 super admin, 904 a guard
select pg_temp.acct(901, 'active', array['admin']), pg_temp.acct(902, 'active', array['admin']), pg_temp.acct(903, 'active', array['admin', 'super_admin']), pg_temp.acct(904);
update public.profiles set admin_classifications = array['hr'] where id = pg_temp.a(901);
update public.profiles set admin_classifications = array['accounting'] where id = pg_temp.a(902);
delete from public.admin_section_restrictions where section_key = 'human-resources';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'human-resources', 'write');

-- ===== allow: the old login holds the main slot, run as service_role ========================================================
select is(pg_temp.world(1, 1, 2), 'ok', 'fixture: linked as an additional login');
create temp table t_r(r text);
grant all on t_r to service_role;
set local role service_role;
select lives_ok($$ insert into t_r select pg_temp.rep(1, 2, 1) $$, 'service_role runs the replace under its own grants and the real triggers');
select lives_ok($$ select 1 from public.employee_replaced_logins $$, 'service_role reads the markers');
select throws_ok($$ delete from public.employee_replaced_logins $$, '42501', null, 'service_role cannot write the markers itself');
reset role;
select is((select r from t_r), 'ok', 'main slot: ok');
select is(pg_temp.pstatus(1) || ' ' || pg_temp.pstatus(2), 'inactive active', 'main slot: exactly the shown login is off, the new one stays on');
select is(pg_temp.slots(1), pg_temp.want(2, array[1]), 'main slot: the new login takes the main slot and the old one stays on the record');
select is((select count(*)::int from public.employee_replaced_logins where employee_id = pg_temp.e(1) and account_id = pg_temp.a(1)
             and replaced_by_account_id = pg_temp.a(2) and replaced_by = pg_temp.a(901) and closed_at is null), 1, 'one open marker naming both logins and the admin');
select is((select actor_id::text || ' ' || actor_role || ' ' || metadata::text from public.audit_log where action = 'user.login.replaced' and resource_id = pg_temp.a(1)::text),
          pg_temp.a(901)::text || ' admin ' || jsonb_build_object('employee_id', pg_temp.e(1), 'replaced_by_account_id', pg_temp.a(2), 'main_slot_swapped', true)::text,
          'one audit row, ids only');
select is(pg_temp.no(1, 2, 1), 'changed/links_version', 'a repeated call after the swap writes nothing');

-- ===== allow: the old login is an additional one, with an off login and a NULL element beside it =============================
select pg_temp.acct(10), pg_temp.acct(11, 'pending'), pg_temp.acct(12, 'inactive');
select pg_temp.mk(10, null, array[pg_temp.a(10), pg_temp.a(12), null]);
select is(pg_temp.link(11, 10, 'primary'), 'ok', 'fixture: linked into the empty main slot');
select is(pg_temp.rep(10, 11, 10), 'ok', 'additional slot: ok (a login that is off and a NULL element do not count as working logins)');
select is(pg_temp.pstatus(10) || ' ' || pg_temp.pstatus(11) || ' ' || pg_temp.pstatus(12), 'inactive active inactive', 'additional slot: only the shown login changed');
select is((select user_id = pg_temp.a(11) and linked_user_ids @> array[pg_temp.a(10), pg_temp.a(12)] and cardinality(linked_user_ids) = 3 from public.employees where id = pg_temp.e(10)),
          true, 'additional slot: the main slot and the list are untouched');

-- ===== every fresh link moves links_version by exactly one ==================================================================
select is(pg_temp.world(20, 20, 21), 'ok', 'fixture: additional-slot link');
select is((select links_version - (select v from t_v where e = 20) from public.employees where id = pg_temp.e(20)), 1::bigint, 'additional-slot link: the version moved by one');
select is(pg_temp.world(22, 22, 23, 'alias'), 'ok', 'fixture: main-slot link');
select is((select links_version - (select v from t_v where e = 22) from public.employees where id = pg_temp.e(22)), 1::bigint, 'main-slot link: the version moved by one');
select pg_temp.acct(24, 'pending'); select pg_temp.mk(24); select pg_temp.mk(25, pg_temp.a(24));
select is(pg_temp.link(24, 24, 'primary', jsonb_build_object('contact_number', '09000000001', 'add_email', pg_temp.mail(24))), 'ok', 'fixture: a move with contact and e-mail');
select is((select links_version - (select v from t_v where e = 24) from public.employees where id = pg_temp.e(24)), 1::bigint,
          'a link that moves the login and writes contact and e-mail: the version moved by one');
select is(pg_temp.link(24, 24, 'alias'), 'already_linked', 'fixture: linking again');
select is((select links_version - (select v from t_v where e = 24) from public.employees where id = pg_temp.e(24)), 0::bigint, 'already_linked moves nothing');

-- ===== refused, nothing written ============================================================================================
select is(pg_temp.world(30, 30, 31), 'ok', 'fixture: refusals');
select is(pg_temp.no(30, 31, 30, '{}', 904), 'forbidden', 'a guard');
select is(pg_temp.no(30, 31, 30, '{}', 902), 'forbidden/human_resources', 'an admin without the Human Resources edit right');
select is(pg_temp.no(30, 30, 30), 'refused/same_login', 'old = new');
select is(pg_temp.no(901, 31, 30), 'refused/own_login', 'the admin''s own login');
select is(pg_temp.no(903, 31, 30), 'refused/admin_account', 'an admin-tier login');
select is(pg_temp.no(30, 31, 30, jsonb_build_object('employee_type', 'office')), 'changed/employee_type', 'another employee type than the admin saw');
select is(pg_temp.no(30, 31, 30, '{"old_roles":["guard","sa"]}'), 'changed/old_roles', 'the old login''s roles are not what the admin saw');
select is(pg_temp.no(30, 31, 30, '{"new_roles":["guard","sa"]}'), 'changed/new_roles', 'the new login''s roles are not what was written');
select is(pg_temp.no(30, 31, 30, jsonb_build_object('links_version', (select v + 1 from t_v where e = 30))), 'changed/links_version', 'another previewed version');
select is(pg_temp.no(904, 31, 30), 'not_linked/old', 'a login that is not on this employee');
select is(pg_temp.no(30, 904, 30), 'not_linked/new', 'a new login that is not on this employee');
update public.profiles set status = 'inactive' where id = pg_temp.a(31);
select is(pg_temp.no(30, 31, 30), 'not_on/new', 'the new login is not active');
update public.profiles set status = 'active', roles = array['guard', 'supervisor'] where id = pg_temp.a(31);
select is(pg_temp.no(30, 31, 30), 'refused/roles', 'different roles: undo would not give the same screens');
update public.profiles set roles = array['guard'] where id = pg_temp.a(31);
update auth.users set confirmation_sent_at = now(), encrypted_password = 'synthetic' where id = pg_temp.a(30);
select is(pg_temp.no(30, 31, 30), 'refused/self_signup', 'turn-on would refuse the old login (self sign-up)');
update auth.users set confirmation_sent_at = null, encrypted_password = null, email = '' where id = pg_temp.a(30);
select is(pg_temp.no(30, 31, 30), 'refused/unverified', 'turn-on could not verify the old login');
update auth.users set email = pg_temp.mail(30) where id = pg_temp.a(30);
-- a legacy duplicate holder, seeded with the one-holder trigger off
alter table public.employees disable trigger trg_employees_one_holder_per_account;
select pg_temp.mk(32, null, array[pg_temp.a(30)]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
select is(pg_temp.no(30, 31, 30), 'refused/other_holder', 'another employee also holds the old login');
update public.employees set linked_user_ids = '{}' where id = pg_temp.e(32);
select pg_temp.acct(33); update public.employees set linked_user_ids = linked_user_ids || pg_temp.a(33) where id = pg_temp.e(30);
select is(pg_temp.no(30, 31, 30), 'changed/links_version', 'the employee''s logins moved after this link');
select is(pg_temp.no(30, 31, 30, jsonb_build_object('links_version', (select links_version - 1 from public.employees where id = pg_temp.e(30)))),
          'refused/other_logins', 'two other logins are on');
select pg_temp.go(30, 'resigned');
select is(pg_temp.no(30, 31, 30), 'employee_inactive', 'the employee has left');
select throws_ok($$ select pg_temp.rep(30, 31, 30, '{"links_version":"1"}') $$, '22023', 'replace_login_expect_invalid', 'a malformed expectation raises');

-- ===== undo, and every other way a marker closes ============================================================================
select is(pg_temp.undo(1, 1), 'ok', 'undo: the profile''s turn-on button');
select is(pg_temp.pstatus(1) || ' ' || pg_temp.open(1) || ' ' || pg_temp.markers(1), 'active 0 1', 'undo: the login is on and its marker closed');
select is(pg_temp.slots(1), pg_temp.want(2, array[1]), 'undo does not swap the main slot back');

-- additional slot: no swap moves the version, so the marker is what says the link was used
select is(pg_temp.world(80, 80, 81, 'alias'), 'ok', 'fixture: replace, undo, the same call again');
select is(pg_temp.rep(80, 81, 80), 'ok', 'fixture: replaced');
select is(pg_temp.undo(80, 80), 'ok', 'fixture: turned back on');
select is(pg_temp.no(80, 81, 80) || ' ' || pg_temp.pstatus(80) || ' ' || pg_temp.open(80), 'changed/links_version active 0',
          'a repeated call after the undo writes nothing: one link, one replacement');

select is(pg_temp.world(40, 40, 41), 'ok', 'fixture: Admin Classifications');
select is(pg_temp.rep(40, 41, 40), 'ok', 'fixture: replaced');
update public.profiles set status = 'active' where id = pg_temp.a(40);
select is(pg_temp.open(40), 0, 'turned on from Admin Classifications: the marker closed');

select is(pg_temp.world(42, 42, 43), 'ok', 'fixture: unlink the old login');
select is(pg_temp.rep(42, 43, 42), 'ok', 'fixture: replaced');
update public.employees set linked_user_ids = array[null]::uuid[] where id = pg_temp.e(42);
select is(pg_temp.open(42), 0, 'unlinking the old login closes the marker (NULL in the list)');
select is(pg_temp.link(42, 42, 'alias') || ' ' || pg_temp.open(42), 'ok 0', 'linking it again starts clean');

select is(pg_temp.world(44, 44, 45), 'ok', 'fixture: unlink the new login');
select is(pg_temp.rep(44, 45, 44), 'ok', 'fixture: replaced');
update public.employees set user_id = null where id = pg_temp.e(44);
select is(pg_temp.open(44), 0, 'unlinking the replacing login closes the marker: the old one is listed again');
select pg_temp.go(44, 'resigned'); select pg_temp.go(44, 'on_duty');
select is(pg_temp.pstatus(44), 'active', 'and it comes back at rehire');

-- ===== the HR form writes the link columns as a signed-in admin =============================================================
select is(pg_temp.world(50, 50, 51), 'ok', 'fixture: HR save with a marker');
select is(pg_temp.rep(50, 51, 50), 'ok', 'fixture: replaced');
select pg_temp.acct(52, 'inactive'); select pg_temp.mk(53);
select set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(901), 'role', 'authenticated')::text, true);
set local role authenticated;
with u as (update public.employees set linked_user_ids = array[pg_temp.a(50), pg_temp.a(52)] where id = pg_temp.e(50) returning id)
select is((select count(*)::int from u), 1, 'HR save beside a marker writes the row');
reset role;
select is(pg_temp.open(50), 1, 'a save that keeps both logins closes no marker');
set local role authenticated;
with u as (update public.employees set linked_user_ids = array[pg_temp.a(52)] where id = pg_temp.e(50) returning id)
select is((select count(*)::int from u), 1, 'HR save that removes the replaced login writes the row');
with u as (update public.employees set linked_user_ids = array[pg_temp.a(50)] where id = pg_temp.e(53) returning id)
select is((select count(*)::int from u), 1, 'HR save of link columns where there is no marker writes the row');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.open(50), 0, 'the marker closed although the writer has no rights on the table');

-- ===== the swap closes no marker ===========================================================================================
select is(pg_temp.world(60, 60, 61), 'ok', 'fixture: replaced once');
select is(pg_temp.rep(60, 61, 60), 'ok', 'fixture: A replaced by B');
select pg_temp.acct(62, 'pending');
select is(pg_temp.link(62, 60, 'alias'), 'ok', 'fixture: C linked');
select is(pg_temp.rep(61, 62, 60), 'ok', 'B (main) replaced by C');
select is(pg_temp.open(60) || ' ' || pg_temp.open(61) || ' ' || (pg_temp.slots(60) = pg_temp.want(62, array[60, 61]))::text, '1 1 true', 'the swap left the earlier marker open');
update public.employees set linked_user_ids = array[pg_temp.a(60)] where id = pg_temp.e(60);
select is(pg_temp.open(60) || ' ' || pg_temp.open(61), '1 0', 'unlinking B closes B''s marker only: A''s marker follows the login that is on now');
select pg_temp.go(60, 'resigned'); select pg_temp.go(60, 'on_duty');
select is(pg_temp.pstatus(60) || ' ' || pg_temp.pstatus(62), 'inactive active', 'and A stays off at rehire');

-- ===== rehire ===============================================================================================================
select is(pg_temp.world(70, 70, 71), 'ok', 'fixture: replace, turn on, offboard, rehire');
select is(pg_temp.rep(70, 71, 70), 'ok', 'fixture: replaced');
update public.profiles set status = 'active' where id = pg_temp.a(70);
select pg_temp.go(70, 'resigned'); select pg_temp.go(70, 'on_duty');
select is(pg_temp.pstatus(70), 'active', 'a login turned on by itself comes back at rehire');

select is(pg_temp.world(72, 72, 73), 'ok', 'fixture: replace, offboard, rehire');
select is(pg_temp.rep(72, 73, 72), 'ok', 'fixture: replaced');
select pg_temp.go(72, 'resigned'); select pg_temp.go(72, 'on_duty');
select is(pg_temp.pstatus(72) || ' ' || pg_temp.pstatus(73), 'inactive active', 'the replaced login stays off, the ordinary one returns');

-- ===== a deleted account or employee takes its markers, never blocks ========================================================
select lives_ok($$ delete from auth.users where id = pg_temp.a(72) $$, 'the replaced account can be deleted');
select lives_ok($$ delete from public.employees where id = pg_temp.e(60) $$, 'an employee with markers can be deleted');
select is(pg_temp.markers(72) + pg_temp.markers(60) + pg_temp.markers(61), 0, 'their markers went with them');

-- ===== grants ===============================================================================================================
select is(has_table_privilege('authenticated', 'public.employee_replaced_logins', 'SELECT, INSERT, UPDATE, DELETE')
          or has_table_privilege('anon', 'public.employee_replaced_logins', 'SELECT, INSERT, UPDATE, DELETE'), false, 'no session role holds anything on the table');
select is((select count(*)::int from unnest(array['anon', 'authenticated']) r, unnest(array['public.replace_employee_login(uuid,uuid,uuid,uuid,jsonb)',
             'public.close_replaced_login_on_activation()', 'public.close_replaced_login_on_unlink()']) f where has_function_privilege(r, f, 'EXECUTE')), 0,
          'no session role can execute the new functions');
set local role authenticated;
select throws_ok($$ select 1 from public.employee_replaced_logins $$, '42501', null, 'authenticated cannot read the markers');
select throws_ok($$ select public.replace_employee_login(null, null, null, null, null) $$, '42501', null, 'authenticated cannot call the replace');
set local role anon;
select throws_ok($$ select 1 from public.employee_replaced_logins $$, '42501', null, 'anon cannot read the markers');
select throws_ok($$ select public.replace_employee_login(null, null, null, null, null) $$, '42501', null, 'anon cannot call the replace');
reset role;

select * from finish();
rollback;
