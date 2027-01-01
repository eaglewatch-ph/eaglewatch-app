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

-- ===== the functions ================================================================================================================================================
-- catches: a function left to signed-in users or visitors (who could post their own amounts), or an internal step any caller can run on its own
select is((select string_agg(r.role || ' ' || p.proname, ', ' order by p.proname, r.role)
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
            where n.nspname = 'public' and has_function_privilege(r.role, p.oid, 'execute')
              and p.proname in ('create_promotion_orders', 'find_promotion_orders', 'cancel_promotion_order', 'waive_promotion_change',
                                'can_view_supervisor_records_for', 'can_edit_supervisor_orders_for', 'promotion_order_check_object', 'promotion_order_lock_request',
                                'promotion_order_request_orders', 'promotion_order_lock_sites', 'promotion_order_lock_orders', 'promotion_order_newest',
                                'promotion_order_recompute', 'promotion_order_lock_people', 'save_promotion_signatures', 'add_promotion_file', 'attach_promotion_file',
                                'mark_promotion_file_unreadable', 'discard_promotion_file', 'save_paper_promotion_order', 'set_paper_fully_signed',
                                'promotion_order_lock_files', 'promotion_order_file_orders', 'promotion_order_claim_file')),
          'service_role add_promotion_file, service_role attach_promotion_file, service_role cancel_promotion_order, service_role create_promotion_orders, '
          || 'service_role discard_promotion_file, service_role find_promotion_orders, service_role mark_promotion_file_unreadable, '
          || 'service_role save_paper_promotion_order, service_role save_promotion_signatures, service_role set_paper_fully_signed, '
          || 'service_role waive_promotion_change',
          'only the server runs the eleven functions, and nothing runs the helpers');

-- user 11: a super admin whose account is switched off. Sites 211-214 are for the accounts that may.
insert into auth.users (id, email, aud, role) values (pg_temp.u(11), 'pgtap-po-11@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set status = 'inactive', roles = array['super_admin', 'admin'] where id = pg_temp.u(11);
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city, client_id, status)
select pg_temp.u(n), 'pgTAP orders site ' || n, 'NCR', 'Pgtap City', pg_temp.u(900), 'operational' from generate_series(211, 214) n;
set local session_replication_role = origin;

create function pg_temp.order_for(p_site int) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('order_date', '2001-03-01', 'header', jsonb_build_object('title', 'pgTAP order'), 'layout_version', 1,
    'sites', jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(p_site), 'detachment_name', 'pgTAP orders site',
      'seen_order_id', null, 'lines', jsonb_build_array(jsonb_build_object('print_no', 1, 'name_printed', 'PO Person One', 'amount_source', 'none')))),
    'signatures', jsonb_build_array(jsonb_build_object('role_label', 'Approved by', 'name_printed', 'PO Officer One')))) $$;
-- the four functions as the server calls them for one account. p_order NULL: the order this account has just made
create function pg_temp.four(p_actor uuid, p_key int, p_site int, p_order uuid) returns text language plpgsql as $$
declare
  r text;
  o uuid;
begin
  r := pg_temp.run(0, format($q$select public.find_promotion_orders(%L, %L) ->> 'result'$q$, p_actor, pg_temp.u(p_key)));
  r := r || ' ' || pg_temp.run(0, format($q$select public.create_promotion_orders(%L, %L, %L::jsonb) ->> 'result'$q$, p_actor, pg_temp.u(p_key), pg_temp.order_for(p_site)));
  o := coalesce(p_order, (select id from public.promotion_orders where request_key = pg_temp.u(p_key)));
  r := r || ' ' || pg_temp.run(0, format($q$select public.waive_promotion_change(%L, %L, %L, 'pgtap-b', 'pgTAP reason') ->> 'result'$q$,
                                          p_actor, pg_temp.u(coalesce(case when p_order is null then p_site end, 201)), o));
  r := r || ' ' || pg_temp.run(0, format($q$select public.cancel_promotion_order(%L, %L, 'pgTAP reason', 1) ->> 'result'$q$, p_actor, o));
  return r;
end $$;

create temp table fn_before as
  select concat_ws(' ', (select count(*) from public.promotion_orders), (select count(*) from public.promotion_order_waivers),
                   (select count(*) from public.promotion_order_counters), (select state from public.promotion_orders where id = pg_temp.u(301))) as s;
-- catches: the account check missing or too wide. Every call is one that would write: a new order on a free site, and the fixture's order 301
select is((select string_agg(a.who || ': ' || pg_temp.four(a.id, 330 + a.n, 214, pg_temp.u(301)), '; ' order by a.n)
             from (values (1, 'materials only', pg_temp.u(5)), (2, 'view without edit', pg_temp.u(6)), (3, 'all closed', pg_temp.u(7)), (4, 'supervisor', pg_temp.u(8)),
                          (5, 'sa', pg_temp.u(9)), (6, 'guard', pg_temp.u(10)), (7, 'switched off', pg_temp.u(11)), (8, 'nobody', null::uuid)) a(n, who, id)),
          (select string_agg(who || ': ' || rtrim(repeat('SQLSTATE 42501 ', 4)), '; ' order by n)
             from unnest(array['materials only', 'view without edit', 'all closed', 'supervisor', 'sa', 'guard', 'switched off', 'nobody']) with ordinality w(who, n)),
          'accounts without edit of Materials and view of Clients or HR are refused by all four');
select is((select concat_ws(' ', (select count(*) from public.promotion_orders), (select count(*) from public.promotion_order_waivers),
                   (select count(*) from public.promotion_order_counters), (select state from public.promotion_orders where id = pg_temp.u(301)))),
          (select s from fn_before), 'and they wrote nothing');
