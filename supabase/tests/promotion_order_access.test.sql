-- Promotion orders: pgTAP for who may read and write the tables and the bucket (supabase/migrations/20270416100000_promotion_order_tables.sql).
-- Each assertion names the production failure it catches. Synthetic data only (fixed UUIDs, .invalid addresses); everything rolls back.
-- Fixtures are written under session_replication_role = replica (no triggers, no foreign keys); everything under test runs with triggers on.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('79500000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
-- run one statement as a signed-in user (NULL = anon, 0 = service_role) and return its single value, or "SQLSTATE nnnnn"
create function pg_temp.run(p_user int, p_sql text) returns text language plpgsql as $$
declare r text;
begin
  if p_user is null then
    perform set_config('request.jwt.claims', '', true);
    set local role anon;
  elsif p_user = 0 then
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
    set local role service_role;
  else
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p_user), 'role', 'authenticated')::text, true);
    set local role authenticated;
  end if;
  execute p_sql into r;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return r;
exception when others then
  return 'SQLSTATE ' || sqlstate;
end $$;

-- rows seen in orders, sites, lines, signatures, waivers and links, then the files seen by name
create function pg_temp.sees(p_user int) returns text language sql as $$
  select pg_temp.run(p_user, $q$
    select concat_ws(' ',
      (select count(*) from public.promotion_orders), (select count(*) from public.promotion_order_sites), (select count(*) from public.promotion_order_lines),
      (select count(*) from public.promotion_order_signatures), (select count(*) from public.promotion_order_waivers),
      (select count(*) from public.promotion_order_file_links),
      coalesce((select string_agg(split_part(f.path, '/', 2), ',' order by f.path) from public.promotion_order_files f), '-'))
  $q$) $$;

-- every insert / update / delete on the eight tables that was NOT refused for lack of rights
create function pg_temp.writes(p_user int) returns text language sql as $$
  select coalesce(string_agg(t.tbl || ' ' || v.verb, ', ' order by t.tbl, v.verb), '')
    from (values ('promotion_orders', 'id'), ('promotion_order_sites', 'id'), ('promotion_order_lines', 'id'), ('promotion_order_signatures', 'slot_no'),
                 ('promotion_order_files', 'id'), ('promotion_order_file_links', 'id'), ('promotion_order_waivers', 'id'),
                 ('promotion_order_counters', 'last_no')) t(tbl, col)
   cross join lateral (values
      ('insert', format('insert into public.%I default values returning 1', t.tbl)),
      ('update', format('update public.%I set %I = %I returning 1', t.tbl, t.col, t.col)),
      ('delete', format('delete from public.%I returning 1', t.tbl))) v(verb, stmt)
   where pg_temp.run(p_user, v.stmt) is distinct from 'SQLSTATE 42501' $$;

-- ===== fixtures =====================================================================================================================================================
-- users: 1 super admin, 2 department manager, 3 admin with Clients view, 4 admin with HR view, 5 admin with Materials only, 6 admin with Clients view but no
-- Materials edit, 7 admin with all three closed, 8 supervisor, 9 SA, 10 guard
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-po-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 10) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles p set status = 'active', roles = v.roles, admin_classifications = v.cls
  from (values (1, array['super_admin', 'admin'], '{}'::text[]), (2, array['department_manager', 'admin'], '{}'::text[]),
               (3, array['admin'], array['discipline']), (4, array['admin'], array['accounting']), (5, array['admin'], array['materials']),
               (6, array['admin'], array['manhour']), (7, array['admin'], array['operations']), (8, array['supervisor'], array['medical']),
               (9, array['sa'], array['medical']), (10, array['guard'], '{}'::text[])) v(n, roles, cls)
 where p.id = pg_temp.u(v.n);
delete from public.admin_section_restrictions where section_key in ('clients', 'human-resources', 'materials');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('discipline', 'clients', 'write'), ('discipline', 'human-resources', 'all'),
  ('accounting', 'clients', 'all'), ('accounting', 'human-resources', 'write'),
  ('materials', 'clients', 'all'), ('materials', 'human-resources', 'all'),
  ('manhour', 'clients', 'write'), ('manhour', 'human-resources', 'all'), ('manhour', 'materials', 'write'),
  ('operations', 'clients', 'all'), ('operations', 'human-resources', 'all'), ('operations', 'materials', 'all');

