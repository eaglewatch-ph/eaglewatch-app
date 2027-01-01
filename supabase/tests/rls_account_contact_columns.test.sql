-- Column grants of public.profiles and public.mcdo_stores, the store read rule and ci_assignable_users() (migration
-- account_and_store_contact_columns), executed as the REAL session roles (`set local role` + request.jwt.claims).
-- Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Logins share one database role, so a column is open to all of them or to none; the ROWS differ by account. Both are asserted.
-- pg_temp.answers(table, mode) = the columns that answer, in table order, each tried alone:
--   mode select = in the select list · where = as a filter · order = in ORDER BY. A refusal other than 42501 is printed with its code.
-- Users: 1 super_admin · 2 department_manager · 3 admin · 4 INACTIVE admin (1 and 2 also hold admin: profiles_elevated_implies_admin)
--        5 supervisor · 6 guard · 7 SA · 8 PENDING, no role · 9 active admin without a name · 10 SA with first and last name only
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('57ac0000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.s() returns uuid language sql immutable as $$ select '57ac0000-0000-4000-8000-0000000c0001'::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.answers(p_table text, p_mode text) returns text language plpgsql as $$
declare
  v_cols text[] := case p_table
    when 'profiles' then array['id','email','full_name','roles','status','created_at','guard_code_input','first_name','middle_name','last_name',
      'suffix','contact_number','profile_form_submitted_at','last_accessibility_at','admin_classifications','last_seen_at',
      'manager_classifications','office_staff_claim']
    else array['id','store_code','store_name','region','pc','om_name','om_phone','om_email','oc_name','oc_phone','oc_email','rgm_name',
      'rgm_contact','rgm_email','source_quarter','last_imported_at','manually_edited','edited_by','edited_at','detachment_id','created_at',
      'updated_at','agency','closed_at'] end;
  v_out text[] := '{}';
  c text;
begin
  foreach c in array v_cols loop
    begin
      execute format(case p_mode
        when 'select' then 'select %1$I from public.%2$I limit 1'
        when 'where'  then 'select id from public.%2$I where %1$I is not null limit 1'
        else               'select id from public.%2$I order by %1$I limit 1' end, c, p_table);
      v_out := v_out || c;
    exception when insufficient_privilege then null;
              when others then v_out := v_out || (c || '!' || sqlstate);
    end;
  end loop;
  return array_to_string(v_out, ' ');
end $$;
create function pg_temp.answers_as(n int, p_table text, p_mode text) returns text language plpgsql as $$
begin perform pg_temp.act(n); return pg_temp.answers(p_table, p_mode); end $$;
create function pg_temp.open_profiles() returns text language sql immutable as $$ select
  'id full_name roles status first_name middle_name last_name suffix profile_form_submitted_at last_accessibility_at admin_classifications manager_classifications'::text $$;
create function pg_temp.open_stores() returns text language sql immutable as $$ select
  'id store_code store_name region pc om_name oc_name rgm_name source_quarter last_imported_at manually_edited edited_by edited_at detachment_id created_at updated_at agency closed_at'::text $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(i), 'pgtap-acc-' || i || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 10) i;
update public.profiles p set roles = v.roles, status = v.status, full_name = v.nm
  from (values (1, array['super_admin','admin'], 'active', 'Pgtap Super'), (2, array['department_manager','admin'], 'active', 'Pgtap Manager'),
               (3, array['admin'], 'active', 'Pgtap Admin'), (4, array['admin'], 'inactive', 'Pgtap Left'),
               (5, array['supervisor'], 'active', 'Pgtap Supervisor'), (6, array['guard'], 'active', 'Pgtap Guard'),
               (7, array['sa'], 'active', 'Pgtap Assistant'), (8, array[]::text[], 'pending', null), (9, array['admin'], 'active', null), (10, array['sa'], 'active', null)
       ) v(n, roles, status, nm)
 where p.id = pg_temp.u(v.n);
update public.profiles set first_name = 'Parts', last_name = 'Pgtap' where id = pg_temp.u(10);
insert into public.mcdo_stores (id, store_code, store_name, om_name, om_phone, om_email, oc_name, oc_phone, oc_email, rgm_name, rgm_contact, rgm_email)
values (pg_temp.s(), 'PGTAP-ACC', 'pgTAP Store', 'pgTAP OM', '0900 000 0001', 'om@pgtap.invalid', 'pgTAP OC', '0900 000 0002', 'oc@pgtap.invalid',
        'pgTAP RGM', '0900 000 0003', 'rgm@pgtap.invalid');

