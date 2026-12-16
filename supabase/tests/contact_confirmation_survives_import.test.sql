-- Proof for 20270217100000 / 20270217100100 / 20270217100200, run by `supabase test db`.
--   1. the roster import keeps a contact number an admin replaced at link time (a row in employee_contact_confirmations) by the guard-form rule: the confirmation must fall
--      AFTER the export day the old site's value was first seen; a confirmation on that day, before it, or in the future protects nothing; the newer of the Accessibility form and the
--      link counts; civil status is NOT protected by a link confirmation; the comma-value branch (the app holds two numbers, the sheet's first number equals the first) reads the same time.
--      (The link RPC's own write of the row, and its absence on every other path, is asserted in link_account_to_employee_atomic.test.sql.)
--   2. accessibility_old_site_differences_list (contact rows here; section 5 covers civil status and address): an active admin sees exactly the guards whose newest-run old-site number differs from the number on file (an equal number in another format,
--      a blank number and a number the import just overwrote are not listed), with where the number came from and whether the next import keeps it; a non-admin, an inactive admin and
--      an unknown actor get one not_allowed row; the page is cut in SQL and every row carries the total.
--   3. accessibility_contact_use_old_site: writes the old site's number (history row names the actor) for an admin with the HR edit right; refuses a stale seen number (app or old site),
--      a guard that is not listed, an admin without the HR edit right, a non-admin and an inactive admin, each leaving the number as it was.
--   4. the snapshot both RPCs read is the newest run that finished ok (an open run's chunks neither hide guards nor feed the write); a two-number cell is listed and written as its first number;
--      a link's number HR has since edited is not shown as the source; a link newer than the run's own write releases the run's ownership of a number it filled (import section).
--   5. (20270218100000) per-field rows: civil status and address differences list as their own rows (blank app address listed, blank app civil status not, normalised-equal / no-value / unreadable /
--      superseded cells not), with source and will_keep per field; accessibility_civil_use_old_site allow + deny (stale app, stale old, not listed, superseded, no HR edit right, non-admin).
--   6. (20270219100000) an address is compared as the word set of street + city together (same words split differently, one side's words inside the other's, case / punctuation: not listed;
--      truly different or a blank app address: listed; a newer run's subset row supersedes); the field filter (own rows, own total, paging inside it, unknown field, deny); the per-field counts;
--      a page with no data row is one no_rows row that keeps the counts.
--   7. (20270219100300) the list's speed: the word helper is not run for rows whose address is equal after normalising (call count, not a timing), and the answer equals the plain word rule on odd-space /
--      no-value / split / subset rows.
--   8. (20270222120100) a number keeps its repeats (a changed number that already appears elsewhere is listed) while every other word counts once (a place name written in both the street and
--      the city cell adds nothing); the app's barangay and province are compared and shown; a newer run whose words equal the app's supersedes the row, one that differs in a repeated number does not.
--      (20270222130000) the app's province counts only next to its city (it is not a word the old site lacks, and it never stands in for the city); a barangay number is its own kind of word and
--      counts once per side (typed in the street and the barangay cell, with or without 'No'), never matched by a lot, house or zone number; the same rule decides a newer run's supersede.
--      (round 1) the bare-number fallback stops when the untagged side names a barangay; a street word hides no changed city next to a province (the app without a province is judged as before).
-- Synthetic fixtures only (obviously fake phones 0900..., guard codes CCI-nnn, .invalid addresses); everything rolls back. The import creates ON COMMIT DROP temp tables, so
-- pg_temp.go() drops them after each call.
begin;
create extension if not exists pgtap with schema extensions;
select plan(197);

-- ---- fixtures ------------------------------------------------------------------------------------------------------
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('d1d1d1d1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $f$ select ('d2d2d2d2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.code(n int) returns text language sql immutable as $f$ select 'CCI-' || lpad(n::text, 3, '0') $f$;
create function pg_temp.d1() returns date language sql immutable as $f$ select date '2026-01-05' $f$;
create function pg_temp.pht(p_d date, p_plus interval) returns timestamptz language sql immutable as $f$ select (p_d::timestamp + p_plus) at time zone 'Asia/Manila' $f$;

-- accounts: u1 = the guards' shared login; admins u11 (hr), u12 (accounting: read-only on human-resources), u13 (hr, but inactive), u14 (a guard), u15 (super admin)
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-cci-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from unnest(array[1, 11, 12, 13, 14, 15]) n;
update public.profiles set status = 'active' where id = pg_temp.u(1);
update public.profiles set status = 'active', roles = array['admin'], admin_classifications = array['hr'] where id = pg_temp.u(11);
update public.profiles set status = 'active', roles = array['admin'], admin_classifications = array['accounting'] where id = pg_temp.u(12);
update public.profiles set status = 'pending', roles = array['admin'], admin_classifications = array['hr'] where id = pg_temp.u(13);
update public.profiles set status = 'active', roles = array['guard'] where id = pg_temp.u(14);
update public.profiles set status = 'active', roles = array['admin', 'super_admin'] where id = pg_temp.u(15);
delete from public.admin_section_restrictions where section_key = 'human-resources';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'human-resources', 'write');
-- the guards share one login on purpose (the report-owner rule is under test); the one-holder-per-account trigger would refuse that
do $$ begin
  if exists (select 1 from pg_trigger where tgname = 'trg_employees_one_holder_per_account' and tgrelid = 'public.employees'::regclass) then
    alter table public.employees disable trigger trg_employees_one_holder_per_account;
  end if;
end $$;

create function pg_temp.mk(n int, p_contact text, p_civil text) returns void language plpgsql as $f$
begin
  -- street / city equal the old site's (pg_temp.row below), so the address rows of the per-field list stay out of sections 1-3
  insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date, contact_number, civil_status, street, city, user_id)
  values (pg_temp.eid(n), 'guard', 'reserve', 'Test', 'Guard' || lpad(n::text, 3, '0'), pg_temp.code(n), date '2024-01-01', p_contact, p_civil, '1 Test Street', 'Testville', pg_temp.u(1));
end $f$;
create function pg_temp.conf(n int, p_at timestamptz) returns void language plpgsql as $f$
begin
  -- the link stores the number it put on file
  insert into public.employee_contact_confirmations (employee_id, contact_number, confirmed_at, confirmed_by, source)
  values (pg_temp.eid(n), (select contact_number from public.employees where id = pg_temp.eid(n)), p_at, pg_temp.u(11), 'account_link');
end $f$;
create function pg_temp.rep(n int, p_at timestamptz) returns void language plpgsql as $f$
begin
  -- the report stores the number the guard submitted: the one on file now
  insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes, contact_number)
  values (pg_temp.eid(n), pg_temp.u(1), p_at, false, (select contact_number from public.employees where id = pg_temp.eid(n)));
end $f$;
create function pg_temp.row(p_code text, p_contact text, p_civil text, p_os_contact text, p_os_civil text) returns jsonb language sql immutable as $f$
  select jsonb_strip_nulls(jsonb_build_object('guard_code', p_code, 'contact_number', p_contact, 'civil_status', p_civil,
    'old_site_contact', p_os_contact, 'old_site_civil_status', p_os_civil, 'old_site_street', '1 Test Street', 'old_site_city', 'Testville'))
$f$;
create function pg_temp.go(p jsonb, p_apply boolean, p_day date, p_run bigint) returns jsonb language plpgsql as $f$
declare v jsonb;
begin
  v := public._reseed_employees_run(p, p_apply, p_day, p_run);
  drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
  return v;
end $f$;
create function pg_temp.phone(n int) returns text language sql as $f$ select contact_number from public.employees where id = pg_temp.eid(n) $f$;
create function pg_temp.civil(n int) returns text language sql as $f$ select civil_status from public.employees where id = pg_temp.eid(n) $f$;
create temp table t_res (k text primary key, r jsonb);

-- the sheet says 0900000000x for every guard below; the app holds 09000000001 unless noted. Export day D = 2026-01-05.
select pg_temp.mk(1, '09000000001', 'single');   select pg_temp.conf(1, pg_temp.pht(pg_temp.d1(), interval '3 days'));            -- 1: link confirmation after D
select pg_temp.mk(2, '09000000001', 'single');   select pg_temp.conf(2, pg_temp.pht(pg_temp.d1(), interval '23 hours 59 minutes')); -- 2: link confirmation ON day D
select pg_temp.mk(3, '09000000001', 'single');   select pg_temp.conf(3, pg_temp.pht(pg_temp.d1(), interval '-2 days'));              -- 3: link confirmation before D
select pg_temp.mk(4, '09000000001', 'single');   select pg_temp.conf(4, pg_temp.pht(pg_temp.d1(), interval '3 days'));            -- 4: link confirmation after D; civil status differs too
select pg_temp.mk(5, '09000000001', 'single');   select pg_temp.rep(5, pg_temp.pht(pg_temp.d1(), interval '3 days'));              -- 5: the guard's own form after D (the old rule)
select pg_temp.mk(6, '09000000001', 'single');   select pg_temp.rep(6, pg_temp.pht(pg_temp.d1(), interval '23 hours'));            -- 6: form ON day D, link confirmation after D: the newer counts
select pg_temp.conf(6, pg_temp.pht(pg_temp.d1(), interval '4 days'));
select pg_temp.mk(7, '09000000001', 'single');   select pg_temp.conf(7, now() + interval '30 days');                              -- 7: a confirmation dated in the future
select pg_temp.mk(8, '09000000001, 09000000005', 'single'); select pg_temp.conf(8, pg_temp.pht(pg_temp.d1(), interval '3 days')); -- 8: two numbers, the sheet's equals the first, confirmed
select pg_temp.mk(9, '09000000001, 09000000005', 'single');                                                                       -- 9: the same, never confirmed
select pg_temp.mk(10, '+63 900 000 0010', 'single');                                                                              -- 10: equal in another format (never listed)
select is((select count(*)::int from public.employees where guard_code like 'CCI-%'), 10, 'fixture: 10 synthetic guards');

-- ---- 1. the import --------------------------------------------------------------------------------------------------------
insert into public.roster_import_runs (run_day, started_at, covered_through) values (pg_temp.d1(), pg_temp.pht(pg_temp.d1(), interval '0'), pg_temp.d1());
create temp table t_run as select run_id as id from public.roster_import_runs order by run_id desc limit 1;
create temp table t_payload as select jsonb_build_array(
  pg_temp.row(pg_temp.code(1), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(2), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(3), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(4), '09000000002', 'married', '09000000002', 'Married'),
  pg_temp.row(pg_temp.code(5), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(6), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(7), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(8), '09000000001', null, '09000000001', null),
  pg_temp.row(pg_temp.code(9), '09000000001', null, '09000000001', null),
  pg_temp.row(pg_temp.code(10), '09000000010', null, '09000000010', null)) as p;
insert into t_res select 'apply', pg_temp.go((select p from t_payload), true, pg_temp.d1(), (select id from t_run));
-- the next four rows fail on the pre-change import (a link confirmation protected nothing): guard 1 would be overwritten with 09000000002
select is(pg_temp.phone(1), '09000000001', 'case 1: a link-time number confirmed after the export day survives the import (catches: the import ignoring employee_contact_confirmations)');
select is(pg_temp.phone(4), '09000000001', 'case 4: the same for a guard whose civil status also differs');
select is(pg_temp.civil(4), 'married', 'case 4: civil status is NOT protected by a link confirmation (the sheet''s value is written; catches: the confirmation leaking into civil_protected)');
select is(pg_temp.phone(2), '09000000002', 'case 2: a link confirmation ON the export day protects nothing (the export-day limit stays)');
select is(pg_temp.phone(3), '09000000002', 'case 3: a link confirmation before the export day protects nothing');
select is(pg_temp.phone(5), '09000000001', 'case 5: the guard''s own form after the export day still protects (the accessibility rule is unchanged)');
select is(pg_temp.phone(6), '09000000001', 'case 6: the form on the export day does not protect, but the later link confirmation does (the newer of the two counts)');
select is(pg_temp.phone(7), '09000000002', 'case 7: a confirmation dated in the future protects nothing');
select is(pg_temp.phone(8), '09000000001, 09000000005', 'case 8: two numbers on file, the sheet''s first number equal, link-confirmed: the app''s text is kept (comma-value branch)');
select is(pg_temp.phone(9), '09000000001', 'case 9: the same without a confirmation: the app''s second number is dropped, the sheet wins (positive arm of case 8)');
select is(pg_temp.phone(10), '09000000010', 'case 10: an equal number in another format: the import writes the sheet''s spelling (the list test below proves it is not listed as different)');
select is((select (r->'protected_by_confirmation'->>'contact_number')::int from t_res where k = 'apply'), 4, 'the run counts the four protected numbers (guards 1, 4, 5, 6)');
select is((select (r->'protected_by_confirmation'->>'civil_status')::int from t_res where k = 'apply'), 0, 'the run counts no protected civil status');

-- the import is complete: the list and the accept RPC read only a run that finished ok
update public.roster_import_runs set finished_at = pg_temp.pht(pg_temp.d1(), interval '1 hour'), ok = true where run_id = (select id from t_run);

-- a later chunk of the SAME run: chunk 1 fills a blank number with A, a link then stores A as a confirmation (after the run's write), chunk 2 of a split duplicate pair supplies C.
-- Before the fix the run still "owned" A (only a guard report released it), so C overwrote the confirmed A. This run stays open: the list below must ignore it (see 3).
insert into public.roster_import_runs (run_day, started_at, covered_through) values (pg_temp.d1(), pg_temp.pht(pg_temp.d1(), interval '2 days'), pg_temp.d1());
create temp table t_run2 as select run_id as id from public.roster_import_runs order by run_id desc limit 1;
select pg_temp.mk(12, null, 'single');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(12), '09000000021', null, '09000000021', null)), true, pg_temp.d1(), (select id from t_run2));
select pg_temp.conf(12, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(12), '09000000022', null, '09000000022', null)), true, pg_temp.d1(), (select id from t_run2));
select is(pg_temp.phone(12), '09000000021', 'case 12: a link confirmation newer than the run''s own write releases the run''s ownership, so a later chunk does not overwrite the confirmed number (catches: contact_owned reading accessibility reports only)');

