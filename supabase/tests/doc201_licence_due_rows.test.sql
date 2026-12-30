-- Proof for migration 20261130100000 (public.doc201_licence_due_rows, the licence list behind the Overview "License" count).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
--   P  PARITY: for the Overdue cell and every month cell of the LIVE calendar doc201_due_by_month (called as an AUTHENTICATED admin-tier
--      role, the way the Overview calls it), count(doc201_licence_due_rows over that cell's bounds) = the calendar's lesc due_count.
--      The fixtures sit among whatever else the stack holds, so parity is global; the fixture-only assertions filter on the name 'pgtaplic'.
--   M  membership: inactive status, NULL date, a pending stub (marker set) are out; a pending submission with NO marker is in and flagged;
--      include_pending brings the marker cases back with renewal_in_review.
--   B  bounds: a licence expiring today is in the current-month window (from = today) and NOT in Expired.
--   S  scope: p_all false with NULL / empty scope = no rows; one detachment = only its guards; a guard with no detachment is in "all" only.
--   O  order and paging: unique order, p_limit 1 over identical expiry + name returns each guard once, total_count = the unpaged count.
--   H  hard_copy_state, supervisor_names, search, last_notice_at (NULL until a supervisor / HR in-app notice about the current licence date was delivered).
--   G  grants: service_role only (no PUBLIC / anon / authenticated), real callers refused.
begin;
create extension if not exists pgtap with schema extensions;
select plan(64);

create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c23d00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c23d00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.eom() returns date language sql stable as $$ select (date_trunc('month', pg_temp.today()) + interval '1 month' - interval '1 day')::date $$;
create function pg_temp.u_admin() returns uuid language sql immutable as $$ select 'd0c23d00-0000-4000-b000-000000000001'::uuid $$;

insert into auth.users (id, email, aud, role) values
  (pg_temp.u_admin(), 'pgtap-lic-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23d00-0000-4000-b000-000000000002', 'pgtap-lic-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'LIC Admin' where id = pg_temp.u_admin();
update public.profiles set roles = array['guard'], status = 'active', full_name = 'LIC Guard' where id = 'd0c23d00-0000-4000-b000-000000000002';

insert into public.clients (id, name) values ('d0c23d00-0000-4000-8000-0000000000d1', 'pgTAP LIC Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP LIC D' || n, 'NCR', 'Pgtap City', 'd0c23d00-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;

-- guards (names start with 'pgtaplic' so the fixture can be isolated by search). Detachment A = d1, B = d2, none = g11.
--  1 expired long ago (A)   2 expires TODAY (A)   3 expires end of this month (B)   4 expired yesterday (A)   5 next month (A)
--  6 beyond the calendar horizon (B)   7 resigned (A)   8 NULL date (A)   9 pending STUB, marker set (A)   10 pending submission, NO marker (B)
--  11 no detachment   12 / 13 identical expiry + name (A)   14 receipt then a renewal -> stale (A)   15 receipt of the current licence (B)
--  16 pending submission WITH marker on a real record (A)   101 active supervisor of A   102 resigned supervisor of A
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code)
select pg_temp.eid(n), 'guard', case n when 7 then 'resigned' when 102 then 'resigned' else 'on_duty' end,
       case when n in (3, 6, 10, 15) then pg_temp.did(2) when n = 11 then null else pg_temp.did(1) end,
       'pgtaplic', case when n in (12, 13) then 'tie' else 'g' || n end, 'LIC-' || lpad(n::text, 3, '0')
  from unnest(array[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,101,102]) n;
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(101)), (pg_temp.did(1), pg_temp.eid(102));

create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
-- the pending-renewal cases: a record + a pending submission (+ marker), or a submission alone
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values
  (pg_temp.eid(9), pg_temp.tl(), null), (pg_temp.eid(16), pg_temp.tl(), '2020-01-01');
insert into public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
select pg_temp.eid(n), pg_temp.tl(), 'pending', '2031-01-01', 'pgtap-lic/e' || n, pg_temp.u_admin() from unnest(array[9, 10, 16]) n;
update public.employee_document_records r set pending_renewal_id = s.id
  from public.doc201_renewal_submissions s
 where s.employee_id = r.employee_id and s.file_path like 'pgtap-lic/e%' and r.employee_id in (pg_temp.eid(9), pg_temp.eid(16));

-- licence dates last, so nothing above can overwrite them
update public.employees e set license_expiry_date = v.d
  from (values (1, pg_temp.today() - 400), (2, pg_temp.today()), (3, pg_temp.eom()), (4, pg_temp.today() - 1),
               (5, (date_trunc('month', pg_temp.today()) + interval '1 month' + interval '4 days')::date),
               (6, pg_temp.today() + 1100), (7, pg_temp.today() + 10), (9, pg_temp.today() + 20), (10, pg_temp.today() + 37),
               (11, pg_temp.today() + 40), (12, pg_temp.today() + 60), (13, pg_temp.today() + 60), (14, pg_temp.today() + 50),
               (15, pg_temp.today() + 55), (16, pg_temp.today() + 30)) v(n, d)
 where e.id = pg_temp.eid(v.n);

-- receipts: g14 (then renewed -> stale) and g15 (current)
create function pg_temp.rcv(emp int) returns text language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), 'lesc', 'received', pg_temp.today(), null,
       (select license_generation from public.employees where id = pg_temp.eid(emp)), null, null, pg_temp.u_admin(), pg_temp.today()) ->> 'status' $$;
