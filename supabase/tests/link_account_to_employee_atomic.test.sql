-- Proof for 20261230100100_link_account_to_employee_atomic.sql, run by `supabase test db`.
--
-- Under test: public.link_account_to_employee(...) (SECURITY DEFINER, service_role-only EXECUTE): one locked, all-or-nothing link of a
-- sign-in account to an employee, with the actor and the snapshot re-checked under row locks. Cross-session proofs (two admins at once,
-- offboard vs link, HR alias save vs link) are scripts/sql-arms/20261230100000-account-link-delete-race.mjs.
-- Every test reads the LIVE rows into a snapshot (pg_temp.sv), optionally mutates them, then calls (as the server action does); a deny
-- test goes through pg_temp.try, which also asserts that nothing the function may write changed.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(123);

-- ---- helpers -------------------------------------------------------------------------------------------------------------------
create function pg_temp.a(n int) returns uuid language sql immutable as $f$ select ('c1c1c1c1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('c2c2c2c2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mail(n int) returns text language sql immutable as $f$ select 'pgtap-lk-' || n || '@pgtap.invalid' $f$;
-- an account: auth.users row (the signup trigger makes the profile), then profile status / roles
create function pg_temp.acct(n int, p_status text default 'pending', p_roles text[] default array['guard']) returns uuid language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role) values (pg_temp.a(n), pg_temp.mail(n), 'authenticated', 'authenticated');
  update public.profiles set status = p_status, roles = p_roles, email = pg_temp.mail(n) where id = pg_temp.a(n);
  return pg_temp.a(n);
end $f$;
create function pg_temp.mk(n int, p_type text default 'guard', p_status text default 'on_duty', p_pos text default null,
                           p_user uuid default null, p_alias uuid[] default '{}') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, position, user_id, linked_user_ids)
  values (pg_temp.e(n), p_type, p_status, 'PGT-LK-' || n, p_pos, p_user, p_alias);
  return pg_temp.e(n);
end $f$;
-- the snapshot the server action would send, from the live rows
create function pg_temp.snap(p_acct uuid, p_emp uuid) returns jsonb language sql as $f$
  select jsonb_build_object('profile_status', p.status, 'profile_roles', to_jsonb(p.roles), 'employee_status', e.status,
           'employee_type', e.employee_type, 'position', e.position, 'user_id', e.user_id, 'linked_user_ids', to_jsonb(e.linked_user_ids),
           'holder_ids', coalesce((select jsonb_agg(h.id order by h.id) from public.employees h where h.user_id = p_acct or h.linked_user_ids @> array[p_acct]), '[]'::jsonb),
           'guard_code', e.guard_code)
    from public.profiles p, public.employees e where p.id = p_acct and e.id = p_emp
$f$;
create temp table t_sn(k text primary key, s jsonb);
create temp table t_r(k text primary key, r jsonb);
grant all on t_sn, t_r to service_role;
create function pg_temp.sv(p_k text, p_acct uuid, p_emp uuid) returns void language sql as $f$ insert into t_sn select p_k, pg_temp.snap(p_acct, p_emp) $f$;
create function pg_temp.lk(p_actor uuid, p_acct uuid, p_emp uuid, p_slot text, p_roles text[], p_patch jsonb, p_snap jsonb) returns jsonb language sql as $f$
  select public.link_account_to_employee(p_actor, p_acct, p_emp, p_slot, p_roles, p_patch, p_snap)
$f$;
-- every row the function may write (profiles of the fixtures + every fixture employee), as one text
create function pg_temp.state() returns text language sql as $f$
  select coalesce((select string_agg(concat_ws('|', p.id, p.status, p.roles), ';' order by p.id) from public.profiles p where p.email like 'pgtap-lk-%'), '')
      || '#' || coalesce((select string_agg(concat_ws('|', x.id, x.user_id, x.linked_user_ids, x.email, x.emails, x.first_name, x.middle_name, x.last_name,
                                                      x.suffix, x.contact_number, x.position, x.employment_type, x.status), ';' order by x.id)
                            from public.employees x where x.guard_code like 'PGT-LK-%'), '')
$f$;
-- call with the stored snapshot; 'status/detail', plus ' STATE CHANGED' if anything the function may write moved
create function pg_temp.try(p_k text, p_actor uuid, p_acct uuid, p_emp uuid, p_slot text default 'primary', p_roles text[] default array['guard'],
                            p_patch jsonb default '{}') returns text language plpgsql as $f$
declare v_before text := pg_temp.state(); v_r jsonb;
begin
  v_r := pg_temp.lk(p_actor, p_acct, p_emp, p_slot, p_roles, p_patch, (select s from t_sn where k = p_k));
  return (v_r ->> 'status') || '/' || coalesce(v_r ->> 'detail', '') || case when pg_temp.state() = v_before then '' else ' STATE CHANGED' end;
end $f$;

-- actors: regular admins 901-905 (+906, 907 for the replace checks below), super admins 951-952
select pg_temp.acct(n, 'active', array['admin']) from generate_series(901, 907) n;
select pg_temp.acct(n, 'active', array['admin', 'super_admin']) from generate_series(951, 952) n;
-- R2-B1: the contact-number replace needs Human Resources edit INSIDE the RPC. 901 is classified hr (the rest of the file only replaces as 901);
-- 906 has no classification; 907 is classified accounting, which is restricted to read-only on human-resources.
update public.profiles set admin_classifications = array['hr'] where id = pg_temp.a(901);
update public.profiles set admin_classifications = array['accounting'] where id = pg_temp.a(907);
delete from public.admin_section_restrictions where section_key = 'human-resources';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'human-resources', 'write');

-- ===== allow ==================================================================================================================
-- 1 primary, called as service_role
select pg_temp.acct(1); select pg_temp.mk(1);
select pg_temp.sv('t1', pg_temp.a(1), pg_temp.e(1));
set local role service_role;
select lives_ok($$ insert into t_r select 'k1', pg_temp.lk(pg_temp.a(901), pg_temp.a(1), pg_temp.e(1), 'primary', array['guard','supervisor'], '{}', (select s from t_sn where k = 't1')) $$,
                'service_role executes the link (under its own grants and the real triggers)');
reset role;
select is((select r ->> 'status' from t_r where k = 'k1'), 'ok', 'primary: ok');
select is((select user_id from public.employees where id = pg_temp.e(1)), pg_temp.a(1), 'primary: the account is user_id');
select is((select status || ':' || roles::text from public.profiles where id = pg_temp.a(1)), 'active:{guard,supervisor}', 'primary: profile active with p_new_roles');
-- #3476: a link WITHOUT a replace takes no shared edit-right key K (this must stay ahead of the first replace below: the key is held to the end of the transaction).
-- The restriction inserts above hold K EXCLUSIVELY in this session, so the witness is the ShareLock mode. catches: the K lock taken on every link, which would queue plain links behind restriction editors
select ok(not exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.mode = 'ShareLock'
                        and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('website_leads_edit_right', 0)),
          'no replace: the link holds no shared edit-right key K');