-- ---- 2. the list ------------------------------------------------------------------------------------------------------------
create function pg_temp.lst(p_actor uuid, p_limit int default null, p_offset int default 0) returns table (code text, total int, n text, src text, will_keep boolean, old text, app text, det text)
language sql as $f$
  select l.code, l.total_count, l.guard_code, l.app_source, l.will_keep, l.old_site_value, l.app_value, l.detachment_name from public.accessibility_old_site_differences_list(p_actor, null, p_limit, p_offset) l
$f$;
select is((select string_agg(n, ',' order by n) from pg_temp.lst(pg_temp.u(11))), 'CCI-001,CCI-004,CCI-005,CCI-006',
          'list (allow): an active admin sees exactly the guards whose number the import left different from the old site (1, 4, 5, 6 kept; 2, 3, 7, 9 were overwritten, 8 and 10 never differed)');
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-001'), 'account_link', 'list: guard 1 came from the link');
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-005'), 'guard', 'list: guard 5 came from the guard''s own form');
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-006'), 'account_link', 'list: guard 6: the link is newer than the form, so the link is the source');
select is((select bool_and(will_keep) from pg_temp.lst(pg_temp.u(11))), true, 'list: every listed number is one the next import keeps');
select is((select old from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-001'), '09000000002', 'list: the old site''s number is shown');
select is((select (select count(*)::int from pg_temp.lst(pg_temp.u(11))) = (select max(total) from pg_temp.lst(pg_temp.u(11)))), true, 'list: every row carries the size of the whole view');
select is((select count(*)::int from pg_temp.lst(pg_temp.u(11), 2, 0)), 2, 'list: the page is cut in SQL (limit 2)');
select is((select max(total) from pg_temp.lst(pg_temp.u(11), 2, 0)), 4, 'list: a cut page still reports the whole view''s size');
select is((select string_agg(n, ',' order by n) from pg_temp.lst(pg_temp.u(11), 2, 2)), 'CCI-005,CCI-006', 'list: the next page continues in the same unique order');
select is((select count(*)::int from pg_temp.lst(pg_temp.u(11), 2, 10) where code = 'ok'), 0, 'list: an offset past the end returns no data rows (the one no_rows row is checked in section 6)');
-- deny: non-admin, inactive admin, unknown actor each get ONE not_allowed row and no data
select is((select string_agg(code, ',') from pg_temp.lst(pg_temp.u(14))), 'not_allowed', 'list (deny): a guard account gets one not_allowed row');
select is((select string_agg(code, ',') from pg_temp.lst(pg_temp.u(13))), 'not_allowed', 'list (deny): an inactive admin gets one not_allowed row');
select is((select string_agg(code, ',') from pg_temp.lst(pg_temp.u(99))), 'not_allowed', 'list (deny): an unknown actor gets one not_allowed row');
select is((select count(*)::int from pg_temp.lst(pg_temp.u(12)) where code = 'ok'), 4, 'list (allow): an admin without the HR edit right may still READ the list');
-- a number that is NOT kept shows will_keep = false (a number the sheet will overwrite): an unconfirmed guard whose snapshot differs
select pg_temp.mk(11, '09000000011', 'single');
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run), pg_temp.eid(11), '09000000012', pg_temp.d1(), pg_temp.d1());
select is((select will_keep from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-011'), false, 'list: an unconfirmed number is shown as one the next import overwrites');
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-011'), 'other', 'list: no confirmation at all reads as other');
-- the snapshot is the newest run that FINISHED ok: the open run above (it holds guard 12 and, here, a provisional number for guard 11) neither hides the other guards nor feeds the accept RPC
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run2), pg_temp.eid(11), '09000000099', pg_temp.d1(), pg_temp.d1());
select is((select old from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-011'), '09000000012', 'list: an open import run''s provisional number does not replace the last finished run''s (catches: max(import_run_id) over every run)');
select is((select count(*)::int from pg_temp.lst(pg_temp.u(11)) where n in ('CCI-001', 'CCI-004', 'CCI-005', 'CCI-006')), 4, 'list: guards missing from an open run''s chunks stay listed (catches: the page going quiet while an import runs)');
select is((select count(*)::int from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-012'), 0, 'list: a guard that only an open run has seen is not listed');
-- B4: a cell with two numbers lists, and is written as, the first one (what the dialog promises is what is saved)
select pg_temp.mk(13, '09000000031', 'single');
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run), pg_temp.eid(13), '09000000032, 09000000033', pg_temp.d1(), pg_temp.d1());
select is((select old from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-013'), '09000000032', 'list: a two-number old-site cell shows the number a write stores (catches: the dialog promising both numbers)');
-- B5: a link's number HR has since edited is not the source of the number on file
select pg_temp.mk(14, '09000000041', 'single');
insert into public.employee_contact_confirmations (employee_id, contact_number, confirmed_at, confirmed_by, source)
values (pg_temp.eid(14), '09000000040', clock_timestamp() - interval '1 hour', pg_temp.u(11), 'account_link');
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run), pg_temp.eid(14), '09000000042', pg_temp.d1(), pg_temp.d1());
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-014'), 'other', 'list: a number HR typed after the link is not labelled as set at the link (catches: the source chosen by timestamps alone)');
select is((select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) l where l.guard_code = 'CCI-014' and l.app_source_at is null), 1, 'list: and it carries no confirmation date');
-- R2-B1: a guard's report of another number is not the source of a number HR typed later
select pg_temp.mk(16, '09000000063', 'single');
insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes, contact_number)
values (pg_temp.eid(16), pg_temp.u(1), pg_temp.pht(pg_temp.d1(), interval '3 days'), false, '09000000061');
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run), pg_temp.eid(16), '09000000062', pg_temp.d1(), pg_temp.d1());
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-016'), 'other', 'list: a number HR typed after the guard''s report of another number is not labelled as confirmed by the guard (catches: any report counting as the source)');
select is((select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) l where l.guard_code = 'CCI-016' and l.app_source_at is null), 1, 'list: and it carries no confirmation date');
-- R3-B2: a no-value app number ('N/A') and a report that gave no number are not a match, so the guard is not the source
select pg_temp.mk(17, 'N/A', 'single');
insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes, contact_number)
values (pg_temp.eid(17), pg_temp.u(1), pg_temp.pht(pg_temp.d1(), interval '3 days'), false, null);
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run), pg_temp.eid(17), '09000000072', pg_temp.d1(), pg_temp.d1());
select is((select src from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-017'), 'other', 'list: a no-value app number and a report with no number is not labelled as confirmed by the guard (catches: NULL = NULL counting as a match)');
-- R2-F1: a newer open run already wrote its number onto the employee: the finished run's number is superseded
select pg_temp.mk(15, '09000000052', 'single');
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_since)
values ((select id from t_run), pg_temp.eid(15), '09000000051', pg_temp.d1(), pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(15), '09000000052', pg_temp.d1(), pg_temp.d1());
select is((select count(*)::int from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-015'), 0, 'list: a guard whose number an open run already wrote from a newer old-site value is not listed against the older run (catches: offering a superseded number)');

-- ---- 3. the accept RPC ----------------------------------------------------------------------------------------------------
create function pg_temp.use(p_actor uuid, n int, p_app text, p_old text) returns text language sql as $f$
  select public.accessibility_contact_use_old_site(p_actor, pg_temp.eid(n), p_app, p_old) ->> 'code'
$f$;
-- deny arms first, each followed by "the number is as it was"
select is(pg_temp.use(pg_temp.u(14), 11, '09000000011', '09000000012'), 'not_allowed', 'use (deny): a guard account is refused');
select is(pg_temp.use(pg_temp.u(13), 11, '09000000011', '09000000012'), 'not_allowed', 'use (deny): an inactive admin is refused');
select is(pg_temp.use(pg_temp.u(12), 11, '09000000011', '09000000012'), 'no_edit_right', 'use (deny): an admin read-only on human-resources is refused');
select is(pg_temp.use(pg_temp.u(11), 11, '09000000099', '09000000012'), 'stale_app', 'use (deny): the number on file is not the one the admin saw');
select is(pg_temp.use(pg_temp.u(11), 11, '09000000011', '09000000077'), 'stale_old', 'use (deny): the old site''s number is not the one the admin saw');
select is(pg_temp.use(pg_temp.u(11), 10, '+63 900 000 0010', '09000000010'), 'not_listed', 'use (deny): a guard whose numbers are equal is not listed, so nothing to accept');
select is(pg_temp.use(pg_temp.u(11), 11, '09000000011', '09000000099'), 'stale_old', 'use (deny): an open run''s provisional number is not accepted (the snapshot is the last finished run)');
select is(pg_temp.use(pg_temp.u(11), 15, '09000000052', '09000000051'), 'stale_old', 'use (deny): a number an open run already wrote from a newer old-site value is refused (catches: writing the superseded number over the current one)');
select is(pg_temp.phone(15), '09000000052', 'use (deny): and the number on file is as it was');
select is(pg_temp.phone(11), '09000000011', 'use (deny): after every refusal the number on file is unchanged');
-- allow
select is(pg_temp.use(pg_temp.u(11), 11, '09000000011', '09000000012'), 'ok', 'use (allow): an HR admin who saw both numbers writes the old site''s number');
select is(pg_temp.phone(11), '09000000012', 'use (allow): the number on file is now the old site''s');
select is((select count(*)::int from public.employee_edit_history where employee_id = pg_temp.eid(11) and changes -> 'contact_number' = '{"old":"09000000011","new":"09000000012"}'::jsonb), 1,
          'use: the employees edit history records {old, new} for the change');
select is(pg_temp.use(pg_temp.u(11), 13, '09000000031', '09000000032'), 'ok', 'use (allow): a two-number cell is accepted by its first number');
select is(pg_temp.phone(13), '09000000032', 'use: the number stored is the first one, the one the list showed');
select is(pg_temp.use(pg_temp.u(15), 11, '09000000012', '09000000012'), 'not_listed', 'use: a second accept finds the numbers equal and refuses (not listed any more)');
select is((select count(*)::int from pg_temp.lst(pg_temp.u(11)) where n = 'CCI-011'), 0, 'use: the guard has left the list');
select is(pg_temp.use(pg_temp.u(15), 1, '09000000001', '09000000002'), 'ok', 'use (allow): a super admin may accept too (the HR right is the role bypass)');

-- ---- 5. per-field rows (civil status, address) and the civil write -------------------------------------------------------------
-- contact numbers below all equal the old site's (or the old site has none), so only the field under test differs. Snapshot = t_run (finished ok); t_run2 is the open run.
create function pg_temp.mk5(n int, p_civil text, p_street text, p_city text, p_o_civil text, p_o_street text, p_o_city text) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, '09000000100', p_civil);
  update public.employees set street = p_street, city = p_city where id = pg_temp.eid(n);
  insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day, contact_since, civil_status_since)
  values ((select id from t_run), pg_temp.eid(n), '09000000100', p_o_civil, p_o_street, p_o_city, pg_temp.d1(), pg_temp.d1(), pg_temp.d1());
end $f$;
create function pg_temp.fld(p_actor uuid, p_limit int default null, p_offset int default 0) returns table (n text, fld text, app text, old text, src text, src_at timestamptz, will_keep boolean, total int)
language sql as $f$
  select l.guard_code, l.field, l.app_value, l.old_site_value, l.app_source, l.app_source_at, l.will_keep, l.total_count
    from public.accessibility_old_site_differences_list(p_actor, null, p_limit, p_offset) l where l.guard_code ~ '^CCI-0(2|3)[0-9]$'
$f$;
select pg_temp.mk5(20, 'single', '1 Test Street', 'Testville', 'Married', '1 Test Street', 'Testville');       -- 20: civil differs, the guard's own report carries 'single' after D
insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes, contact_number, civil_status)
values (pg_temp.eid(20), pg_temp.u(1), pg_temp.pht(pg_temp.d1(), interval '3 days'), false, '09000000100', 'single');
select pg_temp.mk5(21, 'married', '1 Test Street', 'Testville', '  MARRIED ', '1 Test Street', 'Testville');       -- 21: the same civil status in another spelling
select pg_temp.mk5(22, null, '1 Test Street', 'Testville', 'married', '1 Test Street', 'Testville');              -- 22: blank app civil status (the import fills it)
select pg_temp.mk5(23, 'single', '1 Test Street', 'Testville', 'complicated', '1 Test Street', 'Testville');      -- 23: an old-site value the parser does not accept
select pg_temp.mk5(24, 'single', '1 Test Street', 'Testville', null, '  1 TEST   street ', 'testville');          -- 24: address equal after normalising
select pg_temp.mk5(25, 'single', '5 Old Road', 'Testville', null, '1 Test Street', 'Testville');                  -- 25: street differs
select pg_temp.mk5(26, 'single', null, null, null, '1 Test Street', 'Testville');                                 -- 26: blank app address (the import never fills it)
select pg_temp.mk5(27, 'single', '5 Old Road', 'Testville', null, 'N/A', '-');                                    -- 27: the old site has no address (no-value spellings)
select pg_temp.mk5(28, 'single', 'Lot 9', 'Alphatown', null, null, 'Betatown');                                   -- 28: only the city is given by the old site, and it differs
select pg_temp.mk5(29, 'single', '5 Old Road', 'Alphatown', 'divorced', '1 Test Street', 'Testville');            -- 29: civil and address differ (the contact differs below too)
update public.employees set contact_number = '09000000101' where id = pg_temp.eid(29);
select pg_temp.mk5(30, 'single', '1 Test Street', 'Testville', 'married', '1 Test Street', 'Testville');          -- 30: civil differs but a newer open run already wrote 'single'
select pg_temp.mk5(31, 'single', '5 Old Road', 'Testville', null, '1 Test Street', 'Testville');                  -- 31: address differs but a newer open run already carries the app's address
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(30), '09000000100', 'single', '1 Test Street', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(31), '09000000100', null, '5 Old Road', 'Testville', pg_temp.d1());
select pg_temp.mk5(32, 'single', '1 Test Street', 'Testville', 'widowed', '1 Test Street', 'Testville');           -- 32: civil differs, no report at all
select pg_temp.mk5(33, 'single', '5 Old Road', 'Testville', null, '1 Test Street', 'Testville');                  -- 33: address differs; a supervisor confirmed the address on file
insert into public.accessibility_address_confirmed (employee_id, street, barangay, city, source, confirmed_by, confirmed_at)
values (pg_temp.eid(33), '5 old road', null, 'TESTVILLE', 'supervisor', pg_temp.u(11), pg_temp.pht(pg_temp.d1(), interval '3 days'));
select pg_temp.mk5(34, 'single', '5 Old Road', 'Testville', null, '1 Test Street', 'Testville');                  -- 34: address differs; HR typed the address on file (not the guard's)
insert into public.accessibility_address_confirmed (employee_id, street, barangay, city, source, confirmed_by, confirmed_at)
values (pg_temp.eid(34), '5 Old Road', null, 'Testville', 'hr', pg_temp.u(11), pg_temp.pht(pg_temp.d1(), interval '3 days'));

select is((select string_agg(n || ':' || fld, ',' order by n, fld) from pg_temp.fld(pg_temp.u(11))),
          'CCI-020:civil_status,CCI-025:address,CCI-026:address,CCI-028:address,CCI-029:address,CCI-029:civil_status,CCI-029:contact,CCI-032:civil_status,CCI-033:address,CCI-034:address',
          'fields (allow): one row per differing field; equal-after-normalising, blank-app civil status, unreadable civil status, no-value address and superseded cells are not listed (catches: a row per guard, or a normalisation that lists matches)');
select is((select string_agg(fld, ',' order by oo) from (select fld, case fld when 'contact' then 1 when 'civil_status' then 2 else 3 end oo from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-029') x), 'contact,civil_status,address',
          'fields: a guard with three differences gets three rows');
select is((select (app || ' | ' || old) from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-020' and fld = 'civil_status'), 'single | married', 'civil: the app''s value beside the old site''s normalised (lower-case) value, the form a write stores');
select is((select src || ',' || will_keep::text from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-020' and fld = 'civil_status'), 'guard,true', 'civil: the guard''s own report carries the civil status on file after the export day: source guard, the next import keeps it');
select is((select src_at is not null from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-020' and fld = 'civil_status'), true, 'civil: and it carries the report date');
select is((select src || ',' || will_keep::text from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-032' and fld = 'civil_status'), 'other,false', 'civil: no report: source other, the next import replaces it (catches: a will_keep that is true without a confirmation)');
select is((select app || ' | ' || old || ' | ' || src || ',' || will_keep::text from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-025' and fld = 'address'), '5 Old Road, Testville | 1 Test Street, Testville | other,true', 'address: street + city of each side; the import never changes it, so will_keep is true');
select is((select app from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-026' and fld = 'address'), '', 'address: a blank app address is listed with an empty app value');
select is((select old from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-028' and fld = 'address'), 'Betatown', 'address: only the parts the old site has are shown (and compared)');
select is((select src from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-033' and fld = 'address'), 'guard', 'address: the address on file is the one a supervisor confirmed (compared normalised): source guard');
select is((select src from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-034' and fld = 'address'), 'other', 'address: an address HR set is not the guard''s confirmation: source other');
select is((select max(total) from pg_temp.fld(pg_temp.u(11))) = (select count(*)::int from pg_temp.fld(pg_temp.u(11))), false, 'fields: total_count counts the whole list, not just the new fixtures');

-- will_keep follows the importer's dating: the newest run's saved set, an open or dead run included (A on the finished sheet, B in a newer run, then A again would be a change that re-dates it).
-- 40 / 42 have such a newer run; 41 / 43 are the same guards with no newer run (the forecast is unchanged: kept). Codes sit outside pg_temp.fld's range on purpose.
create function pg_temp.keep(n int, p_fld text) returns boolean language sql as $f$
  select l.will_keep from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) l where l.guard_code = pg_temp.code(n) and l.field = p_fld
$f$;
select pg_temp.mk5(40, 'single', '1 Test Street', 'Testville', null, '1 Test Street', 'Testville');
select pg_temp.mk5(41, 'single', '1 Test Street', 'Testville', null, '1 Test Street', 'Testville');
update public.employees set contact_number = '09000000140' where id in (pg_temp.eid(40), pg_temp.eid(41));
update public.old_site_guard_details set contact_number = '09000000141', contact_seen = jsonb_build_object(public._old_site_norm_phone('09000000141'), '2026-01-05')
 where import_run_id = (select id from t_run) and employee_id in (pg_temp.eid(40), pg_temp.eid(41));
select pg_temp.rep(40, pg_temp.pht(pg_temp.d1(), interval '3 days'));   -- the guard confirmed 09000000140 after the day the old site's number was first seen
select pg_temp.rep(41, pg_temp.pht(pg_temp.d1(), interval '3 days'));
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, export_day, contact_seen)
values ((select id from t_run2), pg_temp.eid(40), '09000000142', pg_temp.d1() + 7, jsonb_build_object(public._old_site_norm_phone('09000000142'), '2026-01-12'));
select pg_temp.mk5(42, 'married', '1 Test Street', 'Testville', 'single', '1 Test Street', 'Testville');
select pg_temp.mk5(43, 'married', '1 Test Street', 'Testville', 'single', '1 Test Street', 'Testville');
update public.old_site_guard_details set civil_seen = jsonb_build_object('single', '2026-01-05')
 where import_run_id = (select id from t_run) and employee_id in (pg_temp.eid(42), pg_temp.eid(43));
insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes, contact_number, civil_status)
select pg_temp.eid(g), pg_temp.u(1), pg_temp.pht(pg_temp.d1(), interval '3 days'), false, '09000000100', 'married' from unnest(array[42, 43]) g;
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, export_day, civil_seen)
values ((select id from t_run2), pg_temp.eid(42), '09000000100', 'widowed', pg_temp.d1() + 7, jsonb_build_object('widowed', '2026-01-12'));
select is(pg_temp.keep(41, 'contact'), true, 'will_keep: a guard confirmed after the old site''s number was first seen, no newer run: kept');
select is(pg_temp.keep(40, 'contact'), false, 'will_keep (contact): a newer run saw another number, so the next sheet''s number would re-date it and overwrite the guard''s (catches: a forecast read from the finished run alone saying kept)');
select is(pg_temp.keep(43, 'civil_status'), true, 'will_keep: the guard''s report after the first sighting, no newer run: kept');
select is(pg_temp.keep(42, 'civil_status'), false, 'will_keep (civil status): a newer run saw another value, so the next sheet''s value would re-date it and overwrite the guard''s (catches: a forecast read from the finished run alone saying kept)');
-- two-value snapshot sets (the old site exported two rows for the guard): the newer run saved only one of the pair, so the next two-row sheet shows the other as new and re-dates both
select pg_temp.mk5(44, 'married', '1 Test Street', 'Testville', 'married', '1 Test Street', 'Testville');
select pg_temp.mk5(45, 'married', '1 Test Street', 'Testville', 'married', '1 Test Street', 'Testville');
update public.employees set contact_number = '09000000144' where id in (pg_temp.eid(44), pg_temp.eid(45));
update public.old_site_guard_details set contact_number = '09000000145',
       contact_seen = jsonb_build_object(public._old_site_norm_phone('09000000145'), '2026-01-05', public._old_site_norm_phone('09000000146'), '2026-01-05'),
       civil_status = 'single', civil_seen = jsonb_build_object('single', '2026-01-05', 'divorced', '2026-01-05')
 where import_run_id = (select id from t_run) and employee_id in (pg_temp.eid(44), pg_temp.eid(45));
insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes, contact_number, civil_status)
select pg_temp.eid(g), pg_temp.u(1), pg_temp.pht(pg_temp.d1(), interval '3 days'), false, '09000000144', 'married' from unnest(array[44, 45]) g;
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, export_day, contact_seen, civil_seen)
values ((select id from t_run2), pg_temp.eid(44), '09000000145', 'single', pg_temp.d1() + 7,
        jsonb_build_object(public._old_site_norm_phone('09000000145'), '2026-01-05'), jsonb_build_object('single', '2026-01-05'));
select is(pg_temp.keep(45, 'contact') and pg_temp.keep(45, 'civil_status'), true, 'will_keep: a two-value snapshot set and no newer run: kept');
select is(pg_temp.keep(44, 'contact'), false, 'will_keep (contact): the newer run saved only one of the snapshot''s two numbers: the next sheet re-dates both (catches: a forecast that checks only the winning number)');
select is(pg_temp.keep(44, 'civil_status'), false, 'will_keep (civil status): the newer run saved only one of the snapshot''s two values: the next sheet re-dates both (catches: a forecast that checks only the winning value)');
select is((select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(11), null, 3, 0)) || ',' || (select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) where code = 'ok'),
          '3,' || (select max(total_count)::text from public.accessibility_old_site_differences_list(pg_temp.u(11), null, 3, 0)), 'fields: a cut page carries the size of the whole list across the three fields');
select is((select count(*)::int from (select (guard_code || field) k, count(*) from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) group by 1 having count(*) > 1) d), 0, 'fields: never two rows for one guard and field');
select is((select string_agg(l.code, ',') from public.accessibility_old_site_differences_list(pg_temp.u(14), null, null, 0) l), 'not_allowed', 'fields (deny): a guard account gets one not_allowed row');
select is((select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(14), null, null, 0) where code = 'ok'), 0, 'fields (deny): and no data');

create function pg_temp.use_civil(p_actor uuid, n int, p_app text, p_old text) returns text language sql as $f$
  select public.accessibility_civil_use_old_site(p_actor, pg_temp.eid(n), p_app, p_old) ->> 'code'
$f$;
select is(pg_temp.use_civil(pg_temp.u(14), 20, 'single', 'married'), 'not_allowed', 'civil use (deny): a guard account is refused');
select is(pg_temp.use_civil(pg_temp.u(13), 20, 'single', 'married'), 'not_allowed', 'civil use (deny): an inactive admin is refused');
select is(pg_temp.use_civil(pg_temp.u(12), 20, 'single', 'married'), 'no_edit_right', 'civil use (deny): an admin read-only on human-resources is refused');
select is(pg_temp.use_civil(pg_temp.u(11), 20, 'widowed', 'married'), 'stale_app', 'civil use (deny): the civil status on file is not the one the admin saw');
select is(pg_temp.use_civil(pg_temp.u(11), 20, 'single', 'divorced'), 'stale_old', 'civil use (deny): the old site''s value is not the one the admin saw');
select is(pg_temp.use_civil(pg_temp.u(11), 21, 'married', 'married'), 'not_listed', 'civil use (deny): equal after normalising: not listed');
select is(pg_temp.use_civil(pg_temp.u(11), 22, '', 'married'), 'not_listed', 'civil use (deny): a blank civil status on file is the import''s to fill: not listed');
select is(pg_temp.use_civil(pg_temp.u(11), 23, 'single', 'complicated'), 'not_listed', 'civil use (deny): an old-site value the parser does not accept is never written');
select is(pg_temp.use_civil(pg_temp.u(11), 30, 'single', 'married'), 'stale_old', 'civil use (deny): a newer run already wrote the civil status on file: refused as stale (the contact write answers the same)');
select is(pg_temp.use_civil(pg_temp.u(11), 24, 'single', 'single'), 'not_listed', 'civil use (deny): a guard with no old-site civil status is not listed');
select is(pg_temp.use_civil(pg_temp.u(11), 29999, 'single', 'married'), 'not_found', 'civil use (deny): an unknown guard');
select is(pg_temp.civil(20), 'single', 'civil use (deny): after every refusal the civil status on file is unchanged');
select is(pg_temp.use_civil(pg_temp.u(11), 20, 'single', 'married'), 'ok', 'civil use (allow): an HR admin who saw both values writes the old site''s civil status');
select is(pg_temp.civil(20), 'married', 'civil use: stored in the import''s form (lower-case)');
select is((select count(*)::int from public.employee_edit_history where employee_id = pg_temp.eid(20) and changes -> 'civil_status' = '{"old":"single","new":"married"}'::jsonb), 1, 'civil use: the employees edit history records {old, new}');
select is(pg_temp.use_civil(pg_temp.u(11), 20, 'married', 'married'), 'not_listed', 'civil use: a second accept finds them equal and refuses');
select is((select count(*)::int from pg_temp.fld(pg_temp.u(11)) where n = 'CCI-020'), 0, 'civil use: the guard has left the list');
select is(pg_temp.use_civil(pg_temp.u(15), 32, 'single', 'widowed'), 'ok', 'civil use (allow): a super admin may accept too');
select is(pg_temp.civil(32), 'widowed', 'civil use: the value stored is the old site''s');

-- ---- 6. (20270219100000) address words, the field filter and the per-field counts -----------------------------------------------------
-- Codes 50-59 sit outside pg_temp.fld's range. Each guard's contact and civil status agree with the old site, so only the address decides. Snapshot = t_run; t_run2 is the open run.
create function pg_temp.mk6(n int, p_street text, p_city text, p_o_street text, p_o_city text) returns void language sql as $f$
  select pg_temp.mk5(n, 'single', p_street, p_city, null, p_o_street, p_o_city)
$f$;
create function pg_temp.adr(n int) returns boolean language sql as $f$
  select exists (select 1 from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) l where l.guard_code = pg_temp.code(n) and l.field = 'address')
$f$;
select pg_temp.mk6(50, '12 Sample St', 'Brgy X, Testville City', '12 Sample St Brgy X', 'Testville City');          -- 50: the same words, split differently between street and city
select pg_temp.mk6(51, '12 Sample St', 'Testville City', '12 Sample St Brgy X', 'Testville City');                  -- 51: the old site adds words (a barangay)
select pg_temp.mk6(52, '12 Sample St Brgy X', 'Testville City', '12 Sample St', 'Testville City');                  -- 52: the app adds words
select pg_temp.mk6(53, '12-A Sample St.', 'TESTVILLE  CITY', '12 a sample st', 'testville city');                    -- 53: case and punctuation only
select pg_temp.mk6(54, '12 Sample St', 'Otherton City', '12 Sample St', 'Testville City');                          -- 54: words truly differ (some are shared)
select pg_temp.mk6(55, null, null, '12 Sample St', 'Testville City');                                            -- 55: blank app address
select pg_temp.mk6(56, '12 Sample St', 'Testville City', '9 Other Ave', 'Otherton');                               -- 56: differs, but the app's words sit inside a newer run's (it holds more)
select pg_temp.mk6(57, '12 Sample St', 'Testville City', '9 Other Ave', 'Otherton');                               -- 57: differs, and the newer run's words do not match the app's either
select pg_temp.mk6(58, '12 Sample St Brgy X', 'Testville City', '9 Other Ave', 'Otherton');                       -- 58: differs, but a newer run's words sit inside the app's (it holds fewer)
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(56), '09000000100', null, '12 Sample St Brgy X', 'Testville City', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(57), '09000000100', null, '7 Third Rd', 'Thirdton', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(58), '09000000100', null, '12 Sample St', 'Testville City', pg_temp.d1());
select is(pg_temp.adr(50), false, 'address words: the same words split differently between street and city are not listed (catches: street and city compared separately)');
select is(pg_temp.adr(51), false, 'address words: an old site that only adds words (a barangay) is not listed (catches: an exact word-set comparison)');
select is(pg_temp.adr(52), false, 'address words: an app address that only adds words is not listed (catches: a one-way subset test)');
select is(pg_temp.adr(53), false, 'address words: case, punctuation and spacing differences alone are not listed');
select is(pg_temp.adr(54), true, 'address words: words that truly differ are listed even when some are shared (catches: an overlap test instead of a subset test)');
select is(pg_temp.adr(55), true, 'address words: a blank app address with an old-site address is listed (catches: an empty set counting as a subset of everything)');
select is(pg_temp.adr(56), false, 'address words: a newer run holding more words than the app''s supersedes the snapshot row (catches: the superseded check still comparing street to street)');
select is(pg_temp.adr(58), false, 'address words: a newer run holding fewer words than the app''s supersedes the snapshot row (catches: dropping the newer-words-inside-the-app''s branch)');
select is(pg_temp.adr(57), true, 'address words: a newer run whose words do not match the app''s leaves the snapshot row listed (positive arm of the superseded rule)');
select is((select string_agg(distinct l.guard_code, ',') from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) l where l.guard_code ~ '^CCI-05[0-9]$' and l.field = 'address'), 'CCI-054,CCI-055,CCI-057',
          'address words: of the nine new guards exactly the three that differ are listed');

-- ---- 8. (20270222120100) repeated words, the app's barangay and province ---------------------------------------------------------------
-- Codes 60-66. mk7 adds the app's barangay and province to a mk6 guard. Snapshot = t_run; t_run2 is the open run.
create function pg_temp.mk7(n int, p_street text, p_brgy text, p_city text, p_prov text, p_o_street text, p_o_city text) returns void language plpgsql as $f$
begin
  perform pg_temp.mk6(n, p_street, p_city, p_o_street, p_o_city);
  update public.employees set barangay = p_brgy, province = p_prov where id = pg_temp.eid(n);
end $f$;
select pg_temp.mk7(60, 'Blk 5 Lot 5 Sample Subd', null, 'Testville City', null, 'Blk 5 Lot 6 Sample Subd', 'Testville City');   -- 60: the changed lot number already appears elsewhere in the address
select pg_temp.mk7(61, '12 Sample St', 'Y', 'Testville City', null, '12 Sample St Brgy X', 'Testville City');                     -- 61: the app's barangay differs from the old site's
select pg_temp.mk7(62, '12 Sample St', 'X', 'Testville City', null, '12 Sample St Brgy X', 'Testville City');                     -- 62: the app's barangay is inside the old site's words (the old site adds 'brgy')
select pg_temp.mk7(63, '9 Sample Rd', 'Y', 'Testville', 'Samplia', '9 Sample Rd Brgy Z', 'Testville');                           -- 63: all four app parts differ in places; the shown value keeps their order
select pg_temp.mk7(64, 'Blk 5 Lot 5 Sample Subd', null, 'Testville City', null, '9 Other Ave', 'Otherton');                         -- 64: a newer run holds exactly the app's words (the same multiset)
select pg_temp.mk7(65, 'Blk 5 Lot 5 Sample Subd', null, 'Testville City', null, '9 Other Ave', 'Otherton');                         -- 65: a newer run holds one 5 and a 6 where the app holds two 5s
select pg_temp.mk7(66, 'Sample St Testville', null, 'Testville City', null, '12 Sample St Brgy X', 'Testville City');                -- 66: the app writes its city in the street cell too; the old site only adds a barangay
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(64), '09000000100', null, 'Testville City Subd Sample 5 Lot 5 Blk', null, pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(65), '09000000100', null, 'Blk 5 Lot 6 Sample Subd', 'Testville City', pg_temp.d1());
select is(pg_temp.adr(60), true, 'address repeats: a changed number that already appears elsewhere in the address is listed (catches: DISTINCT words hiding the app''s second 5)');
select is(pg_temp.adr(61), true, 'address barangay: an app barangay the old site lacks, next to an old-site barangay the app lacks, is listed (catches: the app''s barangay missing from the comparison)');
select is(pg_temp.adr(62), false, 'address barangay: an app barangay inside the old site''s words is still the same address (the subset rule stands)');
select is((select l.app_value from public.accessibility_old_site_differences_list(pg_temp.u(11), 'address', null, 0) l where l.guard_code = pg_temp.code(61)), '12 Sample St, Y, Testville City',
          'address barangay: the app value shown includes the barangay (catches: street and city only)');
select is((select l.app_value from public.accessibility_old_site_differences_list(pg_temp.u(11), 'address', null, 0) l where l.guard_code = pg_temp.code(63)), '9 Sample Rd, Y, Testville, Samplia',
          'address barangay: the app value is street, barangay, city, province in that order, blank parts left out');
select is(pg_temp.adr(64), false, 'address repeats: a newer run whose words equal the app''s as a multiset supersedes the snapshot row');
select is(pg_temp.adr(65), true, 'address repeats: a newer run that differs from the app''s words in a repeated number does not supersede the snapshot row (catches: the superseded check using DISTINCT words)');
select is(pg_temp.adr(66), false, 'address repeats: a city name written in both the street and the city cell is not a difference when the other side only adds words (catches: counting every repeated word, not only numbers)');
select pg_temp.mk7(67, '12 Sample St', chr(160), 'Testville', 'Samplia', '14 Sample St', 'Testville');                           -- 67: a changed house number next to an app province; a no-break-space barangay
select pg_temp.mk7(68, '5 Old Road', 'Y', 'Testville', null, '1 Test Street', 'Testville');                                     -- 68: a supervisor confirmed this street and city with barangay X; the barangay is Y now
insert into public.accessibility_address_confirmed (employee_id, street, barangay, city, source, confirmed_by, confirmed_at)
values (pg_temp.eid(68), '5 Old Road', 'X', 'Testville', 'supervisor', pg_temp.u(11), pg_temp.pht(pg_temp.d1(), interval '3 days'));
select is(pg_temp.adr(67), true, 'address province: a changed house number is still listed when the app also holds a province (catches: the province letting the old site''s words count as inside the app''s)');
select is((select l.app_value from public.accessibility_old_site_differences_list(pg_temp.u(11), 'address', null, 0) l where l.guard_code = pg_temp.code(67)), '12 Sample St, Testville, Samplia',
          'address value: a part holding only a no-break space is left out of the shown value (catches: a plain-space trim keeping it as an empty-looking part)');
select is((select l.app_source from public.accessibility_old_site_differences_list(pg_temp.u(11), 'address', null, 0) l where l.guard_code = pg_temp.code(68)), 'other',
          'address source: a supervisor confirmation of the same street and city but another barangay is not the source of the address on file (catches: the confirmation match ignoring the barangay)');

-- ---- 8b. (20270222130000) the app's province matches only next to its city; a barangay number repeated in the street counts once ------------------
-- Codes 69-84. Snapshot = t_run; t_run2 is the open run (83 and 84 get a newer run's row).
select pg_temp.mk7(69, '12 Sample St', null, 'Testville', 'Samplia', '12 Sample St Brgy X', 'Testville');                          -- 69: the app has a province and the old site has no province field; only 'brgy x' is old-only
select pg_temp.mk7(70, 'Brgy 176 Sample St', '176', 'Testville', null, 'Brgy 176 Sample St Purok 2', 'Testville');                 -- 70: the barangay number is typed in the street and the barangay cell
select pg_temp.mk7(71, 'Brgy No 176 Sample St', '176', 'Testville', null, 'Brgy No 176 Sample St Purok 2', 'Testville');           -- 71: the same with the filler word 'No'
select pg_temp.mk7(72, '12 Sample St Purok 2', null, 'Testville', 'Samplia', '12 Sample St', 'Testville Samplia');                 -- 72: the old site wrote the province in its city cell (the app has the same city)
select pg_temp.mk7(73, 'Lot 5', '5', 'Testville', null, 'Lot 6 Brgy 5', 'Testville');                                              -- 73: a changed lot number next to a barangay number that equals the app's lot number
select pg_temp.mk7(74, 'Sample St Brgy 5', '5', 'Testville', null, 'Sample St Brgy 6 Lot 5', 'Testville');                         -- 74: the old site's barangay is 6 and its lot is 5
select pg_temp.mk7(75, 'Sample St', 'Brgy 5 Zone 5', 'Testville', null, 'Sample St Brgy 5 Zone 6', 'Testville');                  -- 75: a changed zone number next to the same barangay number
select pg_temp.mk7(76, '12 Sample St', null, 'Otherton City', 'Samplia', '12 Sample St', 'Samplia City');                          -- 76: the app's CITY differs; only its province equals the old site's city word
select pg_temp.mk7(77, '12 Sample St', null, 'Samplia City', 'Samplia', '12 Sample St Purok 2', 'Otherton City');                  -- 77: the app's city is named like its province; the old site's city is another
select pg_temp.mk7(78, null, null, null, 'Samplia', '9 Other Ave', 'Otherton');                                                    -- 78: the app holds a province only
select pg_temp.mk7(79, 'N/A', '-', null, 'Samplia', '9 Other Ave', 'Otherton');                                                    -- 79: the app's street and barangay hold no-value spellings, plus a province
select pg_temp.mk7(80, null, null, null, 'Samplia', null, 'Samplia');                                                              -- 80: the app holds a province only; the old site's city is that word
select pg_temp.mk7(81, 'Brgy 176 Sample St Purok 2', '176', 'Testville', null, 'Brgy 176 Sample St', 'Brgy 176 Testville');       -- 81: the old site repeats the barangay number in its street and its city cell
select pg_temp.mk7(82, 'Sample St', '5', 'Testville', null, 'Sample St 5', 'Testville');                                           -- 82: the old site's bare 5 is the app's barangay number
select pg_temp.mk7(83, '12 Sample St', null, 'Testville', 'Samplia', '9 Other Ave', 'Otherton');                                   -- 83: a newer run holds the old-only 'brgy x' address
select pg_temp.mk7(84, 'Lot 5', '5', 'Testville', null, '9 Other Ave', 'Otherton');                                                -- 84: a newer run holds a changed lot number
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(83), '09000000100', null, '12 Sample St Brgy X', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(84), '09000000100', null, 'Lot 6 Brgy 5', 'Testville', pg_temp.d1());
select is(pg_temp.adr(69), false, 'address province: an app province the old site has no field for no longer keeps an unchanged address listed (catches: the province counted as a word the old site lacks)');
select is(pg_temp.adr(70), false, 'address barangay number: a number typed in the street and the barangay cell counts once (catches: the app counting 176 twice against the old site''s once)');
select is(pg_temp.adr(71), false, 'address barangay number: the filler word No between the barangay word and its number is skipped (catches: Brgy No 176 not read as a barangay number)');
select is(pg_temp.adr(72), false, 'address province: the old site''s city cell holding the province next to the app''s own city is the same address (third arm)');
select is(pg_temp.adr(73), true, 'address barangay number: a changed lot number is listed although the barangay number equals the app''s lot number (catches: a barangay number matching a lot number)');
select is(pg_temp.adr(74), true, 'address barangay number: an old-site barangay 6 and lot 5 against the app''s barangay 5 is listed (catches: the 5 matched across kinds)');
select is(pg_temp.adr(75), true, 'address barangay number: a changed zone number in the barangay cell is listed (catches: every number in the cell counted as the barangay number)');
select is(pg_temp.adr(76), true, 'address province: an app city that differs is listed although its province equals the old site''s city word (catches: the province standing in for the city)');
select is(pg_temp.adr(77), true, 'address province: an app city named like its province against another old-site city is listed (catches: the province standing in for the city)');
select is(pg_temp.adr(78), true, 'address province: an app address that is only a province next to an unrelated old address is listed');
select is(pg_temp.adr(79), true, 'address province: no-value street and barangay cells next to a province leave the unrelated old address listed');
select is(pg_temp.adr(80), true, 'address province: a province-only app address is listed even when the old site''s city is that word (nothing else to compare)');
select is(pg_temp.adr(81), false, 'address barangay number: an old site repeating the barangay number in street and city is still the same address (the old side counts it once too)');
select is(pg_temp.adr(82), false, 'address barangay number: an old-site bare number equal to the app''s barangay number stays the same address (fallback to the plain number)');
select is(pg_temp.adr(83), false, 'address province: a newer run holding the app''s street and city plus a barangay supersedes the row although the app has a province (catches: the superseded rule still counting the province)');
select is(pg_temp.adr(84), true, 'address barangay number: a newer run with a changed lot number does not supersede the row (catches: the barangay number matched across kinds)');
-- (round 1) the two rows 20270222130000 first hid wrongly: a barangay number matched by a lot number when the other side holds no tag, and a street word standing in for a changed city next to a province.
-- 85-87: the app's barangay number is written twice (street and barangay cell) and the old site names a barangay but has no tagged number; 86 is the other way round (the old site repeats Brgy 5
-- in street and city, the app holds a bare 5 and a barangay word); 87 gets a newer run holding 85's old words. 88-89: the app city Testville City with a province, the old site's city Otherton City, the
-- street naming Testville on both sides; 89 gets a newer run holding 88's old words. 90: the same address without a province stays hidden, as on 20270222120100.
select pg_temp.mk7(85, 'Brgy 5 Sample St', '5', 'Testville', null, 'Lot 5 Brgy North Sample St', 'Testville');                    -- 85: old lot 5 would satisfy the app's barangay 5
select pg_temp.mk7(86, 'Lot 5 Brgy North Sample St', null, 'Testville', null, 'Brgy 5 Sample St', 'Brgy 5 Testville');            -- 86: old barangay 5 would satisfy the app's lot 5
select pg_temp.mk7(87, 'Brgy 5 Sample St', '5', 'Testville', null, '9 Other Ave', 'Otherton');                                    -- 87: a newer run holds 85's old words
select pg_temp.mk7(88, '12 Testville St', null, 'Testville City', 'Samplia', '12 Testville St', 'Otherton City');                 -- 88: the app's city differs, the street repeats its name
select pg_temp.mk7(89, '12 Testville St', null, 'Testville City', 'Samplia', '9 Other Ave', 'Otherton');                          -- 89: a newer run holds 88's old words
select pg_temp.mk7(90, '12 Testville St', null, 'Testville City', null, '12 Testville St', 'Otherton City');                      -- 90: no province: 20270222120100's rule, the old words hold the app's
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(87), '09000000100', null, 'Lot 5 Brgy North Sample St', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(89), '09000000100', null, '12 Testville St', 'Otherton City', pg_temp.d1());
select is(pg_temp.adr(85), true, 'address barangay number: an old-site lot 5 does not satisfy the app''s barangay 5 when the old site names a barangay without a number (catches: the bare-number fallback matching a lot number)');
select is(pg_temp.adr(86), true, 'address barangay number: an old-site barangay 5 does not satisfy the app''s lot 5 when the app names a barangay without a tagged number (catches: the fallback in the other direction)');
select is(pg_temp.adr(87), true, 'address barangay number: a newer run whose lot 5 would only satisfy the app''s barangay 5 does not supersede the row (catches: the fallback in the superseded rule)');
select is(pg_temp.adr(88), true, 'address province: a changed city is listed although its name sits in the street on both sides and the app has a province (catches: the province-free comparison hiding a city change)');
select is(pg_temp.adr(89), true, 'address province: a newer run with the changed city does not supersede the row (catches: the province-free comparison in the superseded rule)');
select is(pg_temp.adr(90), false, 'address province: without a province the same words stay the same address, as before (catches: a province-less row behaving differently from 20270222120100)');
-- (round 2) 91-92: the app's barangay cell holds a named barangay (no number, no barangay word) and the old site's barangay is numbered: the old barangay 5 must not turn into a plain 5 that the app's
-- lot 5 satisfies (92: a newer run holds 91's old words). 93-94: the city cells conflict (Testville City against Samplia City) while the old city names the app's province and the street names the
-- app's city: still a changed city (94: a newer run). 95: the same without a province stays hidden, as on 20270222120100.
select pg_temp.mk7(91, 'Lot 5 Sample St', 'North', 'Testville', null, 'Lot 6 Brgy 5 North Sample St', 'Testville');                -- 91: app lot 5 + named barangay; old lot 6 + barangay 5 North
select pg_temp.mk7(92, 'Lot 5 Sample St', 'North', 'Testville', null, '9 Other Ave', 'Otherton');                                  -- 92: a newer run holds 91's old words
select pg_temp.mk7(93, '12 Testville St', null, 'Testville City', 'Samplia', '12 Testville St', 'Samplia City');                  -- 93: the old city is the app's province, the street repeats the app's city name
select pg_temp.mk7(94, '12 Testville St', null, 'Testville City', 'Samplia', '9 Other Ave', 'Otherton');                           -- 94: a newer run holds 93's old words
select pg_temp.mk7(95, '12 Testville St', null, 'Testville City', null, '12 Testville St', 'Samplia City');                       -- 95: no province: the old words hold the app's, as before
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(92), '09000000100', null, 'Lot 6 Brgy 5 North Sample St', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(94), '09000000100', null, '12 Testville St', 'Samplia City', pg_temp.d1());
select is(pg_temp.adr(91), true, 'address barangay number: a changed lot is listed when the app''s barangay cell holds a named barangay and the old site''s barangay is numbered (catches: the named barangay not counting, so the old 5 read as the lot 5)');
select is(pg_temp.adr(92), true, 'address barangay number: a newer run with the changed lot does not supersede the row when the app''s barangay is a named one (catches: the same fallback in the superseded rule)');
select is(pg_temp.adr(93), true, 'address province: conflicting city cells stay listed although the street holds the app''s city name and the old city is the app''s province (catches: the FULL and city arms passing around the city conflict)');
select is(pg_temp.adr(94), true, 'address province: a newer run with the conflicting city does not supersede the row (catches: the city conflict missing in the superseded rule)');
select is(pg_temp.adr(95), false, 'address province: without a province the same words stay the same address, as before (catches: the city conflict reaching rows without a province)');
-- (round 3) 96-97: the app's barangay cell is written 'No. 5' (a filler word, then the number) and the old site's street says 'Brgy No. 5': the same barangay number, so the address is unchanged
-- (97: a newer run holds 96's old words and supersedes the row).
select pg_temp.mk7(96, '12 Sample St', 'No. 5', 'Testville', null, '12 Sample St Brgy No. 5', 'Testville');                         -- 96: the barangay cell opens with a filler word
select pg_temp.mk7(97, '12 Sample St', 'No. 5', 'Testville', null, '9 Other Ave', 'Otherton');                                      -- 97: a newer run holds 96's old words
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(97), '09000000100', null, '12 Sample St Brgy No. 5', 'Testville', pg_temp.d1());
select is(pg_temp.adr(96), false, 'address barangay number: a barangay cell No. 5 is the same barangay as the old site''s Brgy No. 5 (catches: a filler word before the number in the barangay cell leaving the number untagged, so the unchanged address is listed)');
select is(pg_temp.adr(97), false, 'address barangay number: a newer run holding Brgy No. 5 supersedes the row for a barangay cell No. 5 (catches: the same untagged number in the superseded rule)');
-- (round 4, issues 231-233) 98-101: the barangay word and its filler lead into the tag and are dropped, so 'No. 5', 'Bgy 5' and 'Brgy No. 5' in the app's barangay cell equal the old site's 'Brgy 5';
-- 101 is the deny (another number). 102: the old city names the app's province next to the app's own city and the street holds the whole city: the generic word 'City' is no changed city.
-- 103: the app's city is named like its province and the old city is another, while the old street holds that name: a changed city a street word must not hide. 104-105: a newer run holds
-- 98's old words (104) or the same with another barangay number (105).
select pg_temp.mk7(98, '12 Sample St', 'No. 5', 'Testville', null, '12 Sample St Brgy 5', 'Testville');                             -- 98: the barangay cell opens with a filler word, the old street names Brgy 5
select pg_temp.mk7(99, '12 Sample St', 'Bgy 5', 'Testville', null, '12 Sample St Brgy 5', 'Testville');                            -- 99: another spelling of the barangay word
select pg_temp.mk7(100, '12 Sample St', 'Brgy No. 5', 'Testville', null, '12 Sample St Brgy 5', 'Testville');                      -- 100: barangay word, filler word, number
select pg_temp.mk7(101, '12 Sample St', 'No. 5', 'Testville', null, '12 Sample St Brgy 6', 'Testville');                           -- 101: another barangay number
select pg_temp.mk7(102, '12 Sample St', null, 'Testville City', 'Samplia', '12 Sample St Testville City', 'Testville Samplia');   -- 102: the generic word City differs between the city cells
select pg_temp.mk7(103, '12 Sample St', null, 'Samplia City', 'Samplia', '12 Sample St Samplia', 'Otherton City');                -- 103: a changed city next to a street word that holds the province name
select pg_temp.mk7(104, '12 Sample St', 'No. 5', 'Testville', null, '9 Other Ave', 'Otherton');                                    -- 104: a newer run holds 98's old words
select pg_temp.mk7(105, '12 Sample St', 'No. 5', 'Testville', null, '9 Other Ave', 'Otherton');                                    -- 105: a newer run holds 101's old words
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(104), '09000000100', null, '12 Sample St Brgy 5', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(105), '09000000100', null, '12 Sample St Brgy 6', 'Testville', pg_temp.d1());
select is(pg_temp.adr(98), false, 'address barangay number: a barangay cell No. 5 is the same barangay as the old site''s street word Brgy 5 (catches: the lead-in words Brgy and No leaving one side holding a word the other lacks, so the unchanged address is listed)');
select is(pg_temp.adr(99), false, 'address barangay number: Bgy 5 in the barangay cell is the same barangay as the old site''s Brgy 5 (catches: the barangay word kept as a word of its own)');
select is(pg_temp.adr(100), false, 'address barangay number: Brgy No. 5 in the barangay cell is the same barangay as the old site''s Brgy 5 (catches: the filler word kept as a word of its own)');
select is(pg_temp.adr(101), true, 'address barangay number (deny): a barangay cell No. 5 against the old site''s Brgy 6 is listed (catches: the dropped lead-in words hiding a changed barangay number)');
select is(pg_temp.adr(102), false, 'address city: the old city Testville Samplia against the app''s Testville City plus province Samplia is unchanged when the street holds the whole city (catches: the generic word City counted as a city conflict)');
select is(pg_temp.adr(103), true, 'address city: a changed city is listed when the app has a province although a street word equals the app''s province (catches: the city-conflict gate comparing word counts, so a street word hides the changed city)');
select is(pg_temp.adr(104), false, 'address barangay number: a newer run holding Brgy 5 supersedes the row for a barangay cell No. 5 (catches: the lead-in words kept in the newer run''s words)');
select is(pg_temp.adr(105), true, 'address barangay number (deny): a newer run holding Brgy 6 does not supersede the row for a barangay cell No. 5');

-- (fix round 1) 106-111. The lead-in words Brgy / No are dropped only on a side whose b:N tags the bare-number fallback does not read as plain numbers. 106: the app's barangay Brgy 5 beside
-- its lot 6, the old street Blk 5 Lot 6 (the old side holds no tag, so the app's 5 is read plain: the app's Brgy word stays a word, which the old side lacks). 108: the old street Brgy 5 and the app's lot 5 (the
-- old side's tag is read plain, so its Brgy word stays too). 107 / 109: a newer run holds those old words and does not supersede. 110: the app's city Testville City (province Samplia) against the old city New
-- Testville while the old street holds the word City: the extra old word New is no generic or province word, so the city changed. 111: a newer run holds 110's old words and does not supersede.
select pg_temp.mk7(106, 'Lot 6 Sample St', 'Brgy 5', 'Testville', null, 'Blk 5 Lot 6 Sample St', 'Testville');                    -- 106: app barangay Brgy 5 + lot 6, old Blk 5 Lot 6
select pg_temp.mk7(107, 'Lot 6 Sample St', 'Brgy 5', 'Testville', null, '9 Other Ave', 'Otherton');                              -- 107: a newer run holds 106's old words
select pg_temp.mk7(108, 'Lot 5 Sample St', null, 'Testville', null, 'Brgy 5 Sample St', 'Testville');                             -- 108: old Brgy 5, app lot 5
select pg_temp.mk7(109, 'Lot 5 Sample St', null, 'Testville', null, '9 Other Ave', 'Otherton');                                  -- 109: a newer run holds 108's old words
select pg_temp.mk7(110, '12 Testville Road', null, 'Testville City', 'Samplia', '12 Testville City Road', 'New Testville');       -- 110: the old city adds a real word to the app's, the street holds City
select pg_temp.mk7(111, '12 Testville Road', null, 'Testville City', 'Samplia', '9 Other Ave', 'Otherton');                       -- 111: a newer run holds 110's old words
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(107), '09000000100', null, 'Blk 5 Lot 6 Sample St', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(109), '09000000100', null, 'Brgy 5 Sample St', 'Testville', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(111), '09000000100', null, '12 Testville City Road', 'New Testville', pg_temp.d1());
select is(pg_temp.adr(106), true, 'address barangay number (deny): the app''s Brgy 5 beside its lot 6 against the old site''s Blk 5 Lot 6 is listed (catches: the lead-in word dropped before the bare-number fallback, so the app''s barangay 5 matched the old site''s block 5)');
select is(pg_temp.adr(107), true, 'address barangay number (deny): a newer run holding Blk 5 Lot 6 does not supersede the row for the app''s Brgy 5 beside lot 6');
select is(pg_temp.adr(108), true, 'address barangay number (deny): the old site''s Brgy 5 against the app''s lot 5 is listed (catches: the old side''s lead-in word dropped although its tag is read as a plain number)');
select is(pg_temp.adr(109), true, 'address barangay number (deny): a newer run holding Brgy 5 does not supersede the row for the app''s lot 5');
select is(pg_temp.adr(110), true, 'address city (deny): the app''s Testville City plus province against the old city New Testville is listed although the old street holds City (catches: the generic word skipped on the app side hiding a changed city)');
select is(pg_temp.adr(111), true, 'address city (deny): a newer run holding New Testville with City in its street does not supersede the row');

-- (issue 253) 112-115: the old site wrote the app's city word into its street and kept only generic and province words in its city cell. 112: unchanged, hidden (113: a newer run holding 112's old
-- words supersedes the row). 114: the old city also holds a real word (Otherton), so the city changed and the row stays listed (115: a newer run holding 114's old words does not supersede).
select pg_temp.mk7(112, '12 Sample St', null, 'Testville', 'Samplia', '12 Sample St Testville', 'City Samplia');                    -- 112: the city word sits in the old street, the old city holds City and the province
select pg_temp.mk7(113, '12 Sample St', null, 'Testville', 'Samplia', '9 Other Ave', 'Otherton');                                  -- 113: a newer run holds 112's old words
select pg_temp.mk7(114, '12 Sample St', null, 'Testville', 'Samplia', '12 Sample St Testville', 'Otherton Samplia');              -- 114: the city word sits in the old street and the old city holds a real other city
select pg_temp.mk7(115, '12 Sample St', null, 'Testville', 'Samplia', '9 Other Ave', 'Otherton');                                  -- 115: a newer run holds 114's old words
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(113), '09000000100', null, '12 Sample St Testville', 'City Samplia', pg_temp.d1()),
       ((select id from t_run2), pg_temp.eid(115), '09000000100', null, '12 Sample St Testville', 'Otherton Samplia', pg_temp.d1());
select is(pg_temp.adr(112), false, 'address city: an app city word written into the old street, with only City and the province in the old city, is the same address (catches: the moved city word counted as a changed city)');
select is(pg_temp.adr(113), false, 'address city: a newer run holding the city word in its street and only City and the province in its city supersedes the row (catches: the same wrong changed city in the superseded rule)');
select is(pg_temp.adr(114), true, 'address city (deny): the city word in the old street next to an old city holding another real city word is listed (catches: the moved-word exemption hiding a real old-only city word)');
select is(pg_temp.adr(115), true, 'address city (deny): a newer run holding the city word in its street next to a real other city word does not supersede the row');
-- 116-117: the old street's extra word names the old barangay, and the old city holds a word beyond the generic and province ones (Testville), so the app's North is no moved city (117: a newer run).
select pg_temp.mk7(116, '12 Sample St', null, 'North Testville', 'Samplia', '12 Sample St Brgy North', 'Testville City');          -- 116: the old street's North is a barangay, the old city names Testville
select pg_temp.mk7(117, '12 Sample St', null, 'North Testville', 'Samplia', '9 Other Ave', 'Otherton');                           -- 117: a newer run holds 116's old words
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day)
values ((select id from t_run2), pg_temp.eid(117), '09000000100', null, '12 Sample St Brgy North', 'Testville City', pg_temp.d1());
select is(pg_temp.adr(116), true, 'address city (deny): an app city word that matches the old street''s barangay word is listed when the old city holds another place word (catches: the moved-word exemption hiding a changed city behind a barangay word)');
select is(pg_temp.adr(117), true, 'address city (deny): a newer run with that old street and city does not supersede the row (catches: the same exemption in the superseded rule)');

-- (20270219100300, 20270222120100) speed. The list ran into the API's 8 s statement limit on the live data because a word helper (search_path '', so never inlined) ran for EVERY snapshot row, nearly all of
-- them with the same address on both sides. 20270222120100 computes the words inline, so no helper may run per snapshot row: a call count is the cheap, steady proof (a timing budget would depend on the
-- machine). 1,200 more guards, of which only 240 differ after normalising. Cell shapes by n % 20: 0 truly different; 1 split between street and city; 2 the old site adds words; 3-5 and 11-18 byte-equal
-- (3-5 also carry an app barangay and province); 6 case / spacing; 7 no-break, tab and ideographic spaces; 8 the no-value spellings 'N/A' vs '-'; 9 blank app address vs an 'N/A' padded with every other
-- character of the whitespace class (the inline class must trim them all, or the 'N/A' reads as the words n, a and the row is listed); 10 both blank; 19 odd spaces AND a different city.
-- The rule is restated below with the reference normaliser _old_site_norm_text as the oracle.
create temp table t_bulk as
select n, 'CCX-' || lpad(n::text, 4, '0') as code, n % 20 as m,
  case n % 20 when 2 then '12 Sample St Brgy X' when 9 then null when 10 then '' else '12 Sample St' end as e_street,
  case n % 20 when 1 then 'Brgy X, Testville City' when 9 then null when 10 then '' when 8 then 'N/A' else 'Testville City' end as e_city,
  case n % 20 when 0 then '9 Other Ave' when 1 then '12 Sample St Brgy X' when 2 then '12 Sample St' when 6 then '  12 SAMPLE   st '
              when 7 then '12' || chr(160) || 'Sample' || chr(9) || 'St' || chr(12288) when 9 then chr(28) || chr(133) || chr(5760) || chr(8232) || ' N/A' || chr(8233) || chr(8239) || chr(8287) || chr(11) || chr(31) || chr(8202) when 10 then null
              when 19 then '12' || chr(160) || 'Sample' || chr(9) || 'St' || chr(12288) else '12 Sample St' end as o_street,
  case n % 20 when 0 then 'Otherton' when 6 then 'testville city' when 7 then 'Testville' || chr(8195) || 'City' when 8 then '-' when 9 then '-' when 10 then null
              when 19 then 'Otherton' else 'Testville City' end as o_city,
  case when n % 20 between 3 and 5 then 'Q' end as e_brgy, case when n % 20 between 3 and 5 then 'Samplia' end as e_prov
  from generate_series(1, 1200) n;
insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date, contact_number, civil_status, street, city, barangay, province)
select pg_temp.eid(1000 + b.n), 'guard', 'reserve', 'Test', 'Guard1' || lpad(b.n::text, 4, '0'), b.code, date '2024-01-01', '09000000100', 'single', b.e_street, b.e_city, b.e_brgy, b.e_prov from t_bulk b;
insert into public.old_site_guard_details (import_run_id, employee_id, contact_number, civil_status, street, city, export_day, contact_since, civil_status_since)
select (select id from t_run), pg_temp.eid(1000 + b.n), '09000000100', null, b.o_street, b.o_city, pg_temp.d1(), pg_temp.d1(), pg_temp.d1() from t_bulk b;
create function pg_temp.tok(p_parts text[], p_brgy_cell int) returns table (cell int, tok text, dr boolean) language plpgsql as $f$
-- the tagged words of each cell in order (the reference normaliser, then a split on non-alphanumerics). A number right after a barangay word, or after one filler word that follows it, or the
-- first word of cell p_brgy_cell (the app's barangay cell), becomes 'b:<number>'; every other word keeps its text. The look-back stays inside its cell.
-- dr = the word only leads into a tagged number and is dropped from the word lists (a barangay word or a filler word right before the number, a barangay word before a filler before the number,
-- a filler word that opens the barangay cell before its number); the flags are still read from every token.
declare
  c int; n text; ws text[]; i int;
  v_brgy text[] := array['brgy', 'bgy', 'brg', 'bry', 'brngy', 'barangay'];
  v_fill text[] := array['no', 'num', 'number', 'blg'];
begin
  for c in 1 .. coalesce(array_length(p_parts, 1), 0) loop
    n := public._old_site_norm_text(p_parts[c]);
    if n is null then continue; end if;
    select coalesce(array_agg(u.x order by u.ord), '{}'::text[]) into ws from unnest(regexp_split_to_array(n, '[^[:alnum:]]+')) with ordinality as u(x, ord) where u.x <> '';
    for i in 1 .. coalesce(array_length(ws, 1), 0) loop
      cell := c;
      tok := ws[i];
      dr := (ws[i] = any (v_brgy) and ((i + 1 <= array_length(ws, 1) and ws[i + 1] ~ '^[0-9]+$') or (i + 2 <= array_length(ws, 1) and ws[i + 1] = any (v_fill) and ws[i + 2] ~ '^[0-9]+$')))
            or (ws[i] = any (v_fill) and i + 1 <= array_length(ws, 1) and ws[i + 1] ~ '^[0-9]+$' and ((i >= 2 and ws[i - 1] = any (v_brgy)) or (c = p_brgy_cell and i = 1)));
      if ws[i] ~ '^[0-9]+$' and ((i >= 2 and ws[i - 1] = any (v_brgy)) or (i >= 3 and ws[i - 1] = any (v_fill) and ws[i - 2] = any (v_brgy)) or (c = p_brgy_cell and (i = 1 or (i = 2 and ws[1] = any (v_fill))))) then
        tok := 'b:' || ws[i];
      end if;
      return next;
    end loop;
  end loop;
end $f$;
create function pg_temp.ms(p_tok text[]) returns text[] language sql immutable as $f$
  -- a plain number as often as it occurs, any other token (a word, a tagged barangay number) once
  select coalesce(array_agg(x.t order by x.t collate "C"), '{}'::text[])
    from (select t from unnest(p_tok) as t where t ~ '^[0-9]+$' union all select distinct t from unnest(p_tok) as t where t !~ '^[0-9]+$') x
$f$;
create function pg_temp.untag(p_a text[]) returns text[] language sql immutable as $f$
  select array(select regexp_replace(e, '^b:', '') from unnest(p_a) as e)
$f$;
create function pg_temp.within(p_a text[], p_b text[]) returns boolean language sql immutable as $f$
  -- multiset containment: no word occurs more often in p_a than in p_b
  select not exists (select 1 from (select a.w, count(*) as n from unnest(p_a) as a(w) group by a.w) ca
                      where ca.n > (select count(*) from unnest(p_b) as b(w) where b.w = ca.w))
$f$;
create function pg_temp.rel(p_o text[], p_app text[]) returns text language plpgsql as $f$
-- 20270228120000's address rule (20270222130000's with the lead-in words dropped on a side whose tags are not read as plain numbers, a changed city needing a real extra word that is no app city word moved into the old street, and the province gate) between an old-site address (street, city) and the app's (street, barangay, city, province), spelt out step by step:
-- 'old_empty' (no old-site words), 'app_empty' (no app words: listed), 'same' or 'differ'
declare
  o text[]; oy text[]; core text[]; fl text[]; city text[]; ok text[]; oyk text[]; corek text[]; flk text[]; cityk text[]; sb text[]; sbk text[]; pv text[]; ob boolean; ab boolean; oh boolean; ah boolean; cf boolean; ap boolean;
  v_brgy text[] := array['brgy', 'bgy', 'brg', 'bry', 'brngy', 'barangay'];
  v_citygen text[] := array['city', 'municipality', 'of'];