do $$ begin
  if pg_temp.rcv(14) <> $q$ok$q$ or pg_temp.rcv(15) <> $q$ok$q$ then raise exception $q$fixture receipt failed$q$; end if;
end $$;
update public.employees set license_expiry_date = pg_temp.today() + 51 where id = pg_temp.eid(14);   -- a renewal: the receipt is now for an older generation

-- the list, as the service role would call it (all rows, fixture only unless told otherwise)
create function pg_temp.rows_(p_from date, p_to date, p_expired boolean, p_pending boolean, p_scope uuid[], p_all boolean, p_search text, p_sort text, p_limit int, p_offset int)
  returns table (employee_id uuid, full_name text, guard_code text, status text, detachment_id uuid, detachment_name text, supervisor_names text[],
    licence_expiry_date date, renewal_in_review boolean, submission_marker_missing boolean, hard_copy_state text, last_notice_at timestamptz, total_count bigint)
  language sql as
  $$ select * from public.doc201_licence_due_rows(pg_temp.today(), p_from, p_to, p_expired, p_pending, p_scope, p_all, p_search, p_sort, p_limit, p_offset) $$;
create function pg_temp.fx(p_pending boolean default false) returns text language sql as
  $$ select coalesce(string_agg(replace(guard_code, 'LIC-', ''), ',' order by guard_code), '') from pg_temp.rows_(null, null, false, p_pending, null, true, 'pgtaplic', 'expiry:asc', 1000, 0) $$;

-- ---- P. parity with the live calendar --------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23d00-0000-4000-b000-000000000001","role":"authenticated"}', true);
select set_config('pgtap.cal', (select coalesce(jsonb_object_agg(month, due_count), '{}'::jsonb)::text from public.doc201_due_by_month(pg_temp.today(), 6) where doc_key = 'lesc'), true);
reset role;

create function pg_temp.cal(m text) returns bigint language sql stable as $$ select coalesce((current_setting('pgtap.cal')::jsonb ->> m)::bigint, 0) $$;
create function pg_temp.cell(m text) returns bigint language sql as
  $$ select count(*) from pg_temp.rows_(
       case when m = 'overdue' then null else greatest((m || '-01')::date, pg_temp.today()) end,
       case when m = 'overdue' then null else ((m || '-01')::date + interval '1 month' - interval '1 day')::date end,
       m = 'overdue', false, null, true, null, 'expiry:asc', 100000, 0) $$;

select ok(pg_temp.cal('overdue') >= 2, 'P0. the calendar sees the fixture backlog (at least g1 and g4 overdue)');
select is(pg_temp.cell('overdue'), pg_temp.cal('overdue'), 'P1. Overdue cell: list count = calendar lesc count');
select is(pg_temp.cell(to_char(pg_temp.today(), 'YYYY-MM')), pg_temp.cal(to_char(pg_temp.today(), 'YYYY-MM')), 'P2. current-month cell (from today): list = calendar');
select is(pg_temp.cell(to_char(pg_temp.today() + interval '1 month', 'YYYY-MM')), pg_temp.cal(to_char(pg_temp.today() + interval '1 month', 'YYYY-MM')), 'P3. month +1: list = calendar');
select is(pg_temp.cell(to_char(pg_temp.today() + interval '2 month', 'YYYY-MM')), pg_temp.cal(to_char(pg_temp.today() + interval '2 month', 'YYYY-MM')), 'P4. month +2: list = calendar');
select is(pg_temp.cell(to_char(pg_temp.today() + interval '3 month', 'YYYY-MM')), pg_temp.cal(to_char(pg_temp.today() + interval '3 month', 'YYYY-MM')), 'P5. month +3: list = calendar');
select is(pg_temp.cell(to_char(pg_temp.today() + interval '4 month', 'YYYY-MM')), pg_temp.cal(to_char(pg_temp.today() + interval '4 month', 'YYYY-MM')), 'P6. month +4: list = calendar');
select is(pg_temp.cell(to_char(pg_temp.today() + interval '5 month', 'YYYY-MM')), pg_temp.cal(to_char(pg_temp.today() + interval '5 month', 'YYYY-MM')), 'P7. month +5: list = calendar');
select is((select sum(v::bigint)::bigint from jsonb_each_text(current_setting('pgtap.cal')::jsonb) j(k, v)),
          (select count(*) from pg_temp.rows_(null, ((date_trunc('month', pg_temp.today()) + interval '6 month' - interval '1 day')::date), false, false, null, true, null, null, 100000, 0)),
          'P8. all cells together = every listed licence up to the calendar horizon');