-- catches: the account check locking out the people who work with orders (user 3 has only the Clients view, user 4 only the HR view)
select is((select string_agg(pg_temp.four(pg_temp.u(n), 320 + n, 210 + n, null), '; ' order by n) from generate_series(1, 4) n),
          rtrim(repeat('none saved saved cancelled; ', 4), '; '),
          'a super admin, a department manager and admins with Materials and one of the two views are served');

-- the seven functions of 20270416100200 as the server calls them for one account: upload n, a paper with key 340 + n and its file, then a tick on p_order.
-- p_file NULL: the file this account has just uploaded
create function pg_temp.seven(p_actor uuid, n int, p_order uuid, p_file uuid) returns text language plpgsql as $$
declare
  r text;
  paper uuid;
begin
  r := pg_temp.run(0, format($q$select public.add_promotion_file(%L, %L, %L, %L, 'application/pdf', 1) ->> 'result'$q$, p_actor, pg_temp.u(600 + n), 'pgtap/up-' || n,
                             lpad(n::text, 64, '0')));
  p_file := coalesce(p_file, (select id from public.promotion_order_files where submission_id = pg_temp.u(600 + n)));
  r := r || ' ' || pg_temp.run(0, format($q$select public.save_paper_promotion_order(%L, %L, %L::jsonb, '{}') ->> 'result'$q$, p_actor, pg_temp.u(340 + n),
    jsonb_build_object('order_date', '1999-01-01', 'people_listed', false,
      'sites', jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(214), 'detachment_name', 'pgTAP orders site', 'lines', '[]'::jsonb)))));
  paper := coalesce((select id from public.promotion_orders where request_key = pg_temp.u(340 + n)), p_order);
  r := r || ' ' || pg_temp.run(0, format($q$select public.set_paper_fully_signed(%L, %L, true, 1) ->> 'result'$q$, p_actor, paper));
  r := r || ' ' || pg_temp.run(0, format($q$select public.attach_promotion_file(%L, %L, array[%L]::uuid[], 1) ->> 'result'$q$, p_actor, p_file, paper));
  r := r || ' ' || pg_temp.run(0, format($q$select public.mark_promotion_file_unreadable(%L, %L, %L, 'pgTAP reason') ->> 'result'$q$, p_actor, p_file, paper));
  r := r || ' ' || pg_temp.run(0, format($q$select public.discard_promotion_file(%L, %L, 'pgTAP reason') ->> 'result'$q$, p_actor, p_file));
  r := r || ' ' || pg_temp.run(0, format($q$select public.save_promotion_signatures(%L, %L, '[{"slot_no": 1, "signed_on": "1999-01-02"}]', 1) ->> 'result'$q$,
                                         p_actor, p_order));
  return r;
end $$;
insert into storage.objects (bucket_id, name) select 'promotion-orders', 'pgtap/up-' || n from generate_series(1, 4) n;
-- one unsigned app order for each account that may (351-354); the refused ones are pointed at the first
insert into public.promotion_orders (id, kind, order_number, order_date, request_key, created_by)
select pg_temp.u(350 + n), 'app', 'PO-2999-000' || (n + 1), date '2001-03-01', pg_temp.u(350 + n), pg_temp.u(1) from generate_series(1, 4) n;
insert into public.promotion_order_signatures (order_id, slot_no, role_label, name_printed)
select pg_temp.u(350 + n), 1, 'Approved by', 'PO Officer One' from generate_series(1, 4) n;
create temp table seven_before as
  select concat_ws(' ', (select count(*) from public.promotion_orders), (select count(*) from public.promotion_order_files),
                   (select count(*) from public.promotion_order_file_links), (select string_agg(state, ',' order by id) from public.promotion_order_files)) as s;
-- catches: the account check missing or too wide on a function for signatures, files or papers
select is((select string_agg(a.who || ': ' || pg_temp.seven(a.id, 10 + a.n, pg_temp.u(351), pg_temp.u(401)),
                             '; ' order by a.n)
             from (values (1, 'materials only', pg_temp.u(5)), (2, 'view without edit', pg_temp.u(6)), (3, 'all closed', pg_temp.u(7)), (4, 'supervisor', pg_temp.u(8)),
                          (5, 'sa', pg_temp.u(9)), (6, 'guard', pg_temp.u(10)), (7, 'switched off', pg_temp.u(11)), (8, 'nobody', null::uuid)) a(n, who, id)),
          (select string_agg(who || ': ' || rtrim(repeat('SQLSTATE 42501 ', 7)), '; ' order by n)
             from unnest(array['materials only', 'view without edit', 'all closed', 'supervisor', 'sa', 'guard', 'switched off', 'nobody']) with ordinality w(who, n)),
          'accounts without edit of Materials and view of Clients or HR are refused by all seven');
select is((select concat_ws(' ', (select count(*) from public.promotion_orders), (select count(*) from public.promotion_order_files),
                   (select count(*) from public.promotion_order_file_links), (select string_agg(state, ',' order by id) from public.promotion_order_files))),
          (select s from seven_before), 'and they wrote nothing');
-- catches: the account check locking out the people who work with orders
select is((select string_agg(pg_temp.seven(pg_temp.u(n), n, pg_temp.u(350 + n), null), '; ' order by n)
             from generate_series(1, 4) n),
          rtrim(repeat('saved saved saved saved saved taken saved; ', 4), '; '),
          'the four accounts that may are served by all seven');

select * from finish();
rollback;