begin
  o := pg_temp.ms(array(select t.tok from pg_temp.tok(p_o, 0) t where not t.dr));
  oy := pg_temp.ms(array(select t.tok from pg_temp.tok(p_o, 0) t where t.cell = 2 and not t.dr));
  core := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell <= 3 and not t.dr));
  fl := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where not t.dr));
  city := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell = 3 and not t.dr));
  -- the same lists with the lead-in words kept: a side whose b:N tags the bare-number fallback reads as plain numbers uses these
  ok := pg_temp.ms(array(select t.tok from pg_temp.tok(p_o, 0) t));
  oyk := pg_temp.ms(array(select t.tok from pg_temp.tok(p_o, 0) t where t.cell = 2));
  corek := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell <= 3));
  flk := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t));
  cityk := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell = 3));
  -- the app's own street and barangay words (cells 1-2), with and without the dropped lead-in words
  sb := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell <= 2 and not t.dr));
  sbk := pg_temp.ms(array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell <= 2));
  pv := array(select t.tok from pg_temp.tok(p_app, 2) t where t.cell = 4);
  if cardinality(o) = 0 then return 'old_empty'; end if;
  if cardinality(fl) = 0 then return 'app_empty'; end if;
  ob := exists (select 1 from unnest(o) as e where e like 'b:%');
  ab := exists (select 1 from unnest(fl) as e where e like 'b:%');
  oh := exists (select 1 from pg_temp.tok(p_o, 0) t where t.tok = any (v_brgy));
  ah := exists (select 1 from pg_temp.tok(p_app, 2) t where t.cell = 2 or (t.cell <= 3 and t.tok = any (v_brgy)));
  if ob and not ab and not ah then
    o := pg_temp.untag(ok); oy := pg_temp.untag(oyk);
  elsif ab and not ob and not oh then
    core := pg_temp.untag(corek); fl := pg_temp.untag(flk); city := pg_temp.untag(cityk); sb := pg_temp.untag(sbk);
  end if;
  -- the two city cells each hold a word the other lacks and at least one of those extra words is real (not a generic city word, not a word of the app's province cell): a changed city
  -- (the app has a province when its province cell holds any word). An app-only city word that sits among the old side's words (so in the old street) and not among the app's own street and barangay
  -- words is a city moved into the old street: not a real extra word, but only when the old city cell holds nothing but generic and province words.
  ap := exists (select 1 from pg_temp.tok(p_app, 2) t where t.cell = 4);
  cf := ap and exists (select 1 from unnest(city) as e where e <> all (oy)) and exists (select 1 from unnest(oy) as e where e <> all (city))
        and exists (select 1 from (select e from unnest(city) as e where e <> all (oy) and not (e = any (o) and e <> all (sb) and not exists (select 1 from unnest(oy) as g where g <> all (v_citygen) and g <> all (pv))) union all select e from unnest(oy) as e where e <> all (city)) x where x.e <> all (v_citygen) and x.e <> all (pv));
  if pg_temp.within(o, core)
     or (cardinality(core) > 0 and pg_temp.within(core, o) and not cf)
     or (cardinality(city) > 0 and pg_temp.within(city, o) and pg_temp.within(o, fl) and not cf) then
    return 'same';
  end if;
  return 'differ';
end $f$;
create function pg_temp.plain_rule_listed() returns text language sql as $f$
  -- 20270228120000's address rule over every snapshot row with the reference normaliser on every row: the answer the inline list has to give
  select coalesce(string_agg(e.guard_code, ',' order by e.guard_code), '')
    from public.old_site_guard_details s
    join public.employees e on e.id = s.employee_id
   where s.import_run_id = (select id from t_run)
     and pg_temp.rel(array[s.street, s.city], array[e.street, e.barangay, e.city, e.province]) in ('differ', 'app_empty')
     and not exists (select 1 from public.old_site_guard_details x
                      where x.employee_id = s.employee_id and x.import_run_id > s.import_run_id
                        and pg_temp.rel(array[x.street, x.city], array[e.street, e.barangay, e.city, e.province]) = 'same')
$f$;
set local track_functions = 'all';
create temp table t_calls as
select coalesce(pg_stat_get_xact_function_calls('public._old_site_address_words(text,text)'::regprocedure), 0)
     + coalesce(pg_stat_get_xact_function_calls('public._old_site_norm_text(text)'::regprocedure), 0) as c0;
create temp table t_fast as select * from public.accessibility_old_site_differences_list(pg_temp.u(11), 'address', null, 0);
select is((select (coalesce(pg_stat_get_xact_function_calls('public._old_site_address_words(text,text)'::regprocedure), 0)
                 + coalesce(pg_stat_get_xact_function_calls('public._old_site_norm_text(text)'::regprocedure), 0) - c0) < 1000 from t_calls), true,
          'speed: one list call runs the address helpers only for listed rows, never for every snapshot row (catches: a helper running per row again, the live 8 s timeout)');
select is((select coalesce(string_agg(distinct guard_code, ',' order by guard_code), '') from t_fast where code = 'ok'), pg_temp.plain_rule_listed(),
          'speed: the inline list returns exactly the guards the plain word rule lists, over the fixtures and the 1,200 odd-space / no-value / split / subset / barangay rows (catches: the inline whitespace class or no-value list drifting from _old_site_norm_text, or the prefilter dropping a row the rule lists)');
select is((select count(*)::int from t_fast f join t_bulk b on b.code = f.guard_code where b.m in (0, 19)) || ',' || (select count(*)::int from t_fast f join t_bulk b on b.code = f.guard_code where b.m not in (0, 19)),
          '120,0', 'speed: of the bulk guards exactly the 120 truly different ones are listed, among them the odd-space row whose city differs (catches: a normalisation that is too loose hiding a difference)');

-- the field filter and the per-field counts
create function pg_temp.fl(p_field text, p_limit int default null, p_offset int default 0) returns table (code text, total int, cc int, vc int, ac int, f text, n text)
language sql as $f$
  select l.code, l.total_count, l.contact_count, l.civil_status_count, l.address_count, l.field, l.guard_code from public.accessibility_old_site_differences_list(pg_temp.u(11), p_field, p_limit, p_offset) l
$f$;
select is((select count(*)::int from pg_temp.fl('address') where code <> 'ok' or f is distinct from 'address'), 0, 'field filter: address returns only address rows (catches: the filter being ignored)');
select is((select count(*)::int from pg_temp.fl('contact') where code <> 'ok' or f is distinct from 'contact'), 0, 'field filter: contact returns only contact rows');
select is((select count(*)::int from pg_temp.fl('civil_status') where code <> 'ok' or f is distinct from 'civil_status'), 0, 'field filter: civil_status returns only civil status rows');
select is((select min(total) = max(total) and max(total) = max(ac) and count(*) = max(ac) and max(total) < (select max(total) from pg_temp.fl(null)) from pg_temp.fl('address')), true,
          'field filter: total_count is the filtered list''s size (= address_count), smaller than the whole list (catches: total_count staying the unfiltered size)');
select is((select string_agg(n, ',' order by n) from pg_temp.fl('address', 2, 1)), (select string_agg(n, ',' order by n) from (select n from pg_temp.fl('address') order by n offset 1 limit 2) x),
          'field filter: paging runs inside the filtered list in the same order (catches: paging the whole list, then filtering the page)');
select is((select contact_count || ',' || civil_status_count || ',' || address_count from public.accessibility_old_site_differences_list(pg_temp.u(11), null, 1, 0) limit 1),
          (select (count(*) filter (where field = 'contact'))::text || ',' || (count(*) filter (where field = 'civil_status'))::text || ',' || (count(*) filter (where field = 'address'))::text
             from public.accessibility_old_site_differences_list(pg_temp.u(11), null, null, 0) where code = 'ok'),
          'counts: the three counts equal a group-by of the unfiltered list, even on a one-row page (catches: counts of the page, not the list)');
select is((select count(distinct (cc, vc, ac))::int from (select * from pg_temp.fl(null) union all select * from pg_temp.fl('address') union all select * from pg_temp.fl('contact', 1, 0)) z), 1,
          'counts: every row carries the same three counts whatever the filter and page');
select is((select string_agg(code, ',') || ',' || count(*)::text || ',' || coalesce(max(f), '-') from pg_temp.fl('phone')), 'bad_field,1,-', 'bad field: an unknown field gives one bad_field row and no data (catches: an unknown value reaching the filter as "all")');
select is((select string_agg(code, ',') from public.accessibility_old_site_differences_list(pg_temp.u(14), 'address', null, 0)), 'not_allowed', 'field filter (deny): a guard account with a field gets one not_allowed row');
select is((select string_agg(code, ',') from public.accessibility_old_site_differences_list(pg_temp.u(14), 'phone', null, 0)), 'not_allowed', 'field filter (deny): the actor is checked before the field: a guard account with a bad field is still not_allowed');
select is((select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(13), 'address', null, 0) where code = 'ok'), 0, 'field filter (deny): an inactive admin gets no data');
select is((select count(*)::int from public.accessibility_old_site_differences_list(pg_temp.u(12), 'address', null, 0) where code = 'ok'), (select max(ac) from pg_temp.fl('address')), 'field filter (allow): an admin without the HR edit right may still read a field');

