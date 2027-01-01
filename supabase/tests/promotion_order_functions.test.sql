-- Promotion orders: pgTAP for making orders, finding them again, cancelling and waving off a change (20270416100100), and for the signature ticks, the files
-- and the orders typed in from papers (20270416100200). Rights are in promotion_order_access.test.sql, two overlapping saves in
-- scripts/sql-arms/20270416100100-promotion-order-races.mjs.
-- Each assertion names the production failure it catches. Synthetic data only (fixed UUIDs, .invalid addresses); everything rolls back.
-- The functions are called as the service role, as the app does. Order dates are in 2001, so the numbers start at 0001 whatever the stack holds.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('79510000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql as $$ select (clock_timestamp() at time zone 'Asia/Manila')::date $$;

-- one call as the service role: its answer, or "SQLSTATE nnnnn"
create function pg_temp.run(p_sql text) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  set local role service_role;
  execute p_sql into r;
  reset role;
  return r;
exception when others then
  return to_jsonb('SQLSTATE ' || sqlstate);
end $$;

-- a site of an order as the app sends it. p_seen: the order the user saw as the site's newest, by request key and batch number (NULL key: saw none)
create function pg_temp.site(p_site int, p_seen_key int default null, p_seen_batch int default 1) returns jsonb language sql as $$
  select jsonb_build_object('detachment_id', pg_temp.u(p_site), 'detachment_name', 'PO site ' || p_site, 'location', 'Pgtap City',
    'seen_order_id', (select id from public.promotion_orders where request_key = pg_temp.u(p_seen_key) and batch_no = p_seen_batch),
    'lines', jsonb_build_array(
      jsonb_build_object('print_no', 1, 'employee_id', pg_temp.u(501), 'name_printed', 'PO Line One', 'position', 'Supervisor', 'shift', 'DS',
        'supervisor_since', '2000-05-01', 'position_since', null, 'client_amount', 1500.50, 'agency_amount', 0, 'amount_printed', '1,500.50', 'amount_source', 'recorded'),
      jsonb_build_object('print_no', 2, 'employee_id', null, 'name_printed', 'PO Line Two', 'amount_source', 'none'))) $$;

create function pg_temp.ord(p_date date, variadic p_sites jsonb[]) returns jsonb language sql as $$
  select jsonb_build_object('order_date', p_date::text, 'header', jsonb_build_object('title', 'pgTAP order'), 'layout_version', 1,
    'changes', null, 'allowance_before', jsonb_build_array(1), 'sites', to_jsonb(p_sites),
    'signatures', jsonb_build_array(
      jsonb_build_object('role_label', 'Prepared by', 'name_printed', 'PO Officer One', 'title_printed', 'Officer'),
      jsonb_build_object('role_label', 'Approved by', 'name_printed', ''))) $$;

create function pg_temp.create_sql(p_actor int, p_key int, p_orders jsonb) returns text language sql as $$
  select format('select public.create_promotion_orders(%L, %L, %L::jsonb)', pg_temp.u(p_actor), pg_temp.u(p_key), p_orders) $$;
create function pg_temp.create(p_key int, variadic p_orders jsonb[]) returns jsonb language sql as $$
  select pg_temp.run(pg_temp.create_sql(1, p_key, to_jsonb(p_orders))) $$;
create function pg_temp.find(p_actor int, p_key int) returns jsonb language sql as $$
  select pg_temp.run(format('select public.find_promotion_orders(%L, %L)', pg_temp.u(p_actor), pg_temp.u(p_key))) $$;

create function pg_temp.order_id(p_key int, p_batch int default 1) returns uuid language sql as $$
  select id from public.promotion_orders where request_key = pg_temp.u(p_key) and batch_no = p_batch $$;
create function pg_temp.cancel(p_order uuid, p_reason text, p_version int) returns text language sql as $$
  select pg_temp.run(format('select public.cancel_promotion_order(%L, %L, %L, %s)', pg_temp.u(1), p_order, p_reason, p_version)) ->> 'result' $$;
create function pg_temp.waive(p_site int, p_order uuid, p_fingerprint text, p_reason text) returns text language sql as $$
  select pg_temp.run(format('select public.waive_promotion_change(%L, %L, %L, %L, %L)', pg_temp.u(1), pg_temp.u(p_site), p_order, p_fingerprint, p_reason)) ->> 'result' $$;

create function pg_temp.said(r jsonb, p_site int default null) returns boolean language sql as $$
  select (r ->> 'detachment_id')::uuid is not distinct from pg_temp.u(p_site) $$;
-- orders, sites, lines, signature lines and the 2001 counter
create function pg_temp.stock() returns text language sql as $$
  select concat_ws(' ', (select count(*) from public.promotion_orders), (select count(*) from public.promotion_order_sites),
    (select count(*) from public.promotion_order_lines), (select count(*) from public.promotion_order_signatures),
    coalesce((select last_no from public.promotion_order_counters where year = 2001), 0)) $$;

-- ===== fixtures =====================================================================================================================================================
-- users 1 and 2 are super admins; sites 201-206 are open, 204 is closed
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-pofn-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 2) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set status = 'active', roles = array['super_admin', 'admin'] where id in (pg_temp.u(1), pg_temp.u(2));
set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(900), 'pgTAP order functions client');
insert into public.detachments (id, name, area, city, client_id, status)
select pg_temp.u(n), 'pgTAP orders fn site ' || n, 'NCR', 'Pgtap City', pg_temp.u(900), case n when 204 then 'terminated' when 202 then 'single_post' else 'operational' end
  from generate_series(201, 206) n;
insert into public.employees (id, employee_type, full_name, guard_code, start_date) values (pg_temp.u(501), 'supervisor', 'PO Line One', 'PGTAP-PO-501', '2000-01-01');
insert into public.employees (id, employee_type, full_name, is_placeholder) values (pg_temp.u(502), 'guard', 'PO Placeholder', true);
set local session_replication_role = origin;
delete from public.promotion_order_counters where year in (2001, 2002);