-- 2 alias
select pg_temp.acct(2); select pg_temp.acct(20, 'active'); select pg_temp.mk(2, 'guard', 'on_duty', null, pg_temp.a(20));
select pg_temp.sv('t2', pg_temp.a(2), pg_temp.e(2));
insert into t_r select 'k2', pg_temp.lk(pg_temp.a(901), pg_temp.a(2), pg_temp.e(2), 'alias', array['guard'], '{}', (select s from t_sn where k = 't2'));
select is((select r ->> 'status' from t_r where k = 'k2'), 'ok', 'alias: ok');
select is((select user_id::text || '|' || linked_user_ids::text from public.employees where id = pg_temp.e(2)), pg_temp.a(20)::text || '|{' || pg_temp.a(2) || '}',
          'alias: account appended to linked_user_ids, user_id untouched');

-- 3 move from an old primary AND an alias row in one call (the legacy duplicate is seeded with the one-holder trigger off)
select pg_temp.acct(3, 'active');
alter table public.employees disable trigger trg_employees_one_holder_per_account;
select pg_temp.mk(31, 'guard', 'on_duty', null, pg_temp.a(3));
select pg_temp.mk(32, 'guard', 'on_duty', null, null, array[pg_temp.a(3)]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
select pg_temp.mk(33);
select pg_temp.sv('t3', pg_temp.a(3), pg_temp.e(33));
insert into t_r select 'k3', pg_temp.lk(pg_temp.a(901), pg_temp.a(3), pg_temp.e(33), 'primary', array['guard'], '{}', (select s from t_sn where k = 't3'));
select is((select r ->> 'status' from t_r where k = 'k3'), 'ok', 'move: ok');
select is((select r -> 'moved_from' from t_r where k = 'k3'), to_jsonb(array[pg_temp.e(31), pg_temp.e(32)]), 'move: moved_from lists the old primary row AND the alias row');
select is((select (select user_id from public.employees where id = pg_temp.e(31)) is null
              and (select linked_user_ids from public.employees where id = pg_temp.e(32)) = '{}'
              and (select user_id from public.employees where id = pg_temp.e(33)) = pg_temp.a(3)), true,
          'move: removed from the old primary row and the alias row, set on the target');

-- 4 office to office through the REAL path (R4-F1): link to O1 with the action's payload, then move to O2 with the same payload
select pg_temp.acct(4, 'pending', array[]::text[]); select pg_temp.mk(41, 'office'); select pg_temp.mk(42, 'office');
select pg_temp.sv('t41', pg_temp.a(4), pg_temp.e(41));
insert into t_r select 'k41', pg_temp.lk(pg_temp.a(901), pg_temp.a(4), pg_temp.e(41), 'primary', array[]::text[], jsonb_build_object('add_email', lower(pg_temp.mail(4))), (select s from t_sn where k = 't41'));
select is((select r ->> 'status' from t_r where k = 'k41'), 'ok', 'office link 1: ok, the address went onto O1');
select pg_temp.sv('t42', pg_temp.a(4), pg_temp.e(42));
select lives_ok($$ insert into t_r select 'k42', pg_temp.lk(pg_temp.a(901), pg_temp.a(4), pg_temp.e(42), 'primary', array[]::text[], jsonb_build_object('add_email', lower(pg_temp.mail(4))), (select s from t_sn where k = 't42')) $$,
                'office to office move succeeds (R4-F1): no 23505 from claim-before-clear on employees_office_user_id_uniq or the email trigger');
select is((select r ->> 'status' from t_r where k = 'k42'), 'ok', 'office move: ok');
select is((select (select user_id from public.employees where id = pg_temp.e(41)) is null
              and (select user_id from public.employees where id = pg_temp.e(42)) = pg_temp.a(4)), true, 'office move: O1.user_id null, O2.user_id the account');
select is((select (e1.email is null and not (lower(pg_temp.mail(4)) = any(e1.emails)) and e2.email = lower(pg_temp.mail(4)))
             from public.employees e1, public.employees e2 where e1.id = pg_temp.e(41) and e2.id = pg_temp.e(42)), true,
          'office move: the email MOVED (gone from O1 email/emails, present on O2)');
-- HR-style save of O2 keeps the link: pruneStaleLinks keeps a link when the profile email (lower-cased) is in the employee's email set
select is((select lower(pg_temp.mail(4)) = any(array_append(e2.emails, coalesce(e2.email, ''))) and not (lower(pg_temp.mail(4)) = any(array_append(e1.emails, coalesce(e1.email, ''))))
             from public.employees e1, public.employees e2 where e1.id = pg_temp.e(41) and e2.id = pg_temp.e(42)), true,
          'HR-style save of O2 after the move keeps the link (profile email is in O2''s set and not in O1''s)');
select pg_temp.sv('t43', pg_temp.a(4), pg_temp.e(41));
select lives_ok($$ insert into t_r select 'k43', pg_temp.lk(pg_temp.a(901), pg_temp.a(4), pg_temp.e(41), 'primary', array[]::text[], jsonb_build_object('add_email', lower(pg_temp.mail(4))), (select s from t_sn where k = 't43')) $$,
                'a second move (back to O1) succeeds too: the email moves again, no 23505 on retry');

-- 5 add_email variants
select pg_temp.acct(51); select pg_temp.mk(51); update public.employees set email = 'someone-else-51@pgtap.invalid' where id = pg_temp.e(51);
select pg_temp.sv('t51', pg_temp.a(51), pg_temp.e(51));
insert into t_r select 'k51', pg_temp.lk(pg_temp.a(901), pg_temp.a(51), pg_temp.e(51), 'primary', array['guard'], jsonb_build_object('add_email', lower(pg_temp.mail(51))), (select s from t_sn where k = 't51'));
select is((select email || '|' || emails::text from public.employees where id = pg_temp.e(51)), 'someone-else-51@pgtap.invalid|{' || lower(pg_temp.mail(51)) || '}',
          'add_email: the target has another email, so the address is appended to emails');
select pg_temp.acct(52); select pg_temp.mk(52); select pg_temp.sv('t52', pg_temp.a(52), pg_temp.e(52));
insert into t_r select 'k52', pg_temp.lk(pg_temp.a(901), pg_temp.a(52), pg_temp.e(52), 'primary', array['guard'], jsonb_build_object('add_email', lower(pg_temp.mail(52))), (select s from t_sn where k = 't52'));
select is((select email || '|' || emails::text from public.employees where id = pg_temp.e(52)), lower(pg_temp.mail(52)) || '|{}', 'add_email: a blank email takes the address');
select pg_temp.acct(53); select pg_temp.mk(53); update public.employees set email = 'someone-else-53@pgtap.invalid', emails = array[upper(pg_temp.mail(53))] where id = pg_temp.e(53);
select pg_temp.sv('t53', pg_temp.a(53), pg_temp.e(53));
insert into t_r select 'k53', pg_temp.lk(pg_temp.a(901), pg_temp.a(53), pg_temp.e(53), 'primary', array['guard'], jsonb_build_object('add_email', lower(pg_temp.mail(53))), (select s from t_sn where k = 't53'));
select is((select email || '|' || emails::text from public.employees where id = pg_temp.e(53)), 'someone-else-53@pgtap.invalid|{' || upper(pg_temp.mail(53)) || '}',
          'add_email: already on the target in another case: nothing added');
select pg_temp.acct(54); select pg_temp.mk(54); select pg_temp.mk(540); update public.employees set email = lower(pg_temp.mail(54)) where id = pg_temp.e(540);
select pg_temp.sv('t54', pg_temp.a(54), pg_temp.e(54));
select is(pg_temp.try('t54', pg_temp.a(901), pg_temp.a(54), pg_temp.e(54), 'primary', array['guard'], jsonb_build_object('add_email', lower(pg_temp.mail(54)))), 'email_conflict/',
          'add_email: the address is on a NON-holder row: email_conflict, state unchanged');

-- 6 the patch fills only blank fields
select pg_temp.acct(6); select pg_temp.mk(6);
update public.employees set first_name = '', middle_name = null, last_name = '  Dela Cruz ', suffix = '   ', contact_number = '09000000001' where id = pg_temp.e(6);
select pg_temp.sv('t6', pg_temp.a(6), pg_temp.e(6));
insert into t_r select 'k6', pg_temp.lk(pg_temp.a(901), pg_temp.a(6), pg_temp.e(6), 'primary', array['guard'],
  '{"first_name":"Juan","middle_name":"  ","last_name":"Reyes","suffix":"Jr","contact_number":"09000000002","position":null}'::jsonb, (select s from t_sn where k = 't6'));
select is((select r ->> 'status' from t_r where k = 'k6'), 'ok', 'patch: ok');
select is((select last_name from public.employees where id = pg_temp.e(6)), '  Dela Cruz ', 'patch: an occupied last_name survives byte-for-byte (padding kept)');
select is((select first_name from public.employees where id = pg_temp.e(6)), 'Juan', 'patch: a blank first_name is filled');
select is((select suffix from public.employees where id = pg_temp.e(6)), 'Jr', 'patch: a whitespace-only suffix counts as blank and is filled');
select is((select middle_name from public.employees where id = pg_temp.e(6)), null, 'patch: a whitespace-only patch value writes nothing');
select is((select contact_number from public.employees where id = pg_temp.e(6)), '09000000001', 'patch: an occupied contact_number is kept');
select is((select count(*) filter (where changed_by = pg_temp.a(901)) > 0 from public.employees_name_audit where employee_id = pg_temp.e(6)), true,
          'the name-audit row the patch writes has changed_by = p_actor_id (the actor claim is set)');

-- 7 super_admin carried through p_new_roles
select pg_temp.acct(7, 'active', array['guard', 'admin', 'super_admin']); select pg_temp.mk(7);
select pg_temp.sv('t7', pg_temp.a(7), pg_temp.e(7));
select is((pg_temp.lk(pg_temp.a(951), pg_temp.a(7), pg_temp.e(7), 'primary', array['guard', 'admin', 'super_admin'], '{}', (select s from t_sn where k = 't7'))) ->> 'status', 'ok',
          'super_admin carried through p_new_roles (another super_admin exists)');

-- 8 snapshot equivalences
select pg_temp.acct(81); select pg_temp.mk(81); update public.employees set position = null where id = pg_temp.e(81); select pg_temp.sv('t81', pg_temp.a(81), pg_temp.e(81));
update t_sn set s = jsonb_set(s, '{position}', '"   "') where k = 't81';
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(81), pg_temp.e(81), 'primary', array['guard'], '{}', (select s from t_sn where k = 't81'))) ->> 'status', 'ok', 'a blank position snapshot (whitespace) matches a NULL position');
select pg_temp.acct(82); select pg_temp.mk(82); select pg_temp.sv('t82', pg_temp.a(82), pg_temp.e(82));
select is((select s ->> 'user_id' is null and s ? 'user_id' from t_sn where k = 't82'), true, 'fixture: the snapshot carries user_id as JSON null');
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(82), pg_temp.e(82), 'primary', array['guard'], '{}', (select s from t_sn where k = 't82'))) ->> 'status', 'ok', 'JSON null user_id in the snapshot matches a NULL user_id');
select pg_temp.acct(83, 'pending', array['guard', 'supervisor']); select pg_temp.mk(83); select pg_temp.sv('t83', pg_temp.a(83), pg_temp.e(83));
update t_sn set s = jsonb_set(s, '{profile_roles}', '["supervisor","guard"]') where k = 't83';
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(83), pg_temp.e(83), 'primary', array['guard'], '{}', (select s from t_sn where k = 't83'))) ->> 'status', 'ok', 'a reordered but equal roles array is not changed');