set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(900), 'pgTAP orders client');
insert into public.detachments (id, name, area, city, client_id) values (pg_temp.u(201), 'pgTAP orders site', 'NCR', 'Pgtap City', pg_temp.u(900));
insert into public.promotion_orders (id, kind, order_number, order_date, request_key, created_by)
values (pg_temp.u(301), 'app', 'PO-2999-0001', date '2999-01-01', pg_temp.u(302), pg_temp.u(1));
insert into public.promotion_order_sites (id, order_id, site_no, detachment_id, detachment_name)
values (pg_temp.u(311), pg_temp.u(301), 1, pg_temp.u(201), 'pgTAP orders site');
insert into public.promotion_order_lines (site_id, print_no, name_printed, amount_source) values (pg_temp.u(311), 1, 'PO Person One', 'none');
insert into public.promotion_order_signatures (order_id, slot_no, role_label, name_printed) values (pg_temp.u(301), 1, 'Approved by', 'PO Officer One');
insert into public.promotion_order_waivers (detachment_id, order_id, fingerprint, reason, created_by)
values (pg_temp.u(201), pg_temp.u(301), 'pgtap-difference', 'pgTAP reason', pg_temp.u(1));
insert into public.promotion_order_counters (year, last_no) values (2999, 1);
-- one file on the order, two that no order is linked to
insert into public.promotion_order_files (id, state, path, submission_id, sha256, mime, bytes, reason, uploaded_by) values
  (pg_temp.u(401), 'used', 'pgtap/linked', pg_temp.u(411), repeat('a', 64), 'application/pdf', 10, null, pg_temp.u(1)),
  (pg_temp.u(402), 'inbox', 'pgtap/waiting', pg_temp.u(412), repeat('b', 64), 'application/pdf', 10, null, pg_temp.u(1)),
  (pg_temp.u(403), 'unreadable', 'pgtap/unread', pg_temp.u(413), repeat('c', 64), 'application/pdf', 10, 'pgTAP blurred', pg_temp.u(1));
insert into public.promotion_order_file_links (file_id, order_id, linked_by) values (pg_temp.u(401), pg_temp.u(301), pg_temp.u(1));
insert into storage.objects (bucket_id, name) values ('promotion-orders', 'pgtap/linked');
set local session_replication_role = origin;

-- ===== reading the tables ===========================================================================================================================================
-- catches: a read policy that locks out the people who work with orders
select is(pg_temp.sees(1), '1 1 1 1 1 1 linked,unread,waiting', 'a super admin reads orders and every file');
select is(pg_temp.sees(2), '1 1 1 1 1 1 linked,unread,waiting', 'a department manager reads orders and every file');
select is(pg_temp.sees(3), '1 1 1 1 1 1 linked,unread,waiting', 'an admin with Clients view (and Materials edit) reads orders and every file');
select is(pg_temp.sees(4), '1 1 1 1 1 1 linked,unread,waiting', 'an admin with HR view (and Materials edit) reads orders and every file');
select is(pg_temp.sees(0), '1 1 1 1 1 1 linked,unread,waiting', 'the server reads them for the app');
-- catches: Materials edit alone opening the orders, or the files that no order is linked to
select is(pg_temp.sees(5), '0 0 0 0 0 0 -', 'an admin with Materials only reads nothing');
-- catches: files that wait for an order being shown to someone who cannot add papers
select is(pg_temp.sees(6), '1 1 1 1 1 1 linked', 'an admin without Materials edit reads orders and their files, not the waiting ones');
-- catches: a policy that lets in any admin, or any signed-in account
select is(pg_temp.sees(7), '0 0 0 0 0 0 -', 'an admin with all three sections closed reads nothing');
select is(pg_temp.sees(8), '0 0 0 0 0 0 -', 'a supervisor reads nothing');
select is(pg_temp.sees(9), '0 0 0 0 0 0 -', 'an SA reads nothing');
select is(pg_temp.sees(10), '0 0 0 0 0 0 -', 'a guard reads nothing');
-- catches: a table left granted to visitors who are not signed in
select is((select string_agg(pg_temp.run(null, format('select count(*) from public.%I', t)), ',')
             from unnest(array['promotion_orders', 'promotion_order_sites', 'promotion_order_lines', 'promotion_order_signatures', 'promotion_order_files',
                               'promotion_order_file_links', 'promotion_order_waivers', 'promotion_order_counters']) t),
          rtrim(repeat('SQLSTATE 42501,', 8), ','), 'a visitor is refused on all eight tables');