-- ===== a save =======================================================================================================================================================
create temp table saved as
select pg_temp.create(11, pg_temp.ord('2001-03-01', pg_temp.site(201), pg_temp.site(202)), pg_temp.ord('2001-04-01', pg_temp.site(203))) as r;
-- catches: numbers that do not follow the printed order of a batch, or two orders sharing one
select is((select concat_ws(' ', r ->> 'result', r -> 'orders' -> 0 ->> 'order_number', r -> 'orders' -> 0 ->> 'batch_no',
                            r -> 'orders' -> 1 ->> 'order_number', r -> 'orders' -> 1 ->> 'batch_no', r ->> 'repeat') from saved),
          'saved PO-2001-0001 1 PO-2001-0002 2', 'two orders in one save take consecutive numbers in the order sent');
-- catches: a field of the shown order that is dropped or put in another column
select is((select concat_ws('|', o.kind, o.state, o.version, o.order_date, o.header ->> 'title', o.layout_version, o.changes is null, o.allowance_before, o.allowance_after is null,
                            o.people_listed, o.made_on = pg_temp.today(), o.created_by = pg_temp.u(1))
             from public.promotion_orders o where o.id = pg_temp.order_id(11)),
          'app|waiting|1|2001-03-01|pgTAP order|1|t|[1]|t|t|t|t', 'the order is stored as sent, waiting for signatures');
select is((select string_agg(concat_ws(' ', s.site_no, right(s.detachment_id::text, 3), s.detachment_name, s.location, coalesce(s.previous_order_id::text, '-'),
                                       (select string_agg(concat_ws('/', l.print_no, l.name_printed, coalesce(l.employee_id = pg_temp.u(501), false), l.position, l.shift,
                                                                    l.supervisor_since, l.client_amount, l.agency_amount, l.amount_printed, l.amount_source), ',' order by l.print_no)
                                          from public.promotion_order_lines l where l.site_id = s.id)), '; ' order by s.site_no)
             from public.promotion_order_sites s where s.order_id = pg_temp.order_id(11)),
          '1 201 PO site 201 Pgtap City - 1/PO Line One/t/Supervisor/DS/2000-05-01/1500.50/0/1,500.50/recorded,2/PO Line Two/f/none; '
          || '2 202 PO site 202 Pgtap City - 1/PO Line One/t/Supervisor/DS/2000-05-01/1500.50/0/1,500.50/recorded,2/PO Line Two/f/none',
          'its sites and printed rows are stored as sent');
select is((select string_agg(concat_ws('/', slot_no, role_label, name_printed, title_printed, signed_on), ',' order by slot_no)
             from public.promotion_order_signatures where order_id = pg_temp.order_id(11)),
          '1/Prepared by/PO Officer One/Officer,2/Approved by/', 'its signature lines are stored in the order sent, unsigned');

-- ===== what the user saw ============================================================================================================================================
-- catches: a save built on an order that is no longer the newest, or on "no order yet" when there is one
create temp table r as select pg_temp.create(12, pg_temp.ord('2001-05-01', pg_temp.site(201))) as v;
select ok((select v ->> 'result' = 'changed' and pg_temp.said(v, 201) from r), 'saw none, but the site has an order: changed, naming the site');
select is(pg_temp.create(12, pg_temp.ord('2001-05-01', pg_temp.site(201, 11))) ->> 'result', 'saved', 'with the newest order seen, the same key saves');
-- catches: the order its changes were worked out against not being recorded
select is((select previous_order_id from public.promotion_order_sites where order_id = pg_temp.order_id(12)), pg_temp.order_id(11), 'the new order names the one it follows');
select is(pg_temp.create(13, pg_temp.ord('2001-06-01', pg_temp.site(201, 11))) ->> 'result', 'changed', 'another order made since the page was opened: changed');
-- catches: a user whose page does not show a later order being told only that the date is too early
select is(pg_temp.create(13, pg_temp.ord('2001-04-30', pg_temp.site(201, 11))) ->> 'result', 'changed', 'dated before an order the page did not show: changed, not the date');

-- ===== a refused save ===============================================================================================================================================
-- catches: a first order or a used number left behind by a batch that was refused on its second order
create temp table before as select pg_temp.stock() as s;
create temp table r2 as select pg_temp.create(14, pg_temp.ord('2001-06-01', pg_temp.site(205)), pg_temp.ord('2001-06-01', pg_temp.site(206), pg_temp.site(204))) as v;
select ok((select v ->> 'result' = 'site_closed' and pg_temp.said(v, 204) from r2), 'a closed site in the second order refuses the batch, naming the site');
select is(pg_temp.stock(), (select s from before), 'and nothing at all was written');
-- catches: a refusal that leaves the request key used up
select is(pg_temp.create(14, pg_temp.ord('2001-06-01', pg_temp.site(205)), pg_temp.ord('2001-06-01', pg_temp.site(206))) -> 'orders' -> 0 ->> 'order_number',
          'PO-2001-0004', 'the same key then saves, and takes the next number with no gap');

-- catches: a record deleted since the page was opened surfacing as a raw foreign key error
create temp table before2 as select pg_temp.stock() as s;
create temp table r2b as
  select pg_temp.create(19, pg_temp.ord('2001-06-01', jsonb_set(pg_temp.site(206, 14, 2), '{lines,0,employee_id}', to_jsonb(pg_temp.u(599))))) as v;
select ok((select v ->> 'result' = 'changed' and pg_temp.said(v, 206) from r2b), 'a line naming a record that is gone: changed, naming the site');
select is(pg_temp.stock(), (select s from before2), 'and nothing was written');
-- catches: an order line tied to a roster placeholder, which can later stand for somebody else
create temp table r2c as
  select pg_temp.create(19, pg_temp.ord('2001-06-01', jsonb_set(pg_temp.site(206, 14, 2), '{lines,0,employee_id}', to_jsonb(pg_temp.u(502))))) as v;