-- 9 a super admin actor may link a privileged account
select pg_temp.acct(9, 'active', array['admin']); select pg_temp.mk(9); select pg_temp.sv('t9', pg_temp.a(9), pg_temp.e(9));
select is((pg_temp.lk(pg_temp.a(951), pg_temp.a(9), pg_temp.e(9), 'primary', array['admin', 'guard'], '{}', (select s from t_sn where k = 't9'))) ->> 'status', 'ok', 'a super admin actor may link a privileged account (roles {admin})');

-- 10 optional keys
select pg_temp.acct(10); select pg_temp.mk(10); select pg_temp.sv('t10', pg_temp.a(10), pg_temp.e(10));
update t_sn set s = s || '{"employment_type":null}' where k = 't10';
update public.employees set employment_type = 'field_employee' where id = pg_temp.e(10);
select is(pg_temp.try('t10', pg_temp.a(901), pg_temp.a(10), pg_temp.e(10)), 'changed/employment_type', 'null to populated: a snapshot with employment_type JSON null, then the column populated: changed/employment_type');
select pg_temp.acct(11); select pg_temp.mk(11); select pg_temp.sv('t11', pg_temp.a(11), pg_temp.e(11));
update public.employees set employment_type = 'field_employee' where id = pg_temp.e(11);
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(11), pg_temp.e(11), 'primary', array['guard'], '{}', (select s from t_sn where k = 't11'))) ->> 'status', 'ok', 'an absent optional key is not compared');