select is((select count(*) from pg_temp.rows_(pg_temp.today(), pg_temp.eom(), false, false, null, true, 'pgtaplic', null, 100, 0) where employee_id = pg_temp.eid(2)), 1::bigint,
          'P9. fixture check: the licence expiring today is in the current-month cell');

-- ---- M. membership ------------------------------------------------------------------------------------------------------------------
select is(pg_temp.fx(), '001,002,003,004,005,006,010,011,012,013,014,015',
          'M1. population: a resigned guard (7), a NULL date (8) and a marker-carrying pending stub (9, 16) are out; a pending submission with no marker (10) is in');
select is(pg_temp.fx(true), '001,002,003,004,005,006,009,010,011,012,013,014,015,016', 'M2. include_pending adds back the two guards whose record carries a pending marker');
select is((select renewal_in_review from pg_temp.rows_(null, null, false, true, null, true, 'LIC-016', null, 10, 0)), true, 'M3. g16 (marker set) shows renewal_in_review');
select is((select submission_marker_missing from pg_temp.rows_(null, null, false, true, null, true, 'LIC-016', null, 10, 0)), false, 'M4. ... and is not flagged marker-missing');
select is((select renewal_in_review from pg_temp.rows_(null, null, false, false, null, true, 'LIC-010', null, 10, 0)), false, 'M5. g10 (pending submission, no marker) is not "in review" ...');
select is((select submission_marker_missing from pg_temp.rows_(null, null, false, false, null, true, 'LIC-010', null, 10, 0)), true, 'M6. ... it is flagged marker-missing (counted for parity, flagged for the list)');
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', null, 100, 0) where submission_marker_missing), 1::bigint, 'M7. only g10 is flagged');
select is((select detachment_name from pg_temp.rows_(null, null, false, false, null, true, 'LIC-011', null, 10, 0)), null, 'M8. a guard with no detachment is listed with a NULL detachment (all-scope)');

-- ---- B. bounds ------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by guard_code) from pg_temp.rows_(null, null, true, false, null, true, 'pgtaplic', null, 100, 0)), '001,004',
          'B1. Expired = strictly before today: g1 and g4, never g2 (expires today)');
select is((select count(*) from pg_temp.rows_(pg_temp.today(), pg_temp.eom(), false, false, null, true, 'pgtaplic', null, 100, 0) where employee_id = pg_temp.eid(2)), 1::bigint,
          'B2. from = today keeps the licence expiring today in the current-month list');
select is((select count(*) from pg_temp.rows_(pg_temp.today() + 1, pg_temp.eom(), false, false, null, true, 'pgtaplic', null, 100, 0) where employee_id = pg_temp.eid(2)), 0::bigint,
          'B3. from = tomorrow drops it (bounds are inclusive on both ends)');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by guard_code) from pg_temp.rows_(pg_temp.today() - 1, pg_temp.today(), false, false, null, true, 'pgtaplic', null, 100, 0)),
          case when pg_temp.today() = pg_temp.eom() then '002,003,004' else '002,004' end,   -- g3 expires at the end of this month: on the last day that is today
          'B4. an inclusive from/to window of yesterday..today returns both ends');

-- ---- S. scope -----------------------------------------------------------------------------------------------------------------------
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, false, null, null, 100, 0)), 0::bigint, 'S1. p_all false + NULL scope = no rows, never all');
select is((select count(*) from pg_temp.rows_(null, null, false, false, '{}'::uuid[], false, null, null, 100, 0)), 0::bigint, 'S2. p_all false + empty scope = no rows');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by guard_code) from pg_temp.rows_(null, null, false, false, array[pg_temp.did(2)], false, 'pgtaplic', null, 100, 0)), '003,006,010,015',
          'S3. scope = detachment B: only B guards');