-- catches: the counter being readable (and so settable) from outside the functions
select is(pg_temp.run(1, 'select count(*) from public.promotion_order_counters') || ' ' || pg_temp.run(0, 'select count(*) from public.promotion_order_counters'),
          'SQLSTATE 42501 SQLSTATE 42501', 'neither a super admin nor the server reads the counter directly');
select is((select last_no from public.promotion_order_counters where year = 2999), 1, 'though the counter row is there');

-- ===== writing the tables ===========================================================================================================================================
-- catches: a stray write grant that lets an account, or the server by mistake, change a saved order without the functions
select is(pg_temp.writes(1), '', 'a super admin cannot insert, update or delete directly');
select is(pg_temp.writes(3), '', 'an admin with Clients view and Materials edit cannot either');
select is(pg_temp.writes(8), '', 'a supervisor cannot either');
select is(pg_temp.writes(9), '', 'an SA cannot either');
select is(pg_temp.writes(10), '', 'a guard cannot either');
select is(pg_temp.writes(null), '', 'a visitor cannot either');
select is(pg_temp.writes(0), '', 'the service role cannot either');
select is(pg_temp.sees(0), '1 1 1 1 1 1 linked,unread,waiting', 'and every row is still there');

-- ===== the bucket ===================================================================================================================================================
-- catches: a public bucket (files readable by link without signing in) or one that takes any file of any size
select is((select public::text || ' ' || file_size_limit || ' ' || array_to_string(allowed_mime_types, ',') from storage.buckets where id = 'promotion-orders'),
          'false 10485760 image/jpeg,image/png,image/webp,application/pdf', 'the bucket is private, capped and takes pictures and PDFs only');

create function pg_temp.objects(p_user int) returns text language sql as $$
  select pg_temp.run(p_user, $q$select count(*) from storage.objects where bucket_id = 'promotion-orders'$q$) $$;
-- catches: a storage policy that lets a session list or download the scans directly, past the file's row
select is(pg_temp.objects(0), '1', 'the server reads the object that is in the bucket');
select is((select string_agg(coalesce(pg_temp.objects(n), '?'), ' ' order by n) from generate_series(1, 10) n), '0 0 0 0 0 0 0 0 0 0', 'no signed-in account reads it');
select ok(pg_temp.objects(null) in ('0', 'SQLSTATE 42501'), 'a visitor does not read it');

-- catches: a storage policy that lets a session add, overwrite or remove a scan
select is((select string_agg(pg_temp.run(n, format($q$insert into storage.objects (bucket_id, name) values ('promotion-orders', 'pgtap/added-%s') returning 1$q$, n)), ',' order by n)
             from generate_series(1, 10) n),
          rtrim(repeat('SQLSTATE 42501,', 10), ','), 'no signed-in account adds a file');
select is(pg_temp.run(null, $q$insert into storage.objects (bucket_id, name) values ('promotion-orders', 'pgtap/added-anon') returning 1$q$),
          'SQLSTATE 42501', 'a visitor adds no file');
select pg_temp.run(n, $q$with x as (update storage.objects set name = 'pgtap/renamed' where bucket_id = 'promotion-orders' returning 1) select count(*) from x$q$),
       pg_temp.run(n, $q$with x as (delete from storage.objects where bucket_id = 'promotion-orders' returning 1) select count(*) from x$q$)
  from (select generate_series(1, 10) union all select null) s(n);
select is((select string_agg(name, ',' order by name) from storage.objects where bucket_id = 'promotion-orders'), 'pgtap/linked',
          'after every account tried to rename and delete it, the one file is unchanged and nothing was added');

select * from finish();
rollback;