-- no data row: an offset past the end, and a field with no rows, each give ONE no_rows row that still carries the sizes (old-site streets and cities are emptied last, so address has no rows)
select is((select string_agg(code, ',') || ',' || max(total)::text from pg_temp.fl('contact', 2, 10000)), 'no_rows,' || (select max(cc)::text from pg_temp.fl('contact')),
          'no_rows: an offset past the end gives one no_rows row whose total_count is the filtered list''s size (catches: the page losing its counts)');
update public.old_site_guard_details set street = null, city = null;
select is((select code || ',' || total || ',' || ac || ',' || (cc > 0)::text || ',' || (vc > 0)::text || ',' || coalesce(f, '-') || ',' || coalesce(n, '-') from pg_temp.fl('address')), 'no_rows,0,0,true,true,-,-',
          'no_rows: a field with no rows gives one no_rows row carrying total 0 and the other fields'' counts, with no data columns (catches: an empty field leaving the screen without its counts)');
select is((select count(*)::int from pg_temp.fl('address')), 1, 'no_rows: and it is the only row');
select is((select count(*)::int from pg_temp.fl(null) where code = 'no_rows'), 0, 'no_rows: a list that has rows never returns one');

-- grants: both functions closed to sessions, the table too
select is((has_function_privilege('anon', 'public.accessibility_old_site_differences_list(uuid,text,integer,integer)', 'EXECUTE')
           or has_function_privilege('authenticated', 'public.accessibility_old_site_differences_list(uuid,text,integer,integer)', 'EXECUTE')
           or has_function_privilege('anon', 'public.accessibility_contact_use_old_site(uuid,uuid,text,text)', 'EXECUTE')
           or has_function_privilege('authenticated', 'public.accessibility_contact_use_old_site(uuid,uuid,text,text)', 'EXECUTE')
           or has_function_privilege('anon', 'public.accessibility_civil_use_old_site(uuid,uuid,text,text)', 'EXECUTE')
           or has_function_privilege('authenticated', 'public.accessibility_civil_use_old_site(uuid,uuid,text,text)', 'EXECUTE')), false, 'deny: no session role may call the list or either write function');
select is(to_regprocedure('public.accessibility_contact_differs_list(uuid,integer,integer)') is null, true, 'the old contact-only list function is gone (no shim)');
select is((has_function_privilege('anon', 'public._old_site_address_words(text,text)', 'EXECUTE') or has_function_privilege('authenticated', 'public._old_site_address_words(text,text)', 'EXECUTE')), false, 'deny: no session role may call the address-words helper');
select is((has_function_privilege('service_role', 'public._old_site_address_words(text,text)', 'EXECUTE') and has_function_privilege('service_role', 'public.accessibility_old_site_differences_list(uuid,text,integer,integer)', 'EXECUTE')), true, 'allow: the service role may call the list and the helper');
select is(to_regprocedure('public.accessibility_old_site_differences_list(uuid,integer,integer)') is null, true, 'the 3-argument list is gone (the after-deploy file drops it, so the API cannot see two overloads)');
select is(has_table_privilege('authenticated', 'public.employee_contact_confirmations', 'SELECT') or has_table_privilege('anon', 'public.employee_contact_confirmations', 'SELECT'), false, 'deny: no session role may read employee_contact_confirmations');

select * from finish();
rollback;
