-- Promotion orders: pgTAP for making orders, finding them again, cancelling and waving off a change (20270416100100). Rights are in
-- promotion_order_access.test.sql, two overlapping saves in scripts/sql-arms/20270416100100-promotion-order-races.mjs.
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

select * from finish();
rollback;