-- ===== every kind of login: exactly the open columns answer, in all three places a column can be named =====
set local role authenticated;
select is(pg_temp.answers_as(n, t, m), case t when 'profiles' then pg_temp.open_profiles() else pg_temp.open_stores() end,
         who || ': ' || t || ' columns that answer (' || m || ')')
  from (values (1, 'super_admin'), (3, 'admin'), (5, 'supervisor'), (6, 'guard'), (7, 'SA'), (8, 'pending account')) p(n, who),
       (values ('profiles'), ('mcdo_stores')) t(t), (values ('select'), ('where'), ('order')) m(m);

-- ===== rows: active accounts read the store list and other people's names; a pending account reads only its own row =====
select pg_temp.act(6);
select is((select store_name from public.mcdo_stores where id = pg_temp.s()), 'pgTAP Store', 'an active guard reads the store list');
select is((select full_name from public.profiles where id = pg_temp.u(3)), 'Pgtap Admin', 'an active guard reads another account''s name');
select pg_temp.act(4);
select is((select count(id)::int from public.mcdo_stores), 0, 'an INACTIVE admin reads no store');
select pg_temp.act(8);
select is((select count(id)::int from public.mcdo_stores), 0, 'a pending account reads no store');
select is((select array_agg(id) from public.profiles), array[pg_temp.u(8)], 'a pending account reads its own profile row and no other');

-- ===== writes, judged by the stored values =====
select ok(public.submit_profile_setup('PGTAP-ACC-8', 'New', '', 'Pgtap', '', '0900 000 0008') is not null, 'a pending account saves its sign-up answers');
select pg_temp.act(3);
update public.profiles set roles = array['guard', 'supervisor'] where id = pg_temp.u(6);
select pg_temp.act(5);
update public.profiles set full_name = 'pgTAP Changed' where id = pg_temp.u(5);
reset role;
select is((select concat_ws('/', guard_code_input, first_name, last_name, contact_number, (profile_form_submitted_at is not null)::text, office_staff_claim::text)
             from public.profiles where id = pg_temp.u(8)), 'PGTAP-ACC-8/New/Pgtap/0900 000 0008/true/false', '... and they are stored, stamp included');
select is((select array_agg(p.id order by p.id) from public.profiles p where p.id in (select pg_temp.u(i) from generate_series(1, 9) i)
             and p.roles @> array['guard', 'supervisor']), array[pg_temp.u(6)], 'an admin''s role change reaches exactly the intended account');
select is((select full_name from public.profiles where id = pg_temp.u(5)), 'Pgtap Supervisor', 'an ordinary login still cannot change its own row');

-- ===== the incident assignee list =====
set local role authenticated;
select pg_temp.act(5);
select is((select string_agg(right(id::text, 4)::int || '=' || name || '=' || role_tag, ', ' order by id) from public.ci_assignable_users()
            where id in (select pg_temp.u(i) from generate_series(1, 10) i)),
          '1=Pgtap Super=admin, 2=Pgtap Manager=admin, 3=Pgtap Admin=admin, 7=Pgtap Assistant=sa, 9=(unnamed)=admin, 10=Parts Pgtap=sa',
          'ci_assignable_users(): active admin tier and SAs with their tags; no inactive admin, supervisor, guard or pending account');
reset role;

-- ===== the server reads every column of both tables =====
set local role service_role;
select is((select email from public.profiles where id = pg_temp.u(6)), 'pgtap-acc-6@pgtap.invalid', 'the service role reads an account email');
select is((select concat_ws('/', om_phone, om_email, oc_phone, oc_email, rgm_contact, rgm_email) from public.mcdo_stores where id = pg_temp.s()),
          '0900 000 0001/om@pgtap.invalid/0900 000 0002/oc@pgtap.invalid/0900 000 0003/rgm@pgtap.invalid', 'the service role reads the store contacts');
select is(array_length(string_to_array(pg_temp.answers('profiles', 'select'), ' '), 1), 18, 'the service role reads every profiles column');
select is(array_length(string_to_array(pg_temp.answers('mcdo_stores', 'select'), ' '), 1), 24, 'the service role reads every mcdo_stores column');
reset role;

select * from finish();
rollback;