-- 11 mixed writers: after a link, an HR-style update adding the account to another employee is refused by the one-holder trigger
select pg_temp.acct(12); select pg_temp.mk(12); select pg_temp.mk(121); select pg_temp.sv('t12', pg_temp.a(12), pg_temp.e(12));
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(12), pg_temp.e(12), 'primary', array['guard'], '{}', (select s from t_sn where k = 't12'))) ->> 'status', 'ok', 'fixture: account linked to employee 12');
select throws_ok($$ update public.employees set linked_user_ids = array[pg_temp.a(12)] where id = pg_temp.e(121) $$, 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'HR-style direct update after a link: adding the account to another employee is refused (trigger)');
-- RPC move, then HR-style update: after the account moved to B, adding it to A is refused
select pg_temp.sv('t13', pg_temp.a(12), pg_temp.e(121));
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(12), pg_temp.e(121), 'primary', array['guard'], '{}', (select s from t_sn where k = 't13'))) ->> 'status', 'ok', 'fixture: the account moved from employee 12 to 121');
select throws_ok($$ update public.employees set linked_user_ids = array[pg_temp.a(12)] where id = pg_temp.e(12) $$, 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'RPC move then HR-style update: after the move to B, adding the account back to A is refused');

-- ===== deny: actor (every one asserts the state is unchanged) ================================================================
select pg_temp.acct(21); select pg_temp.mk(21); select pg_temp.sv('d1', pg_temp.a(21), pg_temp.e(21));
update public.profiles set roles = array['guard', 'admin'] where id = pg_temp.a(21);
select is(pg_temp.try('d1', pg_temp.a(902), pg_temp.a(21), pg_temp.e(21)), 'forbidden/', 'regular admin actor, target promoted to admin after the gate: forbidden');
select pg_temp.acct(22); select pg_temp.mk(22); select pg_temp.sv('d2', pg_temp.a(22), pg_temp.e(22));
update public.profiles set status = 'inactive' where id = pg_temp.a(903);
select is(pg_temp.try('d2', pg_temp.a(903), pg_temp.a(22), pg_temp.e(22)), 'forbidden/', 'actor deactivated after the gate: forbidden');
select pg_temp.acct(23); select pg_temp.mk(23); select pg_temp.sv('d3', pg_temp.a(23), pg_temp.e(23));
update public.profiles set roles = array['guard'] where id = pg_temp.a(904);
select is(pg_temp.try('d3', pg_temp.a(904), pg_temp.a(23), pg_temp.e(23)), 'forbidden/', 'actor demoted out of the admin tier after the gate: forbidden');
select pg_temp.acct(24); select pg_temp.mk(24); select pg_temp.sv('d4', pg_temp.a(24), pg_temp.e(24));
select is(pg_temp.try('d4', 'c1c1c1c1-0000-4000-8000-00000000dead', pg_temp.a(24), pg_temp.e(24)), 'forbidden/', 'actor id unknown: forbidden');
select pg_temp.acct(25); select pg_temp.mk(25); select pg_temp.sv('d5', pg_temp.a(25), pg_temp.e(25));
update public.profiles set roles = array['guard', 'admin'] where id = pg_temp.a(25);
select is(pg_temp.try('d5', pg_temp.a(951), pg_temp.a(25), pg_temp.e(25)), 'changed/profile_roles', 'super admin actor, target promoted after the gate: changed/profile_roles');

