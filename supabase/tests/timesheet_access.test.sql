-- EW #699 PR 1: who may do what on the timesheet (supabase/migrations/20270402100100_timesheet_reads.sql).
-- Synthetic data only (fixed UUIDs, made-up names); everything rolls back. Fixtures are written without triggers.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69902000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

set local session_replication_role = replica;
-- clients 1 and 2 have the page, 3 does not; stores 1 and 2 belong to client 1, store 3 to client 2, store 4 to client 3
insert into public.clients (id, name) select pg_temp.u(800 + n), 'pgTAP TA client ' || n from generate_series(1, 3) n;
insert into public.timesheet_clients (client_id) values (pg_temp.u(801)), (pg_temp.u(802));
insert into public.detachments (id, name, area, city, client_id)
select pg_temp.u(s), 'pgTAP TA store ' || s, 'NCR', 'Pgtap City', pg_temp.u(800 + c) from (values (1, 1), (2, 1), (3, 2), (4, 3)) v(s, c);
-- logins 1..15
insert into auth.users (id, email, aud, role) select pg_temp.u(900 + n), 'pgtap-ta-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 15) n;
insert into public.profiles (id, email, roles, status)
select pg_temp.u(900 + n), 'pgtap-ta-' || n || '@pgtap.invalid', r, st
  from (values (1, array['sa'], 'active'), (2, array['sa'], 'active'), (3, array['supervisor'], 'active'), (4, array['sa', 'supervisor'], 'active'),
               (5, array['sa'], 'active'), (6, array['sa'], 'active'), (7, array['admin', 'super_admin'], 'active'), (8, array['admin'], 'active'),
               (9, array['admin'], 'active'), (10, array['sa', 'admin'], 'active'), (11, array['sa'], 'inactive'), (12, array['sa'], 'active'),
               (13, array['sa'], 'active'), (14, array['sa'], 'active'), (15, array['supervisor'], 'active')) v(n, r, st)
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
update public.profiles set admin_classifications = array['manhour'] where id = pg_temp.u(908);
update public.profiles set admin_classifications = array['accounting'] where id in (pg_temp.u(909), pg_temp.u(910));
delete from public.admin_section_restrictions where section_key = 'reports-sa';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('manhour', 'reports-sa', 'write'), ('accounting', 'reports-sa', 'all');
-- one employee per login; 12 is a second login of employee 1; 13 has left
insert into public.employees (id, employee_type, full_name, user_id, status, linked_user_ids)
select pg_temp.u(100 + n), 'sa', 'TA Person ' || n, pg_temp.u(900 + n), case when n = 13 then 'resigned' else 'on_duty' end,
       case when n = 1 then array[pg_temp.u(912)] else '{}'::uuid[] end
  from generate_series(1, 15) n where n <> 12;
insert into public.detachment_supervisors (detachment_id, employee_id, position)
select pg_temp.u(s), pg_temp.u(100 + e), p
  from (values (1, 1, 'Security Assistant'), (2, 2, 'Security Assistant'), (1, 3, 'Supervisor'), (1, 4, 'Supervisor'), (1, 10, 'Security Assistant'),
               (1, 11, 'Security Assistant'), (1, 13, 'Security Assistant'), (4, 1, 'Security Assistant')) v(s, e, p);
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.u(105), pg_temp.u(801)), (pg_temp.u(106), pg_temp.u(802));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at)
values (pg_temp.u(2), pg_temp.u(114), '2026-12-14', '2026-12-20', null), (pg_temp.u(1), pg_temp.u(114), '2026-12-01', '2026-12-05', now()),
       (pg_temp.u(4), pg_temp.u(114), '2026-12-01', '2026-12-05', null), (pg_temp.u(2), pg_temp.u(115), '2026-12-01', '2026-12-05', null),
       (pg_temp.u(2), pg_temp.u(110), '2026-12-01', '2026-12-05', null);
set local session_replication_role = origin;

-- catches: somebody reads or settles the hours of a store that is not theirs (or an SA is locked out of their own)
create temp table cases (what text, actor int, store int, r text, w text);
insert into cases values
  ('own SA', 1, 1, 'sa', 'sa'), ('the same SA through a linked login', 12, 1, 'sa', 'sa'), ('another store''s SA', 2, 1, null, null),
  ('a supervisor on the store', 3, 1, null, null), ('sa + supervisor roles with a Supervisor position only', 4, 1, null, null),
  ('head SA of the client', 5, 1, 'head_sa', 'head_sa'), ('head SA of another client', 6, 1, null, null), ('super admin', 7, 1, 'office', 'office'),
  ('admin with write restricted', 8, 1, 'office', null), ('admin with all restricted', 9, 1, null, null),
  ('sa + admin with all restricted never falls back to sa', 10, 1, null, null), ('inactive profile', 11, 1, null, null), ('an SA who left', 13, 1, null, null),
  ('a client without the page: its own SA', 1, 4, null, null), ('a client without the page: super admin', 7, 4, null, null);
select is((select public.timesheet_level(pg_temp.u(900 + actor), pg_temp.u(store), false) from cases c where c.what = x.what), x.r, 'read level: ' || x.what) from cases x;
select is((select public.timesheet_level(pg_temp.u(900 + actor), pg_temp.u(store), true) from cases c where c.what = x.what), x.w, 'write level: ' || x.what) from cases x;

-- catches: a covering SA reads days outside the cover, or somebody without the right gets in through cover
select is(public.timesheet_cover_dates(pg_temp.u(914), pg_temp.u(2), '2026-12-01', '2026-12-15'), array['2026-12-14', '2026-12-15']::date[], 'only the days inside the window');
select is(public.timesheet_cover_dates(pg_temp.u(914), pg_temp.u(1), '2026-12-01', '2026-12-15'), '{}'::date[], 'a revoked cover gives nothing');
select is(public.timesheet_cover_dates(pg_temp.u(915), pg_temp.u(2), '2026-12-01', '2026-12-15'), '{}'::date[], 'a covering supervisor gets nothing');
select is(public.timesheet_cover_dates(pg_temp.u(914), pg_temp.u(4), '2026-12-01', '2026-12-15'), '{}'::date[], 'a valid cover at a client without the page gives nothing');
select is(public.timesheet_cover_dates(pg_temp.u(910), pg_temp.u(2), '2026-12-01', '2026-12-15'), '{}'::date[], 'an SA who is admin tier with the section closed gets nothing from cover');

-- catches: somebody settles their own hours
select ok(public.timesheet_is_own(pg_temp.u(901), pg_temp.u(101)) and public.timesheet_is_own(pg_temp.u(912), pg_temp.u(101))
          and not public.timesheet_is_own(pg_temp.u(902), pg_temp.u(101)), 'own record: the login and its linked login, nobody else');

-- catches: a signed-in user calling the functions that take any actor id
create temp table fns as select unnest(array['public.timesheet_level(uuid, uuid, boolean)', 'public.timesheet_cover_dates(uuid, uuid, date, date)',
  'public.timesheet_is_own(uuid, uuid)', 'public.timesheet_roster(uuid[], date, date)', 'public.timesheet_read(uuid, uuid[], date)',
  'public.timesheet_stores(uuid, date)', 'public.timesheet_history(uuid, uuid, uuid, date)']) as f;
select is((select count(*)::int from fns cross join unnest(array['public', 'anon', 'authenticated']) r where has_function_privilege(r, f, 'EXECUTE')), 0,
          'no session role can call a timesheet function');
select is((select count(*)::int from fns where has_function_privilege('service_role', f, 'EXECUTE')), 7, 'the app server can call all seven');

select * from finish();
rollback;