select ok((select v ->> 'result' = 'changed' and pg_temp.said(v, 206) from r2c), 'a line naming a roster placeholder: changed, naming the site');
select is(pg_temp.stock(), (select s from before2), 'and nothing was written for it');

-- ===== the same request again =======================================================================================================================================
-- catches: a retry after a lost answer saving a second set, or being refused because the facts have moved on
create temp table before3 as select pg_temp.stock() as s;
set local session_replication_role = replica;
update public.detachments set status = 'terminated' where id = pg_temp.u(202);
set local session_replication_role = origin;
create temp table r3 as select pg_temp.create(11, pg_temp.ord('2001-03-01', pg_temp.site(201), pg_temp.site(202)), pg_temp.ord('2001-04-01', pg_temp.site(203))) as v;
select ok((select v ->> 'result' = 'saved' and (v ->> 'repeat')::boolean and v -> 'orders' = (select r -> 'orders' from saved) from r3),
          'the repeat answers with the orders of the first try');
select is(pg_temp.stock(), (select s from before3), 'and writes nothing');
select ok((select f ->> 'result' = 'found' and f -> 'orders' = (select r -> 'orders' from saved) from pg_temp.find(1, 11) f), 'a look-up finds them too');
select is(pg_temp.find(1, 99) ->> 'result', 'none', 'a key that saved nothing finds none');
-- catches: one account reading, or repeating, another account's save by its key
select is(concat_ws(' ', pg_temp.find(2, 11) #>> '{}',
                    pg_temp.run(pg_temp.create_sql(2, 11, jsonb_build_array(pg_temp.ord('2001-07-01', pg_temp.site(205, 14))))) #>> '{}'),
          'SQLSTATE 42501 SQLSTATE 42501', 'another account is refused for the same key');

-- ===== the order date ===============================================================================================================================================
-- catches: an order dated before the one it follows, which would not be the newest and so would never be seen again
create temp table r4 as select pg_temp.create(15, pg_temp.ord('2001-04-30', pg_temp.site(201, 12))) as v;
select ok((select v ->> 'result' = 'date_too_early' and pg_temp.said(v, 201) from r4), 'dated before the newest order of the site: refused');
select is(pg_temp.create(15, pg_temp.ord('2001-05-01', pg_temp.site(201, 12))) ->> 'result', 'saved', 'the same date is allowed');
-- catches: a typing slip far in the future that blocks every later order of the site
select is(pg_temp.create(16, pg_temp.ord(pg_temp.today() + 32, pg_temp.site(205, 14))) ->> 'result', 'date_too_late', 'more than 31 days ahead: refused');
select is(pg_temp.create(16, pg_temp.ord(pg_temp.today() + 31, pg_temp.site(205, 14))) ->> 'result', 'saved', '31 days ahead is allowed');

-- ===== which order is newest ========================================================================================================================================
-- catches: two orders of one date sorting by chance, or a save that waited for a lock looking older than the one it waited for (a time from now())
select ok((select b.created_at > a.created_at from public.promotion_orders a, public.promotion_orders b
            where a.id = pg_temp.order_id(12) and b.id = pg_temp.order_id(15)), 'a later save carries a later time, even inside one transaction');
select is(public.promotion_order_newest(pg_temp.u(201)), pg_temp.order_id(15), 'of two orders with one date the later save is the newest');

-- ===== a malformed request ==========================================================================================================================================
-- catches: a programming error saved as a half-made order, or surfacing as a raw database error
create temp table before5 as select pg_temp.stock() as s;
select is(
  (select string_agg(b.name || '=' || (pg_temp.run(pg_temp.create_sql(1, 17, b.body)) #>> '{}'), ' ' order by b.n)
     from (select pg_temp.ord('2001-08-01', pg_temp.site(206, 14, 2)) as o) g,
     lateral (values
       (1, 'no_order', '[]'::jsonb),
       (2, 'too_many', to_jsonb(array_fill(g.o, array[26]))),
       (3, 'date_word', jsonb_build_array(g.o || '{"order_date": "today"}')),
       (4, 'date_none', jsonb_build_array(g.o || '{"order_date": "2001-02-30"}')),
       (5, 'unknown_key', jsonb_build_array(g.o || '{"order_number": "PO-2001-9999"}')),
       (6, 'bad_id', jsonb_build_array(jsonb_set(g.o, '{sites,0,detachment_id}', '"abc"'))),
       (7, 'unknown_line_key', jsonb_build_array(jsonb_set(g.o, '{sites,0,lines,0,extra}', '1'))),
       (8, 'paper_source', jsonb_build_array(jsonb_set(g.o, '{sites,0,lines,0,amount_source}', '"not_on_paper"'))),
       (9, 'text_amount', jsonb_build_array(jsonb_set(g.o, '{sites,0,lines,0,client_amount}', '"100"'))),
       (10, 'no_line', jsonb_build_array(jsonb_set(g.o, '{sites,0,lines}', '[]'))),
       (11, 'no_site', jsonb_build_array(jsonb_set(g.o, '{sites}', '[]'))),
       (12, 'no_signer', jsonb_build_array(jsonb_set(g.o, '{signatures,0,name_printed}', '" "'))),
       (13, 'site_twice', jsonb_build_array(g.o, g.o)),
       (14, 'blank_name', jsonb_build_array(jsonb_set(g.o, '{sites,0,lines,0,name_printed}', '" "')))) b(n, name, body)),
  'no_order=SQLSTATE 22023 too_many=SQLSTATE 22023 date_word=SQLSTATE 22023 date_none=SQLSTATE 22023 unknown_key=SQLSTATE 22023 bad_id=SQLSTATE 22023 '
  || 'unknown_line_key=SQLSTATE 22023 paper_source=SQLSTATE 22023 text_amount=SQLSTATE 22023 no_line=SQLSTATE 22023 no_site=SQLSTATE 22023 '
  || 'no_signer=SQLSTATE 22023 site_twice=SQLSTATE 22023 blank_name=SQLSTATE 22023',
  'each malformed request is refused as one');
select is(pg_temp.stock(), (select s from before5), 'and none of them wrote anything');

-- ===== cancel =======================================================================================================================================================
-- the newest order of site 201 is 15, before it 12
-- catches: a cancel over a change the user has not seen, or one without a reason
select is(concat_ws(' ', pg_temp.cancel(pg_temp.order_id(15), 'pgTAP wrong date', 2), pg_temp.cancel(pg_temp.order_id(15), E' \n\t', 1),
                    pg_temp.cancel(pg_temp.u(999), 'pgTAP reason', 1)),
          'stale reason_needed not_found', 'an old version, a blank reason and an unknown order are refused');
select is((select state from public.promotion_orders where id = pg_temp.order_id(15)), 'waiting', 'the order is untouched by them');
select is(pg_temp.cancel(pg_temp.order_id(15), ' pgTAP wrong date ', 1), 'cancelled', 'the order is cancelled');
-- catches: a cancel that loses who, when or why, or the signature lines
select is((select concat_ws('|', state, version, cancel_reason, cancelled_by = pg_temp.u(1), cancelled_at is not null, order_number,
                            (select count(*) from public.promotion_order_signatures g where g.order_id = o.id))
             from public.promotion_orders o where o.id = pg_temp.order_id(15)),
          'cancelled|2|pgTAP wrong date|t|t|PO-2001-0006|2', 'it keeps its number and lines, with the reason, who and when');
select is(pg_temp.cancel(pg_temp.order_id(15), 'pgTAP again', 2), 'already_cancelled', 'a second cancel says so');
-- catches: a cancelled order still counting as the site's newest
select is(public.promotion_order_newest(pg_temp.u(201)), pg_temp.order_id(12), 'the order before it is the newest again');
select is(pg_temp.create(18, pg_temp.ord('2001-05-01', pg_temp.site(201, 15))) ->> 'result', 'changed', 'a page that still shows the cancelled order is told it changed');
-- catches: a cancelled number being given out again
select is(pg_temp.create(18, pg_temp.ord('2001-05-01', pg_temp.site(201, 12))) -> 'orders' -> 0 ->> 'order_number', 'PO-2001-0007',
          'the next order takes a new number');

-- ===== no new order needed ==========================================================================================================================================
-- catches: a reason recorded against an order that is no longer the newest, which would hide a later change
select is(concat_ws(' ', pg_temp.waive(201, pg_temp.order_id(12), 'pgtap-a', 'pgTAP reason'), pg_temp.waive(201, pg_temp.order_id(15), 'pgtap-a', 'pgTAP reason'),
                    pg_temp.waive(206, pg_temp.order_id(18), 'pgtap-a', 'pgTAP reason'), pg_temp.waive(201, pg_temp.order_id(18), 'pgtap-a', '  ')),
          'changed changed changed reason_needed', 'an older, cancelled or other site''s order, and a blank reason, are refused');
-- catches: a second click failing on the unique key, or adding a second row
select is(concat_ws(' ', pg_temp.waive(201, pg_temp.order_id(18), 'pgtap-a', 'pgTAP first'), pg_temp.waive(201, pg_temp.order_id(18), 'pgtap-a', 'pgTAP second')),
          'saved saved', 'the same difference can be waved off twice');
select is((select string_agg(concat_ws('|', right(detachment_id::text, 3), order_id = pg_temp.order_id(18), fingerprint, reason, created_by = pg_temp.u(1)), ',')
             from public.promotion_order_waivers where detachment_id::text like '79510000%'),
          '201|t|pgtap-a|pgTAP first|t', 'one row, with the first reason');

-- ===== deleting a site ==============================================================================================================================================
-- site 203 is named by an order only, 222 by a "no new order needed" row only, 221 by neither
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city, client_id, status)
select pg_temp.u(n), 'pgTAP orders fn site ' || n, 'NCR', 'Pgtap City', pg_temp.u(900), 'operational' from generate_series(221, 222) n;
insert into public.promotion_order_waivers (detachment_id, order_id, fingerprint, reason, created_by)
values (pg_temp.u(222), pg_temp.order_id(18), 'pgtap-b', 'pgTAP reason', pg_temp.u(1));
set local session_replication_role = origin;
create function pg_temp.drop_site(p_site int) returns text language sql as $$
  select pg_temp.run(format('delete from public.detachments where id = %L returning to_jsonb(''deleted''::text)', pg_temp.u(p_site))) #>> '{}' $$;
-- catches: a site delete that was checked before an order was saved going through and cutting the order loose from its site
select is(pg_temp.drop_site(203), 'SQLSTATE 23503', 'a site an order names cannot be deleted');
select is((select count(*) from public.promotion_order_sites where detachment_id = pg_temp.u(203)), 1::bigint, 'and the order still names it');
-- catches: a site delete silently taking the recorded "no new order needed" reasons with it
select is(pg_temp.drop_site(222), 'SQLSTATE 23503', 'a site that only such a reason names cannot be deleted');
-- catches: the order tables blocking the delete of a site that never had an order
select is(pg_temp.drop_site(221), 'deleted', 'a site without any order can be deleted');

-- ===== signatures, files and papers (20270416100200) ================================================================================================================
-- sites 211-216 for this part, 216 closed
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city, client_id, status)
select pg_temp.u(n), 'pgTAP orders fn site ' || n, 'NCR', 'Pgtap City', pg_temp.u(900), case n when 216 then 'terminated' else 'operational' end
  from generate_series(211, 216) n;
set local session_replication_role = origin;

-- upload p_sub of the object "pgtap-fn/<p_sub>" (put in the bucket here unless p_object is false), with the digest numbered p_digest
create function pg_temp.add(p_sub int, p_digest int, p_actor int default 1, p_object boolean default true) returns jsonb language plpgsql as $$
begin
  if p_object then
    insert into storage.objects (bucket_id, name) values ('promotion-orders', 'pgtap-fn/' || p_sub) on conflict do nothing;
  end if;
  return pg_temp.run(format('select public.add_promotion_file(%L, %L, %L, %L, %L, 1000)', pg_temp.u(p_actor), pg_temp.u(p_sub), 'pgtap-fn/' || p_sub,
                            lpad(p_digest::text, 64, '0'), 'application/pdf'));
end $$;
create function pg_temp.file(p_sub int) returns uuid language sql as $$ select id from public.promotion_order_files where submission_id = pg_temp.u(p_sub) $$;
create function pg_temp.attach(p_sub int, p_orders uuid[], p_also boolean default false) returns jsonb language sql as $$
  select pg_temp.run(format('select public.attach_promotion_file(%L, %L, %L::uuid[], 1, %L)', pg_temp.u(1), pg_temp.file(p_sub), p_orders, p_also)) $$;
create function pg_temp.mark(p_sub int, p_order uuid, p_reason text default 'pgTAP blurred') returns text language sql as $$
  select pg_temp.run(format('select public.mark_promotion_file_unreadable(%L, %L, %L, %L)', pg_temp.u(1), pg_temp.file(p_sub), p_order, p_reason)) ->> 'result' $$;
create function pg_temp.discard(p_sub int, p_reason text default 'pgTAP wrong file') returns text language sql as $$
  select pg_temp.run(format('select public.discard_promotion_file(%L, %L, %L)', pg_temp.u(1), pg_temp.file(p_sub), p_reason)) ->> 'result' $$;
-- the ticks: slot number -> days before today (null: untick); a negative number is a day ahead
create function pg_temp.tick(p_order uuid, p_ticks jsonb, p_version int) returns jsonb language sql as $$
  select pg_temp.run(format('select public.save_promotion_signatures(%L, %L, %L::jsonb, %s)', pg_temp.u(1), p_order,
    (select jsonb_agg(jsonb_build_object('slot_no', e.key::int, 'signed_on', pg_temp.today() - (e.value #>> '{}')::int)) from jsonb_each(p_ticks) e), p_version)) $$;
create function pg_temp.fully(p_order uuid, p_value boolean, p_version int) returns jsonb language sql as $$
  select pg_temp.run(format('select public.set_paper_fully_signed(%L, %L, %L, %s)', pg_temp.u(1), p_order, p_value, p_version)) $$;
-- a site of a typed-in paper: one row naming p_person (null: a name only)
create function pg_temp.psite(p_site int, p_person int default 501) returns jsonb language sql as $$
  select jsonb_build_object('detachment_id', pg_temp.u(p_site), 'detachment_name', 'PO paper site ' || p_site, 'location', 'Pgtap City',
    'lines', jsonb_build_array(jsonb_build_object('print_no', 1, 'employee_id', pg_temp.u(p_person), 'name_printed', 'PO Line One', 'position', 'Supervisor',
      'supervisor_since', '2000-05-01', 'amount_source', 'not_on_paper'))) $$;
create function pg_temp.paper(p_date date, p_fully boolean, variadic p_sites jsonb[]) returns jsonb language sql as $$
  select jsonb_build_object('order_date', p_date::text, 'people_listed', true, 'paper_fully_signed', p_fully, 'sites', to_jsonb(p_sites)) $$;
create function pg_temp.save_paper(p_key int, p_paper jsonb, p_subs int[], p_actor int default 1) returns jsonb language sql as $$
  select pg_temp.run(format('select public.save_paper_promotion_order(%L, %L, %L::jsonb, %L::uuid[])', pg_temp.u(p_actor), pg_temp.u(p_key), p_paper,
    coalesce((select array_agg(coalesce(pg_temp.file(x), pg_temp.u(x)) order by n) from unnest(p_subs) with ordinality t(x, n)), '{}'))) $$;
create function pg_temp.at(p_order uuid) returns text language sql as $$ select state || ' ' || version from public.promotion_orders where id = p_order $$;
-- everything an order holds that a later call could change
create function pg_temp.whole(p_order uuid) returns text language sql as $$
  select concat_ws('|', o.state, o.version, o.signed_at is null, o.paper_fully_signed,
    (select string_agg(concat_ws('/', right(l.file_id::text, 6), l.readable), ',' order by l.file_id) from public.promotion_order_file_links l where l.order_id = o.id),
    (select string_agg(concat_ws('/', g.slot_no, g.signed_on, g.ticked_at is not null), ',' order by g.slot_no) from public.promotion_order_signatures g
      where g.order_id = o.id))
    from public.promotion_orders o where o.id = p_order $$;
create function pg_temp.files() returns text language sql as $$
  select coalesce(string_agg(right(submission_id::text, 3) || '=' || state, ' ' order by submission_id), '-') from public.promotion_order_files
   where submission_id::text like '79510000%' $$;

-- one save, three orders (a, b, c)
select pg_temp.create(31, pg_temp.ord('2001-03-01', pg_temp.site(211)), pg_temp.ord('2001-03-01', pg_temp.site(212)), pg_temp.ord('2001-03-01', pg_temp.site(213)));
create temp table o as select pg_temp.order_id(31, 1) as a, pg_temp.order_id(31, 2) as b, pg_temp.order_id(31, 3) as c;

-- ----- signed needs every tick and a readable file -------------------------------------------------------------------------------------------------------------
-- catches: an order read as signed with no paper on file
select is((select r ->> 'result' || ' ' || (r ->> 'state') || ' ' || (r ->> 'version') from pg_temp.tick((select a from o), '{"1": 0, "2": 1}', 1) r),
          'saved waiting 2', 'all lines ticked without a file: still waiting');

-- ----- an upload -----------------------------------------------------------------------------------------------------------------------------------------------
-- catches: a row for an object that was never uploaded
select is(pg_temp.add(601, 1, 1, false) #>> '{}', 'SQLSTATE 22023', 'no object in the bucket: no row');
select is(pg_temp.add(601, 1) ->> 'result', 'saved', 'an uploaded object becomes a waiting file');
-- catches: a retry making a second row, or one account (or another file) answering for someone's upload id
select is(concat_ws(' ', (select (r ->> 'result') || ' ' || (r ->> 'repeat') || ' ' || ((r ->> 'file_id')::uuid = pg_temp.file(601))::text from pg_temp.add(601, 1) r),
                    pg_temp.add(601, 1, 2) #>> '{}', pg_temp.add(601, 2) #>> '{}'),
          'saved true true SQLSTATE 42501 SQLSTATE 22023', 'the same upload again returns its row; another account or digest is refused');
-- catches: the same scan filed twice
select ok((select r ->> 'result' = 'duplicate' and (r ->> 'file_id')::uuid = pg_temp.file(601) and r -> 'orders' = '[]' from pg_temp.add(602, 1) r),
          'the same digest again: duplicate, naming the file');
select is(pg_temp.files(), '601=inbox', 'one row in all');

-- ----- one scan, three orders ----------------------------------------------------------------------------------------------------------------------------------
select is((select pg_temp.attach(601, array[a, b]) ->> 'result' from o), 'saved', 'one scan is linked to two orders');
select is((select pg_temp.at(a) || ', ' || pg_temp.at(b) from o), 'signed 3, waiting 2', 'the ticked one is signed, the other waits for its ticks');
-- catches: a retry after a lost answer counting as a change
select is((select pg_temp.attach(601, array[a, b]) ->> 'repeat' || ' ' || pg_temp.at(a) from o), 'true signed 3', 'the same attach again changes nothing');
-- catches: one file claimed for another order by accident
select ok((select r ->> 'result' = 'taken' and jsonb_array_length(r -> 'orders') = 2
              and r -> 'orders' @> jsonb_build_array(jsonb_build_object('order_number', (select order_number from public.promotion_orders where id = o.a)))
             from o, pg_temp.attach(601, array[o.c]) r), 'a file in use is refused, naming its orders');
select is((select pg_temp.attach(601, array[c], true) ->> 'result' from o), 'saved', 'adding one more order on purpose is allowed');
select pg_temp.tick(b, '{"1": 0, "2": 0}', 2), pg_temp.tick(c, '{"1": 0, "2": 0}', 2) from o;
select is((select concat_ws(', ', pg_temp.at(a), pg_temp.at(b), pg_temp.at(c)) from o), 'signed 3, signed 3, signed 3', 'all three orders of the scan are signed');

-- ----- unreadable for one order --------------------------------------------------------------------------------------------------------------------------------
select is((select concat_ws(' ', pg_temp.mark(601, b, '  '), pg_temp.mark(601, null), pg_temp.mark(601, pg_temp.order_id(11))) from o),
          'reason_needed taken not_found', 'a blank reason, a file in use without an order, and an order the file is not on are refused');
select is((select pg_temp.mark(601, b) from o), 'saved', 'the scan cannot be read for one order');
-- catches: one unreadable page taking the signature away from the other orders of a scan
select is((select concat_ws(', ', pg_temp.at(a), pg_temp.at(b), pg_temp.at(c)) from o), 'signed 3, waiting 4, signed 3', 'only that order waits again');
select is((select pg_temp.attach(601, array[b]) ->> 'result' from o), 'unreadable', 'and the same scan cannot be attached to it again');

-- ----- unticking -----------------------------------------------------------------------------------------------------------------------------------------------
-- catches: a signed order staying signed after a tick is taken back
select is((select pg_temp.tick(c, '{"2": null}', 3) ->> 'state' from o), 'waiting', 'unticking one line puts the order back to waiting');
select is((select concat_ws('|', o2.signed_at is null, g.signed_on is null, g.ticked_by is null, g.ticked_at is null)
             from o, public.promotion_orders o2, public.promotion_order_signatures g where o2.id = o.c and g.order_id = o.c and g.slot_no = 2),
          't|t|t|t', 'and clears the day, who and when');
-- catches: a form that sends every line again rewriting who ticked, or turning other users' pages stale
update public.promotion_order_signatures set ticked_by = pg_temp.u(2) where order_id = (select c from o) and slot_no = 1;
select is((select pg_temp.tick(c, '{"1": 0}', 4) ->> 'version' from o), '4', 'a line sent with the day it has changes nothing');
select is((select ticked_by = pg_temp.u(2) from public.promotion_order_signatures where order_id = (select c from o) and slot_no = 1), true,
          'its ticker stays');
select is((select pg_temp.tick(c, '{"2": 0}', 4) ->> 'state' from o), 'signed', 'ticking it again signs the order');
-- catches: a day that has not come, a tick over a change the user has not seen, or a line that does not exist
select is((select concat_ws(' ', pg_temp.tick(c, '{"1": -1}', 5) ->> 'result', pg_temp.tick(c, '{"1": 2}', 4) ->> 'result',
                            pg_temp.tick(c, '{"1": 2, "9": 0}', 5) ->> 'result', pg_temp.at(c),
                            pg_temp.run(format('select public.save_promotion_signatures(%L, %L, %L::jsonb, 5)', pg_temp.u(1), c, '[{"slot_no": 1}]')) #>> '{}')
             from o), 'future stale not_found signed 5 SQLSTATE 22023', 'each is refused and nothing changes');

-- ----- the last readable file ----------------------------------------------------------------------------------------------------------------------------------
select pg_temp.add(603, 3);
select pg_temp.attach(603, array[a]) from o;
select pg_temp.mark(601, a) from o;
select is((select pg_temp.at(a) from o), 'signed 5', 'with a second readable file the order stays signed');
-- catches: an order left signed with no file that can be read
select pg_temp.mark(603, a) from o;
select is((select pg_temp.at(a) || ' ' || (select signed_at is null from public.promotion_orders where id = o.a) from o), 'waiting 6 true',
          'without a readable file it waits again');

-- ----- a cancelled order never changes -------------------------------------------------------------------------------------------------------------------------
select pg_temp.cancel(c, 'pgTAP reason', 5) from o;
select pg_temp.add(604, 4);
create temp table whole_c as select pg_temp.whole(c) as s from o;
-- catches: a tick or a file after the cancel bringing the order back or rewriting its record
select is((select concat_ws(' ', pg_temp.tick(c, '{"1": null}', 6) ->> 'result', pg_temp.attach(603, array[c], true) ->> 'result',
                            pg_temp.attach(604, array[a, c]) ->> 'result', pg_temp.mark(601, c)) from o),
          'cancelled cancelled cancelled cancelled', 'ticks, files and unreadable marks are refused');
select is((select pg_temp.whole(c) from o), (select s from whole_c), 'and the order is as it was');
select is(pg_temp.files(), '601=used 603=used 604=inbox', 'the file offered with a cancelled order stays waiting');

-- ----- files that wait -----------------------------------------------------------------------------------------------------------------------------------------
-- catches: an unreadable or wrong upload blocking a better copy for ever, or a file on an order being thrown away
select is(concat_ws(' ', pg_temp.mark(604, null, ''), pg_temp.mark(604, null), (select pg_temp.attach(604, array[a]) ->> 'result' from o),
                    pg_temp.add(605, 4) ->> 'result'), 'reason_needed saved unreadable saved', 'an unreadable waiting file takes no order, and its digest is free');
select is(concat_ws(' ', pg_temp.discard(605, ' '), pg_temp.discard(605), pg_temp.discard(605), pg_temp.discard(604), pg_temp.discard(601),
                    (select pg_temp.attach(605, array[a]) ->> 'result' from o), pg_temp.add(606, 4) ->> 'result'),
          'reason_needed saved saved saved taken not_found saved', 'a file on no order can be set aside, which frees its digest');
select is(pg_temp.files(), '601=used 603=used 604=discarded 605=discarded 606=inbox', 'the files end as said');

-- ----- an order keeps what was printed -------------------------------------------------------------------------------------------------------------------------
create function pg_temp.printed(p_order uuid) returns text language sql as $$
  select concat_ws('|', o.order_number, o.order_date, o.header, o.changes, o.allowance_before, o.allowance_after,
    (select jsonb_agg(to_jsonb(s) - 'id' order by s.site_no) from public.promotion_order_sites s where s.order_id = o.id),
    (select jsonb_agg(to_jsonb(l) - 'id' order by s.site_no, l.print_no) from public.promotion_order_sites s join public.promotion_order_lines l on l.site_id = s.id
      where s.order_id = o.id),
    (select jsonb_agg(jsonb_build_array(g.role_label, g.name_printed, g.title_printed) order by g.slot_no) from public.promotion_order_signatures g
      where g.order_id = o.id))
    from public.promotion_orders o where o.id = p_order $$;
create temp table printed_a as select pg_temp.printed(a) as s from o;
set local session_replication_role = replica;
update public.detachments set name = 'pgTAP renamed site' where id = pg_temp.u(211);
update public.employees set full_name = 'PO Renamed', detachment_id = pg_temp.u(214), status = 'resigned' where id = pg_temp.u(501);
update public.promotion_order_signatories set name = 'PO Other Officer', title = 'Other';
update public.allowance_tiers set amount = amount + 100, per_guard_addl = per_guard_addl + 10;
set local session_replication_role = origin;
-- catches: a saved order that follows the live roster, officers or rates instead of keeping what was printed
select is((select pg_temp.printed(a) from o), (select s from printed_a), 'rename, transfer, exit, a new signatory and new rates leave the order as it was');

-- ----- orders typed in from papers -----------------------------------------------------------------------------------------------------------------------------
create temp table history as select count(*) as n from public.supervisor_position_history;
select pg_temp.add(611, 11), pg_temp.add(612, 12);
create temp table p as select pg_temp.save_paper(41, pg_temp.paper('1999-05-01', true, pg_temp.psite(216), pg_temp.psite(212)), '{611,612}') as r;
-- catches: a paper given a number, refused for a closed site or an old date, or not read as signed
select is((select concat_ws('|', r ->> 'result', r -> 'orders' -> 0 ->> 'order_number', o2.kind, o2.state, o2.version, o2.order_date, o2.people_listed,
                            o2.paper_fully_signed, (select count(*) from public.promotion_order_signatures g where g.order_id = o2.id),
                            (select count(*) from public.promotion_order_file_links l where l.order_id = o2.id))
             from p, public.promotion_orders o2 where o2.id = pg_temp.order_id(41)),
          'saved|paper|signed|2|1999-05-01|t|t|0|2', 'a paper with its files is saved as signed, with no number and no signature lines');
select is((select string_agg(concat_ws('/', right(s.detachment_id::text, 3), s.previous_order_id, l.name_printed, l.employee_id = pg_temp.u(501), l.amount_source,
                                       l.client_amount, l.agency_amount), ',' order by s.site_no)
             from public.promotion_order_sites s join public.promotion_order_lines l on l.site_id = s.id where s.order_id = pg_temp.order_id(41)),
          '216/PO Line One/t/not_on_paper,212/PO Line One/t/not_on_paper', 'its sites and rows are stored, with no amounts');
-- catches: a paper being taken as proof of an unbroken position
select is((select count(*) from public.supervisor_position_history), (select n from history), 'no position history is written');
-- catches: a retry after a lost answer being refused because its own files are now in use
select ok((select v ->> 'result' = 'saved' and (v ->> 'repeat')::boolean and v -> 'orders' = p.r -> 'orders'
             from p, pg_temp.save_paper(41, pg_temp.paper('1999-05-01', true, pg_temp.psite(216)), '{611,612}') v), 'the same request again returns the same order');
select is(pg_temp.find(1, 41) -> 'orders', (select r -> 'orders' from p), 'a look-up finds it');
-- catches: one request key answering for the other kind of save, or for another account
select is(concat_ws(' ', pg_temp.save_paper(31, pg_temp.paper('1999-05-01', true, pg_temp.psite(214)), '{}') #>> '{}',
                    pg_temp.create(41, pg_temp.ord('2001-03-01', pg_temp.site(214))) #>> '{}',
                    pg_temp.save_paper(41, pg_temp.paper('1999-05-01', true, pg_temp.psite(214)), '{}', 2) #>> '{}'),
          'SQLSTATE 22023 SQLSTATE 22023 SQLSTATE 42501', 'a key of the other kind or of another account is refused');

-- catches: a refused paper leaving an order, or claiming the files it was offered with
select pg_temp.add(613, 13);
create temp table before7 as select pg_temp.stock() || ' ' || pg_temp.files() as s;
select ok((select v ->> 'result' = 'taken' and (v ->> 'file_id')::uuid = pg_temp.file(611) and jsonb_array_length(v -> 'orders') = 1
             from pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(214)), '{613,611}') v), 'a file in use: taken, naming it');
select is(concat_ws(' ', pg_temp.save_paper(42, pg_temp.paper(pg_temp.today() + 1, true, pg_temp.psite(214)), '{613}') ->> 'result',
                    pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(214)), '{613,604}') ->> 'result',
                    pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(214)), '{613,999}') ->> 'result',
                    pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(299)), '{613}') ->> 'result',
                    pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(214, 599)), '{613}') ->> 'result'),
          'date_too_late not_found not_found not_found not_found', 'a future date, a gone file, site or record are refused');
-- catches: a paper line tied to a roster placeholder, which can later stand for somebody else
select ok((select v ->> 'result' = 'not_found' and pg_temp.said(v, 214)
             from pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(214, 502)), '{613}') v),
          'a line naming a roster placeholder: not found, naming the site');