-- ===== deny: snapshot ==========================================================================================================
select pg_temp.acct(26, 'active', array['guard', 'admin', 'super_admin']); select pg_temp.mk(26); select pg_temp.sv('d6', pg_temp.a(26), pg_temp.e(26));
update public.profiles set roles = array['guard', 'admin'] where id = pg_temp.a(26);
select is(pg_temp.try('d6', pg_temp.a(951), pg_temp.a(26), pg_temp.e(26), 'primary', array['guard', 'admin', 'super_admin']), 'changed/profile_roles', 'profile roles changed since the read (super_admin revoked): changed/profile_roles');
select is((select roles from public.profiles where id = pg_temp.a(26)), array['guard', 'admin'], 'and the revoked role is NOT re-granted');
select pg_temp.acct(27); select pg_temp.mk(27); select pg_temp.sv('d7', pg_temp.a(27), pg_temp.e(27));
update public.profiles set status = 'active' where id = pg_temp.a(27);
select is(pg_temp.try('d7', pg_temp.a(901), pg_temp.a(27), pg_temp.e(27)), 'changed/profile_status', 'profile status changed: changed/profile_status');
select pg_temp.acct(28); select pg_temp.mk(28); select pg_temp.sv('d8', pg_temp.a(28), pg_temp.e(28));
update public.employees set status = 'dismissed' where id = pg_temp.e(28);
select is(pg_temp.try('d8', pg_temp.a(901), pg_temp.a(28), pg_temp.e(28)), 'inactive/employee_status', 'employee dismissed after the read: inactive (detail employee_status)');
select pg_temp.acct(29); select pg_temp.mk(29); select pg_temp.sv('d9', pg_temp.a(29), pg_temp.e(29));
update public.employees set status = 'suspended' where id = pg_temp.e(29);
select is(pg_temp.try('d9', pg_temp.a(901), pg_temp.a(29), pg_temp.e(29)), 'changed/employee_status', 'employee status changed to another non-terminal status: changed/employee_status');
select pg_temp.acct(30); select pg_temp.acct(300, 'active'); select pg_temp.mk(30); select pg_temp.sv('d10', pg_temp.a(30), pg_temp.e(30));
update public.employees set user_id = pg_temp.a(300) where id = pg_temp.e(30);
select is(pg_temp.try('d10', pg_temp.a(901), pg_temp.a(30), pg_temp.e(30)), 'changed/user_id', 'primary slot taken after the read: changed/user_id');
select pg_temp.acct(31); select pg_temp.acct(301, 'active'); select pg_temp.mk(310); select pg_temp.sv('d11', pg_temp.a(31), pg_temp.e(310));
update public.employees set linked_user_ids = array[pg_temp.a(301)] where id = pg_temp.e(310);
select is(pg_temp.try('d11', pg_temp.a(901), pg_temp.a(31), pg_temp.e(310)), 'changed/linked_user_ids', 'alias set changed: changed/linked_user_ids');
select pg_temp.acct(32); select pg_temp.acct(302, 'active'); select pg_temp.mk(320, 'guard', 'on_duty', null, pg_temp.a(302)); select pg_temp.sv('d12', pg_temp.a(32), pg_temp.e(320));
select is(pg_temp.try('d12', pg_temp.a(901), pg_temp.a(32), pg_temp.e(320), 'primary'), 'changed/slot', 'p_slot primary but the locked row has a primary: changed/slot');
select pg_temp.acct(33); select pg_temp.mk(330, 'guard', 'on_duty', 'Security Guard'); select pg_temp.sv('d13', pg_temp.a(33), pg_temp.e(330));
update public.employees set position = 'Safety Marshal' where id = pg_temp.e(330);
select is(pg_temp.try('d13', pg_temp.a(901), pg_temp.a(33), pg_temp.e(330)), 'changed/position', 'position edited after the read: changed/position');
select pg_temp.acct(34); select pg_temp.mk(34); select pg_temp.sv('d14', pg_temp.a(34), pg_temp.e(34));
update public.employees set employee_type = 'sa' where id = pg_temp.e(34);
select is(pg_temp.try('d14', pg_temp.a(901), pg_temp.a(34), pg_temp.e(34)), 'changed/employee_type', 'employee reclassified after the read: changed/employee_type');
select pg_temp.acct(35); select pg_temp.mk(35); update public.employees set guard_code = 'PGT-LK-35A' where id = pg_temp.e(35); select pg_temp.sv('d15', pg_temp.a(35), pg_temp.e(35));
update public.employees set guard_code = 'PGT-LK-35B' where id = pg_temp.e(35);
select is(pg_temp.try('d15', pg_temp.a(901), pg_temp.a(35), pg_temp.e(35)), 'changed/guard_code', 'guard code reissued to another value after the lookup, everything else unchanged: changed/guard_code');
select pg_temp.acct(36); select pg_temp.mk(36); select pg_temp.sv('d16', pg_temp.a(36), pg_temp.e(36));
update t_sn set s = s || '{"full_name":"Somebody Else"}' where k = 'd16';
select is(pg_temp.try('d16', pg_temp.a(901), pg_temp.a(36), pg_temp.e(36)), 'changed/full_name', 'optional full_name, when sent, is compared');
select pg_temp.acct(37); select pg_temp.mk(37); select pg_temp.sv('d17', pg_temp.a(37), pg_temp.e(37));
update t_sn set s = s || '{"employment_type":"office_employee"}' where k = 'd17';
select is(pg_temp.try('d17', pg_temp.a(901), pg_temp.a(37), pg_temp.e(37)), 'changed/employment_type', 'optional employment_type, when sent, is compared');
-- holders, with an ALREADY-ACTIVE profile and unchanged final roles so the holders check is the one that fires
select pg_temp.acct(38, 'active'); select pg_temp.mk(38); select pg_temp.mk(380); select pg_temp.sv('d18', pg_temp.a(38), pg_temp.e(38));
update public.employees set user_id = pg_temp.a(38) where id = pg_temp.e(380);
select is(pg_temp.try('d18', pg_temp.a(901), pg_temp.a(38), pg_temp.e(38), 'primary', array['guard']), 'changed/holders', 'account newly held by a third employee after the read: changed/holders');
select pg_temp.acct(39); select pg_temp.mk(39, 'guard', 'on_duty', null, null, array[pg_temp.a(39)]); select pg_temp.sv('d19', pg_temp.a(39), pg_temp.e(39));
select is(pg_temp.try('d19', pg_temp.a(901), pg_temp.a(39), pg_temp.e(39), 'alias', array['supervisor']), 'already_linked/', 'already linked as alias on the target: already_linked, profile status and roles NOT touched');
select pg_temp.acct(40); select pg_temp.mk(40); select pg_temp.sv('d20', pg_temp.a(40), pg_temp.e(40));
select pg_temp.acct(400); delete from public.profiles where id = pg_temp.a(400);
select is(pg_temp.try('d20', pg_temp.a(901), pg_temp.a(400), pg_temp.e(40)), 'not_found/profile', 'no profile row: not_found/profile');
select is(pg_temp.try('d20', pg_temp.a(901), pg_temp.a(40), 'c2c2c2c2-0000-4000-8000-00000000dead'), 'not_found/employee', 'unknown employee: not_found/employee');

-- ===== R1-B3: the built-in System actor (inactive, unlinked, seeded) is never a link target ============================================
select pg_temp.mk(91); select pg_temp.sv('sys', '00000000-0000-0000-0000-0000000005a5'::uuid, pg_temp.e(91));
select is(pg_temp.try('sys', pg_temp.a(901), '00000000-0000-0000-0000-0000000005A5'::uuid, pg_temp.e(91)), 'forbidden/', 'the System actor id (any spelling) as the account: forbidden, state unchanged');
select is((select status from public.profiles where id = '00000000-0000-0000-0000-0000000005a5'::uuid), 'inactive', 'the System profile is still inactive');

-- ===== R1-B8: an alias array holding a legacy NULL element ====================================================================
-- the app drops NULL (it means "no account") before building p_expect; the locked comparison must ignore the stored NULL too
select pg_temp.acct(92); select pg_temp.acct(920, 'active'); select pg_temp.mk(92, 'guard', 'on_duty', null, pg_temp.a(920), array[null]::uuid[]);
select pg_temp.sv('t92', pg_temp.a(92), pg_temp.e(92));
update t_sn set s = jsonb_set(s, '{linked_user_ids}', '[]'::jsonb) where k = 't92';
select is((pg_temp.lk(pg_temp.a(901), pg_temp.a(92), pg_temp.e(92), 'alias', array['guard'], '{}', (select s from t_sn where k = 't92'))) ->> 'status', 'ok',
          'a stored NULL alias element with the NULL dropped from p_expect: ok, not a permanent changed/linked_user_ids');
select is((select linked_user_ids @> array[pg_temp.a(92)] from public.employees where id = pg_temp.e(92)), true, 'and the account was appended as an alias');