select is((select count(*) from pg_temp.rows_(null, null, false, false, array[pg_temp.did(1)], false, 'pgtaplic', null, 100, 0) where detachment_id is distinct from pg_temp.did(1)), 0::bigint,
          'S4. scope = detachment A: nothing outside A, and no NULL-detachment guard');
select is((select count(*) from pg_temp.rows_(null, null, false, false, array[pg_temp.did(2)], true, 'pgtaplic', null, 100, 0)), 12::bigint, 'S5. p_all true ignores the scope array (the admin gate decides)');

-- ---- O. order and paging ---------------------------------------------------------------------------------------------------------------
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:asc', 100, 0)) x),
          '001,004,002,003,005,010,011,014,015,012,013,006', 'O1. expiry:asc; the identical expiry + name pair (12, 13) is ordered by employee_id');
select is((select replace(guard_code, 'LIC-', '') from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:desc', 1, 0)), '006', 'O2. expiry:desc puts the farthest first');
select is((select replace(guard_code, 'LIC-', '') from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'name:desc', 1, 0)), '012', 'O3. name:desc: the "tie, pgtaplic" names come first, the lower employee_id of the two first');
select is((select detachment_name from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'detachment:asc', 100, 0) limit 1), 'pgTAP LIC D1', 'O4. detachment:asc starts at D1');
select is((select guard_code from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'detachment:desc', 100, 0) limit 1), 'LIC-003', 'O5. detachment:desc: D2 first, then its earliest licence');
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'bogus; drop table x', 100, 0)), 12::bigint, 'O6. an unknown sort falls back to expiry:asc and is harmless');
select is((select count(distinct employee_id) from generate_series(0, 11) i, lateral pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:asc', 1, i)), 12::bigint,
          'O7. p_limit 1 pages over 12 guards (two identical expiry + name) return each guard exactly once');
select is((select count(*) from generate_series(0, 11) i, lateral pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'name:asc', 1, i)), 12::bigint, 'O8. ... and 12 pages in all, none empty');
select is((select total_count from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:asc', 5, 5) limit 1), 12::bigint, 'O9. total_count is the unpaged count on a middle page');
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:asc', 5, 10)), 2::bigint, 'O10. the last page holds the remainder');

-- O12-O20 (#2620): sort by Code, Status, Renewal, Hard copy. Statuses: g5 borrowed, g3 suspended, the rest on_duty. Ties fall to expiry asc.
update public.employees set status = 'borrowed' where id = pg_temp.eid(5);
update public.employees set status = 'suspended' where id = pg_temp.eid(3);
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'code:asc', 100, 0)) x), '001,002,003,004,005,006,010,011,012,013,014,015', 'O12. code:asc orders by guard code');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'code:desc', 100, 0)) x), '015,014,013,012,011,010,006,005,004,003,002,001', 'O13. code:desc reverses it');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'status:asc', 100, 0)) x), '005,001,004,002,010,011,014,015,012,013,006,003', 'O14. status:asc: borrowed, on_duty (by expiry), suspended');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'status:desc', 100, 0)) x), '003,001,004,002,010,011,014,015,012,013,006,005', 'O15. status:desc: suspended first, borrowed last, the on_duty guards keep expiry order');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, true, null, true, 'pgtaplic', 'renewal:asc', 2, 0)) x), '009,016', 'O16. renewal:asc puts the guards with a renewal in review first (g9, g16 once pending is included)');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, true, null, true, 'pgtaplic', 'renewal:desc', 2, 12)) x), '009,016', 'O17. renewal:desc puts them last');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'hard_copy:asc', 100, 0)) x), '001,004,002,003,005,010,011,014,012,013,006,015', 'O18. hard_copy:asc: "No hard copy" (missing, stale g14) by expiry, then received (g15)');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'hard_copy:desc', 100, 0)) x), '015,001,004,002,003,005,010,011,014,012,013,006', 'O19. hard_copy:desc: received (g15) first');
select is((select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'hardcopy:asc', 100, 0)) x), (select string_agg(replace(guard_code, 'LIC-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:asc', 100, 0)) x), 'O20. a key outside the allowlist (here the misspelt hardcopy) is the default expiry:asc, not an error');
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic', 'expiry:asc', null, 0)), 12::bigint, 'O11. p_limit NULL = every row (no cap)');