select pg_temp.mark(613, null);
select is(pg_temp.save_paper(42, pg_temp.paper('1999-05-01', true, pg_temp.psite(214)), '{613}') ->> 'result', 'unreadable', 'an unreadable file is refused');
select is(pg_temp.stock() || ' ' || replace(pg_temp.files(), '613=unreadable', '613=inbox'), (select s from before7), 'and none of them wrote anything');

-- catches: a malformed paper (amounts typed in, a blank name, people both listed and not) being stored
select is(
  (select string_agg(b.name || '=' || (pg_temp.save_paper(43, b.body, '{}') #>> '{}'), ' ' order by b.n)
     from (select pg_temp.paper('1999-05-01', true, pg_temp.psite(214)) as o) g,
     lateral (values
       (1, 'amount', jsonb_set(g.o, '{sites,0,lines,0,client_amount}', '100')),
       (2, 'app_source', jsonb_set(g.o, '{sites,0,lines,0,amount_source}', '"recorded"')),
       (3, 'blank_name', jsonb_set(g.o, '{sites,0,lines,0,name_printed}', '" "')),
       (4, 'not_listed_with_line', g.o || '{"people_listed": false}'),
       (5, 'listed_without_line', jsonb_set(g.o, '{sites,0,lines}', '[]')),
       (6, 'no_site', g.o || '{"sites": []}'),
       (7, 'fully_text', g.o || '{"paper_fully_signed": "yes"}'),
       (8, 'numbered', g.o || '{"order_number": "PO-1999-0001"}')) b(n, name, body)),
  'amount=SQLSTATE 22023 app_source=SQLSTATE 22023 blank_name=SQLSTATE 22023 not_listed_with_line=SQLSTATE 22023 listed_without_line=SQLSTATE 22023 '
  || 'no_site=SQLSTATE 22023 fully_text=SQLSTATE 22023 numbered=SQLSTATE 22023', 'each malformed paper is refused as one');

-- a paper without people, its "fully signed" not answered, whose scan is already in use
select pg_temp.save_paper(44, pg_temp.paper('1999-06-01', null, jsonb_set(pg_temp.psite(215), '{lines}', '[]')) || '{"people_listed": false}', '{}');
create temp table q as select pg_temp.order_id(44) as id;
select is((select pg_temp.attach(611, array[id], true) ->> 'result' || ' ' || pg_temp.at(id) from q), 'saved waiting 2',
          'a scan in use is added to a paper saved without files; not answered, it waits');
-- catches: the answer "fully signed" not correctable, or correctable over a change the user has not seen
select is((select concat_ws(' ', pg_temp.fully(id, true, 2) ->> 'state', pg_temp.fully(id, true, 2) ->> 'result', pg_temp.fully(id, true, 3) ->> 'version',
                            pg_temp.fully(id, false, 3) ->> 'state', pg_temp.fully(id, null, 4) ->> 'version', pg_temp.fully(pg_temp.u(999), true, 1) ->> 'result')
             from q), 'signed stale 3 waiting 5 not_found', 'the answer can be given and corrected');
-- catches: a paper call on an app order, or ticks on a paper
select is((select concat_ws(' ', pg_temp.fully(o.a, true, 6) #>> '{}', pg_temp.tick(q.id, '{"1": 0}', 5) #>> '{}') from o, q),
          'SQLSTATE 22023 SQLSTATE 22023', 'each kind keeps to its own calls');
select pg_temp.cancel(id, 'pgTAP reason', 5) from q;
select is((select pg_temp.fully(id, true, 6) ->> 'result' || ' ' || pg_temp.at(id) from q), 'cancelled cancelled 6', 'a cancelled paper takes no answer');

select * from finish();
rollback;