-- ===== deny: fail-closed JSON (22023) ==========================================================================================
create temp table t_st(v text);
insert into t_st select pg_temp.state();
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '[]', (select s from t_sn where k = 'd20')) $$, '22023', 'link_patch_invalid', 'p_patch an array: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{"first_name":5}', (select s from t_sn where k = 'd20')) $$, '22023', 'link_patch_invalid', 'p_patch a number value: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{"nickname":"x"}', (select s from t_sn where k = 'd20')) $$, '22023', 'link_patch_invalid', 'p_patch an unknown key: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{"status":"on_duty"}', (select s from t_sn where k = 'd20')) $$, '22023', 'link_patch_invalid', 'p_patch with a status key: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{"employee_type":"sa"}', (select s from t_sn where k = 'd20')) $$, '22023', 'link_patch_invalid', 'p_patch with an employee_type key: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{"user_id":"c1c1c1c1-0000-4000-8000-000000000001"}', (select s from t_sn where k = 'd20')) $$, '22023', 'link_patch_invalid', 'p_patch with a user_id key: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{}', (select s - 'guard_code' from t_sn where k = 'd20')) $$, '22023', 'link_expect_invalid', 'p_expect missing a required key: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{}', (select s || '{"profile_roles":"guard"}' from t_sn where k = 'd20')) $$, '22023', 'link_expect_invalid', 'p_expect profile_roles not an array: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'primary', array['guard'], '{}', (select s || '{"holder_ids":["nope"]}' from t_sn where k = 'd20')) $$, '22023', 'link_expect_invalid', 'p_expect holder_ids containing a non-uuid: 22023');
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(40), pg_temp.e(40), 'neither', array['guard'], '{}', (select s from t_sn where k = 'd20')) $$, '22023', 'link_slot_invalid', 'p_slot neither primary nor alias: 22023');
select is(pg_temp.state(), (select v from t_st), 'each malformed call left the state unchanged');

-- ===== a failing profile write rolls back the employee moves ===================================================================
select pg_temp.acct(41, 'active'); select pg_temp.mk(71); select pg_temp.mk(711, 'guard', 'on_duty', null, pg_temp.a(41)); select pg_temp.sv('r1', pg_temp.a(41), pg_temp.e(71));
create function pg_temp.boom() returns trigger language plpgsql as $f$ begin raise exception 'pgtap boom'; end $f$;
create trigger zz_pgtap_boom before update on public.profiles for each row execute function pg_temp.boom();
delete from t_st;
insert into t_st select pg_temp.state();
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(41), pg_temp.e(71), 'primary', array['guard'], '{}', (select s from t_sn where k = 'r1')) $$, 'P0001', 'pgtap boom',
                 'a failing profile write raises');
drop trigger zz_pgtap_boom on public.profiles;
select is(pg_temp.state(), (select v from t_st), 'and the employee clearing/claiming writes rolled back with it (state equals before)');

-- ===== grants ================================================================================================================
select is((select prosecdef from pg_proc where oid = 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)'::regprocedure), true, 'link_account_to_employee is SECURITY DEFINER');
select ok((select proconfig from pg_proc where oid = 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)'::regprocedure) @> array['search_path=public, pg_temp'], 'search_path is pinned to public, pg_temp');
select is(has_function_privilege('service_role', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE'), true, 'service_role may execute');
select is(has_function_privilege('authenticated', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE'), false, 'authenticated may not execute');
select is(has_function_privilege('anon', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE'), false, 'anon may not execute');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)'::regprocedure and a.grantee = 0), 0, 'no PUBLIC grant is left on the function');
set local role authenticated;
select throws_ok($$ select public.link_account_to_employee(null, null, null, 'primary', '{}', '{}', '{}') $$, '42501', null, 'authenticated is refused (42501)');
set local role anon;
select throws_ok($$ select public.link_account_to_employee(null, null, null, 'primary', '{}', '{}', '{}') $$, '42501', null, 'anon is refused (42501)');
reset role;

-- ===== PR #2657 R1-B1 (#2655): optional p_expect.profile_form_submitted_at, compared under the profile lock ============================
select pg_temp.acct(801); select pg_temp.mk(801);
select pg_temp.acct(802); select pg_temp.mk(802);
select pg_temp.acct(803); select pg_temp.mk(803);
update public.profiles set profile_form_submitted_at = '2026-11-01T00:00:00Z' where id in (pg_temp.a(801), pg_temp.a(802), pg_temp.a(803));
insert into t_sn select 'b1a', pg_temp.snap(pg_temp.a(801), pg_temp.e(801)) || jsonb_build_object('profile_form_submitted_at', '2026-11-01T00:00:00Z');
insert into t_sn select 'b1b', pg_temp.snap(pg_temp.a(802), pg_temp.e(802)) || jsonb_build_object('profile_form_submitted_at', '2026-11-01T00:00:00Z');
select pg_temp.sv('b1c', pg_temp.a(803), pg_temp.e(803));
select is(pg_temp.lk(pg_temp.a(951), pg_temp.a(801), pg_temp.e(801), 'primary', array['guard'], '{}', (select s from t_sn where k = 'b1a')) ->> 'status', 'ok', 'a matching profile_form_submitted_at links');
update public.profiles set profile_form_submitted_at = '2026-11-02T00:00:00Z' where id = pg_temp.a(802);
select is(pg_temp.try('b1b', pg_temp.a(951), pg_temp.a(802), pg_temp.e(802)), 'changed/profile_form_submitted_at', 'a different stamp (details corrected since the admin looked): changed, nothing written');
select is(pg_temp.lk(pg_temp.a(951), pg_temp.a(803), pg_temp.e(803), 'primary', array['guard'], '{}', (select s from t_sn where k = 'b1c')) ->> 'status', 'ok', 'the key absent: still links (older callers)');

-- ===== optional contact-number REPLACE (20270201123000; K lock 20270206100000): p_patch.replace_contact_number + p_expect.contact_number (the number the admin saw) =====
select pg_temp.acct(811); select pg_temp.mk(811);
select pg_temp.acct(812); select pg_temp.mk(812);
select pg_temp.acct(813); select pg_temp.mk(813);
select pg_temp.acct(814); select pg_temp.mk(814);
select pg_temp.acct(815); select pg_temp.mk(815);
update public.employees set contact_number = '09000010001' where id = pg_temp.e(811);
update public.employees set contact_number = '09000010003' where id = pg_temp.e(812);
update public.employees set contact_number = '09000010005' where id = pg_temp.e(813);
update public.employees set contact_number = '09000010007' where id = pg_temp.e(815);
insert into t_sn select 'c1', pg_temp.snap(pg_temp.a(811), pg_temp.e(811)) || '{"contact_number":"09000010001"}'::jsonb;
insert into t_sn select 'c2', pg_temp.snap(pg_temp.a(812), pg_temp.e(812)) || '{"contact_number":"09000010003"}'::jsonb;
insert into t_sn select 'c3', pg_temp.snap(pg_temp.a(813), pg_temp.e(813)) || '{"contact_number":"09000010005"}'::jsonb;
select pg_temp.sv('c4', pg_temp.a(814), pg_temp.e(814));
select pg_temp.sv('c5', pg_temp.a(815), pg_temp.e(815));
-- allow: flag + the number the admin saw => replaced (trimmed), in the link's own transaction
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(811), pg_temp.e(811), 'primary', array['guard'], '{"replace_contact_number":"  09000020002 "}'::jsonb, (select s from t_sn where k = 'c1')) ->> 'status',
          'ok', 'replace: the flag with the number the admin saw links');
select is((select contact_number from public.employees where id = pg_temp.e(811)), '09000020002', 'replace: the typed number REPLACES the one on file (trimmed, stored as typed)');
-- #3476: the replace holds the shared edit-right key K (the key a restriction writer takes exclusively; cross-session proof: sql-arms arms 11 / 12).
-- catches: the K lock dropped from the replace path, which re-opens the pending-restriction race (R4-B1 of #3469)
select ok(exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.mode = 'ShareLock'
                   and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('website_leads_edit_right', 0)),
          'replace: the link holds the shared edit-right key K until its transaction ends');
select is((select changes -> 'contact_number' from public.employee_edit_history where employee_id = pg_temp.e(811) and changes ? 'contact_number' order by id desc limit 1),
          '{"old":"09000010001","new":"09000020002"}'::jsonb, 'replace: employee_edit_history keeps the old number {old,new}');
select is((select actor_id from public.employee_edit_history where employee_id = pg_temp.e(811) and changes ? 'contact_number' order by id desc limit 1), pg_temp.a(901),
          'replace: the history row names the linking admin as actor');
-- 20270217100000: a stored replace is a contact confirmation the roster import keeps. Catches: the replace storing a number while the import has no record of it (the number is put back by the next import).
select is((select count(*)::int from public.employee_contact_confirmations where employee_id = pg_temp.e(811) and contact_number = '09000020002' and source = 'account_link' and confirmed_by = pg_temp.a(901)), 1,
          'replace: one confirmation row with the stored (trimmed) number, the linking admin and source account_link');
-- deny: no flag => an occupied number is untouched (a patch contact_number only fills blanks), the link itself still works
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(812), pg_temp.e(812), 'primary', array['guard'], '{"contact_number":"09000020004"}'::jsonb, (select s from t_sn where k = 'c2')) ->> 'status',
          'ok', 'no flag: the link still succeeds');
select is((select contact_number from public.employees where id = pg_temp.e(812)), '09000010003', 'no flag: the number on file is untouched');
select is((select count(*)::int from public.employee_contact_confirmations where employee_id = pg_temp.e(812)), 0,
          'no flag: no confirmation row (a link that stored nothing must not protect the number on file; catches an insert outside the replace guard)');
-- deny: the number on file changed after the admin looked => the whole link is refused, nothing written
update public.employees set contact_number = '09000010099' where id = pg_temp.e(813);
select is(pg_temp.try('c3', pg_temp.a(901), pg_temp.a(813), pg_temp.e(813), 'primary', array['guard'], '{"replace_contact_number":"09000020008"}'::jsonb),
          'changed/contact_number', 'stale number: changed, nothing written (state unchanged)');
-- deny: a replace without the seen number is malformed (fail closed)
select throws_ok($$ select pg_temp.lk(pg_temp.a(901), pg_temp.a(815), pg_temp.e(815), 'primary', array['guard'], '{"replace_contact_number":"09000020009"}'::jsonb, (select s from t_sn where k = 'c5')) $$,
                 '22023', 'link_expect_invalid', 'replace without p_expect.contact_number: refused (22023)');
-- unchanged behaviour: a blank number on file is still filled by the plain patch
-- two statements: a subquery in the linking statement reads that statement's snapshot, not the link's write
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(814), pg_temp.e(814), 'primary', array['guard'], '{"contact_number":"09000020006"}'::jsonb, (select s from t_sn where k = 'c4')) ->> 'status',
          'ok', 'blank number on file: the plain-patch link succeeds');