-- ---- H. columns, search -------------------------------------------------------------------------------------------------------------------------
select is((select hard_copy_state from pg_temp.rows_(null, null, false, false, null, true, 'LIC-015', null, 10, 0)), 'received', 'H1. a receipt of the current licence = received');
select is((select hard_copy_state from pg_temp.rows_(null, null, false, false, null, true, 'LIC-014', null, 10, 0)), 'stale', 'H2. a receipt of an older licence (renewed since) = stale');
select is((select hard_copy_state from pg_temp.rows_(null, null, false, false, null, true, 'LIC-002', null, 10, 0)), 'missing', 'H3. no receipt = missing');
select is((select supervisor_names from pg_temp.rows_(null, null, false, false, null, true, 'LIC-002', null, 10, 0)), array['g101, pgtaplic'], 'H4. supervisors of the guard''s detachment, a permanently out one left out');
select is((select supervisor_names from pg_temp.rows_(null, null, false, false, null, true, 'LIC-003', null, 10, 0)), array[]::text[], 'H5. a detachment with no supervisor = an empty array');
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, true, 'pgTAP LIC D2', null, 100, 0) where employee_id = pg_temp.eid(3)), 1::bigint, 'H6. search matches the detachment name');
select is((select count(*) from pg_temp.rows_(null, null, false, false, null, true, 'pgtaplic%', null, 100, 0)), 0::bigint, 'H7. a LIKE wildcard in the search is literal');
select is((select count(*) from pg_temp.rows_(null, null, false, true, null, true, null, null, 100000, 0) where last_notice_at is not null), 0::bigint, 'H8. last_notice_at is NULL on every row while no notice was delivered');
-- a delivered oversight in-app member (the notices migration 20261203100000 writes these) sets it; a guard-audience, email or older-licence-date member does not
insert into public.doc201_licence_notice_outbox (id, stage, recipient_role, recipient_user_id, detachment_id, channel, batch_key, batch_day, state, sent_at, notification_id)
overriding system value
values (900001, 'expired', 'supervisor', pg_temp.u_admin(), pg_temp.did(1), 'in_app', 'cron:2026-01-01:d0c23d00-0000-4000-a000-000000000001', pg_temp.today(), 'sent', now(), gen_random_uuid());
insert into public.doc201_licence_notice_members (outbox_id, employee_id, stage, licence_expiry_date, license_generation, audience, delivered_at, delivered_day)
select 900001, pg_temp.eid(1), 'expired', (select license_expiry_date from public.employees where id = pg_temp.eid(1)), null::uuid, 'oversight', now() - interval '3 hours', pg_temp.today()
union all
select 900001, pg_temp.eid(4), 'expired', (select license_expiry_date from public.employees where id = pg_temp.eid(4)) - 1, null, 'oversight', now(), pg_temp.today()
union all
select 900001, pg_temp.eid(12), 'expired', (select license_expiry_date from public.employees where id = pg_temp.eid(12)), null, 'guard', now(), pg_temp.today();
select is((select count(*) from pg_temp.rows_(null, null, false, true, null, true, null, null, 100000, 0) where last_notice_at is not null), 1::bigint,
          'H9. only a delivered oversight in-app member about the CURRENT licence date sets last_notice_at (not an older date, not the guard audience)');
select ok((select last_notice_at between now() - interval '4 hours' and now() - interval '2 hours' from pg_temp.rows_(null, null, false, false, null, true, 'LIC-001', null, 10, 0)),
          'H10. ... for g1 it is the member''s delivered_at');

-- ---- G. grants --------------------------------------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('authenticated', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'), 'G1. authenticated cannot execute');
select ok(not has_function_privilege('anon', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'), 'G2. anon cannot execute');
select ok(has_function_privilege('service_role', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'), 'G3. service_role can execute');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure and a.grantee = 0),
          'G4. no PUBLIC grant');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23d00-0000-4000-b000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select * from public.doc201_licence_due_rows(current_date, null, null, false, false, null, true, null, null, 10, 0) $$, '42501', null, 'G5. an admin-tier session cannot call it directly (the server gate does)');
select set_config('request.jwt.claims', '{"sub":"d0c23d00-0000-4000-b000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select * from public.doc201_licence_due_rows(current_date, null, null, false, false, null, true, null, null, 10, 0) $$, '42501', null, 'G6. nor a guard session');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_licence_due_rows(current_date, null, null, false, false, null, true, null, null, 10, 0) $$, '42501', null, 'G7. nor anon');
reset role;

select * from finish();
rollback;