select is((select contact_number from public.employees where id = pg_temp.e(814)), '09000020006', 'blank number on file: still filled from the plain patch');

-- R1-B4: a stored number ending in a tab. The app sends the stored value untrimmed; both sides must btrim the SAME string (the app's JS trim would
-- strip the tab, one-argument btrim does not) so an unchanged number is never reported as changed.
select pg_temp.acct(816); select pg_temp.mk(816);
update public.employees set contact_number = E'09000010011\t' where id = pg_temp.e(816);
insert into t_sn select 'c6', pg_temp.snap(pg_temp.a(816), pg_temp.e(816)) || jsonb_build_object('contact_number', E'09000010011\t');
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(816), pg_temp.e(816), 'primary', array['guard'], '{"replace_contact_number":"09000020012"}'::jsonb, (select s from t_sn where k = 'c6')) ->> 'status',
          'ok', 'replace over a number ending in a tab: the stored value as read matches under the lock');
select is((select contact_number from public.employees where id = pg_temp.e(816)), '09000020012', 'replace over a number ending in a tab: replaced');

-- R1-B2: the offer was shown and the box left UNticked (no replace key; the seen number is still sent). A number that went blank meanwhile must
-- refuse the link, not be blank-filled with the declined one; an unchanged number links and stays.
select pg_temp.acct(817); select pg_temp.mk(817);
update public.employees set contact_number = '09000010013' where id = pg_temp.e(817);
update public.profiles set contact_number = '09000020014' where id = pg_temp.a(817);
insert into t_sn select 'c7', pg_temp.snap(pg_temp.a(817), pg_temp.e(817)) || '{"contact_number":"09000010013","profile_contact_number":"09000020014"}'::jsonb;
update public.employees set contact_number = null where id = pg_temp.e(817);
select is(pg_temp.try('c7', pg_temp.a(901), pg_temp.a(817), pg_temp.e(817), 'primary', array['guard'], '{"contact_number":"09000020014"}'::jsonb),
          'changed/contact_number', 'unticked offer, number now blank: changed, the declined number is not filled in (state unchanged)');
update public.employees set contact_number = '09000010013' where id = pg_temp.e(817);
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(817), pg_temp.e(817), 'primary', array['guard'], '{"contact_number":"09000020014"}'::jsonb, (select s from t_sn where k = 'c7')) ->> 'status',
          'ok', 'unticked offer, number unchanged: the link succeeds');
select is((select contact_number from public.employees where id = pg_temp.e(817)), '09000010013', 'unticked offer: the number on file is kept');

-- R1-B3: an admin edited the account's own number after the preview (profile_form_submitted_at unmoved): the number the admin saw is the one the
-- database step must find on the profile, else nothing is written.
select pg_temp.acct(818); select pg_temp.mk(818);
update public.employees set contact_number = '09000010015' where id = pg_temp.e(818);
update public.profiles set contact_number = '09000020016' where id = pg_temp.a(818);
insert into t_sn select 'c8', pg_temp.snap(pg_temp.a(818), pg_temp.e(818)) || '{"contact_number":"09000010015","profile_contact_number":"09000020016"}'::jsonb;
update public.profiles set contact_number = '09000020017' where id = pg_temp.a(818);
select is(pg_temp.try('c8', pg_temp.a(901), pg_temp.a(818), pg_temp.e(818), 'primary', array['guard'], '{"replace_contact_number":"09000020016"}'::jsonb),
          'changed/profile_contact_number', 'account number edited after the preview: changed, nothing written (state unchanged)');
update public.profiles set contact_number = '09000020016' where id = pg_temp.a(818);
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(818), pg_temp.e(818), 'primary', array['guard'], '{"replace_contact_number":"09000020016"}'::jsonb, (select s from t_sn where k = 'c8')) ->> 'status',
          'ok', 'account number as the admin saw it: the replace links');
select is((select contact_number from public.employees where id = pg_temp.e(818)), '09000020016', 'account number as seen: replaced with exactly that number');

-- R2-B1: the actor lost (or never had) Human Resources edit between the app's check and the RPC: the replace is refused under the actor's lock,
-- nothing written. Deny: no classification, and a classification restricted to read-only on human-resources. Allow: super admin (bypass) and hr (901, above).
select pg_temp.acct(819); select pg_temp.mk(819);
select pg_temp.acct(820); select pg_temp.mk(820);
select pg_temp.acct(821); select pg_temp.mk(821);
select pg_temp.acct(822); select pg_temp.mk(822);
update public.employees set contact_number = '09000010021' where id = pg_temp.e(819);
update public.employees set contact_number = '09000010023' where id = pg_temp.e(820);
update public.employees set contact_number = '09000010025' where id = pg_temp.e(821);
update public.employees set contact_number = '09000010027' where id = pg_temp.e(822);
insert into t_sn select 'c9',  pg_temp.snap(pg_temp.a(819), pg_temp.e(819)) || '{"contact_number":"09000010021"}'::jsonb;
insert into t_sn select 'c10', pg_temp.snap(pg_temp.a(820), pg_temp.e(820)) || '{"contact_number":"09000010023"}'::jsonb;
insert into t_sn select 'c11', pg_temp.snap(pg_temp.a(821), pg_temp.e(821)) || '{"contact_number":"09000010025"}'::jsonb;
insert into t_sn select 'c12', pg_temp.snap(pg_temp.a(822), pg_temp.e(822)) || '{"contact_number":"09000010027"}'::jsonb;
select is(pg_temp.try('c9', pg_temp.a(906), pg_temp.a(819), pg_temp.e(819), 'primary', array['guard'], '{"replace_contact_number":"09000020022"}'::jsonb),
          'forbidden/contact_number', 'replace by an admin with no classification: forbidden, nothing written (state unchanged)');
select is(pg_temp.try('c10', pg_temp.a(907), pg_temp.a(820), pg_temp.e(820), 'primary', array['guard'], '{"replace_contact_number":"09000020024"}'::jsonb),
          'forbidden/contact_number', 'replace by an admin read-only on human-resources: forbidden, nothing written (state unchanged)');
select is((select count(*)::int from public.employee_contact_confirmations where employee_id in (pg_temp.e(819), pg_temp.e(820))), 0,
          'refused replaces (no classification / read-only on human-resources): no confirmation row');
select is(pg_temp.lk(pg_temp.a(951), pg_temp.a(821), pg_temp.e(821), 'primary', array['guard'], '{"replace_contact_number":"09000020026"}'::jsonb, (select s from t_sn where k = 'c11')) ->> 'status',
          'ok', 'replace by a super admin: links');
select is((select contact_number from public.employees where id = pg_temp.e(821)), '09000020026', 'replace by a super admin: replaced');
select is((select count(*)::int from public.employee_contact_confirmations where employee_id = pg_temp.e(821) and contact_number = '09000020026'), 1, 'replace by a super admin: one confirmation row');
-- the same actor without the replace key still links (blank-fill unchanged; only the replace needs HR edit)
select is(pg_temp.lk(pg_temp.a(907), pg_temp.a(822), pg_temp.e(822), 'primary', array['guard'], '{}'::jsonb, (select s from t_sn where k = 'c12')) ->> 'status',
          'ok', 'read-only on human-resources, no replace: the link still succeeds');
select is((select contact_number from public.employees where id = pg_temp.e(822)), '09000010027', 'read-only on human-resources, no replace: the number on file is untouched');
select is((select count(*)::int from public.employee_contact_confirmations where employee_id = pg_temp.e(822)), 0, 'read-only on human-resources, no replace: no confirmation row');

-- R1-B1 (20270324100000): the version the admin saw (links_version) is re-checked under the employee lock. An e-mail-only edit moves no
-- other value the snapshot carries, so without this arm a stale confirmation would still link.
select pg_temp.acct(830); select pg_temp.mk(830);
insert into t_sn select 'v1', pg_temp.snap(pg_temp.a(830), pg_temp.e(830)) || jsonb_build_object('links_version', links_version) from public.employees where id = pg_temp.e(830);
update public.employees set email = 'pgtap-lk-edited-830@pgtap.invalid' where id = pg_temp.e(830);
select is(pg_temp.try('v1', pg_temp.a(901), pg_temp.a(830), pg_temp.e(830)), 'changed/links_version',
          'an e-mail edit since the admin looked: changed, nothing written (state unchanged)');
insert into t_sn select 'v2', pg_temp.snap(pg_temp.a(830), pg_temp.e(830)) || jsonb_build_object('links_version', links_version) from public.employees where id = pg_temp.e(830);
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(830), pg_temp.e(830), 'primary', array['guard'], '{}', (select s from t_sn where k = 'v2')) ->> 'status',
          'ok', 'the version as it is now: links');
-- no key (app code from before it was sent): unchanged behaviour
select pg_temp.acct(831); select pg_temp.mk(831); select pg_temp.sv('v3', pg_temp.a(831), pg_temp.e(831));
update public.employees set email = 'pgtap-lk-edited-831@pgtap.invalid' where id = pg_temp.e(831);
select is(pg_temp.lk(pg_temp.a(901), pg_temp.a(831), pg_temp.e(831), 'primary', array['guard'], '{}', (select s from t_sn where k = 'v3')) ->> 'status',
          'ok', 'no links_version key: an e-mail edit since does not refuse the link');

select * from finish();
rollback;
