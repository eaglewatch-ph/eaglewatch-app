-- Proof for migration 20261207100000 (public.doc201_licence_no_date_rows, the "No licence date" list of the Licences tab: ACTIVE GUARDS whose
-- employees.license_expiry_date IS NULL). Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- The stack may hold other employees, so the fixture-only assertions filter on the name 'pgtapnd'; the partition proof is global.
--
--   M  membership: NULL-date active guards in; a dated guard, resigned / dismissed / deceased guards, and NON-guard staff (supervisor, office) with a NULL
--      date out; a pending renewal marker hides the guard unless p_include_pending; a pending submission with no marker is in and flagged;
--      licence_expiry_date, hard_copy_state and last_notice_at are NULL on every row.
--   P  PARTITION with doc201_licence_due_rows: every active guard is in exactly one of the two lists (global and fixture).
--   S  scope: p_all false with NULL / empty scope = no rows; one detachment = only its guards; a guard with no detachment is in "all" only.
--   Q  search; O  order and paging (name / detachment, 'expiry' falls back to name, unique order, total_count).
--   E  sweep exclusion: the notice eligibility function and a manual (Notify now) enqueue refuse a no-date guard; nothing is written.
--   U  doc201_licence_due_rows untouched (identity arguments, result shape, ACL, still excludes the NULL-date guard).
--   G  grants: service_role only, SECURITY DEFINER with a pinned search_path, real callers refused.
begin;
create extension if not exists pgtap with schema extensions;
select plan(65);

create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c23e00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c23e00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.u_admin() returns uuid language sql immutable as $$ select 'd0c23e00-0000-4000-b000-000000000001'::uuid $$;
create function pg_temp.u_guard() returns uuid language sql immutable as $$ select 'd0c23e00-0000-4000-b000-000000000002'::uuid $$;

insert into auth.users (id, email, aud, role) values
  (pg_temp.u_admin(), 'pgtap-nd-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  (pg_temp.u_guard(), 'pgtap-nd-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active', full_name = 'ND Admin' where id = pg_temp.u_admin();
update public.profiles set roles = array['guard'], status = 'active', full_name = 'ND Guard' where id = pg_temp.u_guard();

insert into public.clients (id, name) values ('d0c23e00-0000-4000-8000-0000000000d1', 'pgTAP ND Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP ND D' || n, 'NCR', 'Pgtap City', 'd0c23e00-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;

-- people (first name 'pgtapnd', so the fixture is isolated by search). Detachment A = d1, B = d2, none = g9.
--   1 NULL date (A)   2 NULL date (B)   3 DATED (A)   4 resigned, NULL (A)   5 dismissed, NULL (B)   6 deceased, NULL (A)
--   7 NULL + pending stub with marker (A)   8 NULL + pending submission, NO marker (B)   9 NULL, no detachment
--   10 / 11 identical name 'tie' (A), NULL   12 SUPERVISOR-type, NULL date (A)   13 OFFICE-type, NULL date (B)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code)
select pg_temp.eid(n),
       case n when 12 then 'supervisor' when 13 then 'office' else 'guard' end,
       case n when 4 then 'resigned' when 5 then 'dismissed' when 6 then 'deceased' else 'on_duty' end,
       case when n in (2, 5, 8, 13) then pg_temp.did(2) when n = 9 then null else pg_temp.did(1) end,
       'pgtapnd', case when n in (10, 11) then 'tie' else 'g' || lpad(n::text, 2, '0') end, 'ND-' || lpad(n::text, 4, '0')
  from unnest(array[1,2,3,4,5,6,7,8,9,10,11,12,13]) n;
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(12));
update public.employees set license_expiry_date = pg_temp.today() + 10 where id = pg_temp.eid(3);

create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(7), pg_temp.tl(), null);
insert into public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
select pg_temp.eid(n), pg_temp.tl(), 'pending', '2031-01-01', 'pgtap-nd/e' || n, pg_temp.u_admin() from unnest(array[7, 8]) n;
update public.employee_document_records r set pending_renewal_id = s.id
  from public.doc201_renewal_submissions s
 where s.employee_id = r.employee_id and s.file_path = 'pgtap-nd/e7' and r.employee_id = pg_temp.eid(7);

-- the list, as the service role would call it
create function pg_temp.rows_(p_pending boolean, p_scope uuid[], p_all boolean, p_search text, p_sort text, p_limit int, p_offset int)
  returns table (employee_id uuid, full_name text, guard_code text, status text, detachment_id uuid, detachment_name text, supervisor_names text[],
    licence_expiry_date date, renewal_in_review boolean, submission_marker_missing boolean, hard_copy_state text, last_notice_at timestamptz, total_count bigint)
  language sql as
  $$ select * from public.doc201_licence_no_date_rows(p_pending, p_scope, p_all, p_search, p_sort, p_limit, p_offset) $$;
create function pg_temp.fx(p_pending boolean default false) returns text language sql as
  $$ select coalesce(string_agg(replace(guard_code, 'ND-', ''), ',' order by guard_code), '') from pg_temp.rows_(p_pending, null, true, 'pgtapnd', null, null, 0) $$;
create function pg_temp.due_(p_pending boolean) returns table (employee_id uuid) language sql as
  $$ select d.employee_id from public.doc201_licence_due_rows(pg_temp.today(), null, null, false, p_pending, null, true, null, null, null, 0) d $$;

-- ---- M. membership -----------------------------------------------------------------------------------------------------------------------
select is(pg_temp.fx(), '0001,0002,0008,0009,0010,0011',
          'M1. population: a dated guard (3), resigned / dismissed / deceased (4 5 6), a marker-carrying pending stub (7) and the supervisor / office staff (12 13) are out; a pending submission with no marker (8) is in');
select is(pg_temp.fx(true), '0001,0002,0007,0008,0009,0010,0011', 'M2. include_pending adds back the guard whose record carries a pending marker');
select is((select renewal_in_review from pg_temp.rows_(true, null, true, 'ND-0007', null, 10, 0)), true, 'M3. g7 (marker set) shows renewal_in_review');
select is((select submission_marker_missing from pg_temp.rows_(true, null, true, 'ND-0007', null, 10, 0)), false, 'M4. ... and is not flagged marker-missing');
select is((select submission_marker_missing from pg_temp.rows_(false, null, true, 'ND-0008', null, 10, 0)), true, 'M5. g8 (pending submission, no marker) is flagged marker-missing');
select is((select renewal_in_review from pg_temp.rows_(false, null, true, 'ND-0008', null, 10, 0)), false, 'M6. ... and is not "in review"');
select is((select count(*) from pg_temp.rows_(true, null, true, 'pgtapnd', null, null, 0) where submission_marker_missing), 1::bigint, 'M7. only g8 is flagged');
select is((select count(*) from pg_temp.rows_(true, null, true, 'pgtapnd', null, null, 0)
            where licence_expiry_date is not null or hard_copy_state is not null or last_notice_at is not null), 0::bigint,
          'M8. licence_expiry_date, hard_copy_state and last_notice_at are NULL on every row');
select is((select count(*) from pg_temp.rows_(true, null, true, 'pgtapnd', null, null, 0) where employee_id in (pg_temp.eid(3), pg_temp.eid(4), pg_temp.eid(5), pg_temp.eid(6))), 0::bigint,
          'M9. even with pending rows included: the dated guard and the resigned / dismissed / deceased ones stay out');
select is((select count(*) from pg_temp.rows_(true, null, true, null, null, null, 0) r join public.employees e on e.id = r.employee_id where e.employee_type <> 'guard'), 0::bigint,
          'M10. only guards, over the whole stack: no supervisor / office / sa employee is ever listed (owner decision 2026-11-16)');
select is((select count(*) from pg_temp.rows_(true, null, true, 'pgtapnd', null, null, 0) where employee_id in (pg_temp.eid(12), pg_temp.eid(13))), 0::bigint,
          'M11. the NULL-date supervisor (12) and office employee (13) of the fixture are out');
select is((select detachment_name from pg_temp.rows_(false, null, true, 'ND-0009', null, 10, 0)), null, 'M12. a guard with no detachment is listed with a NULL detachment (all-scope)');
select is((select supervisor_names from pg_temp.rows_(false, null, true, 'ND-0001', null, 10, 0)), array['g12, pgtapnd'], 'M13. supervisor_names = the detachment''s supervisors');
select is((select supervisor_names from pg_temp.rows_(false, null, true, 'ND-0002', null, 10, 0)), array[]::text[], 'M14. a detachment with no supervisor = an empty array');

-- ---- P. partition with doc201_licence_due_rows --------------------------------------------------------------------------------------------
select is((select count(*) from pg_temp.rows_(true, null, true, null, null, null, 0)) + (select count(*) from pg_temp.due_(true)),
          (select count(*) from public.employees e where e.employee_type = 'guard' and e.status not in ('dismissed','backout','resigned','awol_permanent','deceased')),
          'P1. over the whole stack (pending included): no-date list + dated list = every active guard');
select is((select count(*) from pg_temp.rows_(true, null, true, null, null, null, 0) n join pg_temp.due_(true) d on d.employee_id = n.employee_id), 0::bigint,
          'P2. ... and no guard is in both');
select is((select count(*) from pg_temp.rows_(false, null, true, 'pgtapnd', null, null, 0)) + (select count(*) from pg_temp.due_(false) d join public.employees e on e.id = d.employee_id where e.first_name = 'pgtapnd'),
          7::bigint, 'P3. fixture, pending suppressed: 6 no-date + 1 dated = the 7 active fixture guards without a pending marker (all but g7)');
select is((select count(*) from pg_temp.rows_(true, null, true, 'pgtapnd', null, null, 0)) + (select count(*) from pg_temp.due_(true) d join public.employees e on e.id = d.employee_id where e.first_name = 'pgtapnd'),
          8::bigint, 'P4. fixture, pending included: 7 + 1 = all 8 active fixture guards');
select is((select count(*) from pg_temp.due_(true) d where d.employee_id = pg_temp.eid(1)), 0::bigint, 'P5. the dated list does not carry a no-date guard (g1)');

-- ---- S. scope ---------------------------------------------------------------------------------------------------------------------------------
select is((select count(*) from pg_temp.rows_(false, null, false, null, null, 100, 0)), 0::bigint, 'S1. p_all false + NULL scope = no rows, never all');
select is((select count(*) from pg_temp.rows_(false, '{}'::uuid[], false, null, null, 100, 0)), 0::bigint, 'S2. p_all false + empty scope = no rows');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by guard_code) from pg_temp.rows_(false, array[pg_temp.did(2)], false, 'pgtapnd', null, 100, 0)), '0002,0008',
          'S3. scope = detachment B: only B guards (not the dismissed g5, not the office g13)');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by guard_code) from pg_temp.rows_(false, array[pg_temp.did(1)], false, 'pgtapnd', null, 100, 0)), '0001,0010,0011',
          'S4. scope = detachment A: only A guards, and never the NULL-detachment g9');
select is((select count(*) from pg_temp.rows_(false, array[pg_temp.did(2)], true, 'pgtapnd', null, 100, 0)), 6::bigint, 'S5. p_all true ignores the scope array (the admin gate decides)');
select is((select count(*) from pg_temp.rows_(false, array[pg_temp.did(1), pg_temp.did(2)], false, 'pgtapnd', null, 100, 0) where employee_id = pg_temp.eid(9)), 0::bigint,
          'S6. the no-detachment guard is in "all" only, in no scope');

-- ---- Q. search -----------------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(replace(guard_code, 'ND-', ''), ',') from pg_temp.rows_(false, null, true, 'ND-0002', null, 10, 0)), '0002', 'Q1. search matches the guard code');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by guard_code) from pg_temp.rows_(false, null, true, 'pgTAP ND D2', null, 10, 0)), '0002,0008', 'Q2. search matches the detachment name');
select is((select count(*) from pg_temp.rows_(false, null, true, 'pgtapnd%', null, 100, 0)), 0::bigint, 'Q3. a LIKE wildcard in the search is literal');
select is((select count(*) from pg_temp.rows_(false, null, true, 'tie', null, 100, 0)), 2::bigint, 'Q4. search matches the name');
select is((select count(*) from pg_temp.rows_(false, null, true, '   ', null, null, 0) where full_name like '%pgtapnd'), 6::bigint, 'Q5. a blank search is no search');

-- ---- O. order and paging ---------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'name:asc', 100, 0)) x),
          '0001,0002,0008,0009,0010,0011', 'O1. name:asc; the identical-name pair (10, 11) is ordered by employee_id');
select is((select replace(guard_code, 'ND-', '') from pg_temp.rows_(false, null, true, 'pgtapnd', 'name:desc', 1, 0)), '0010', 'O2. name:desc: the "tie" names come first, the lower employee_id of the two first');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'detachment:asc', 100, 0)) x),
          '0001,0010,0011,0002,0008,0009', 'O3. detachment:asc: D1 (by name), D2, then the NULL detachment last');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'detachment:desc', 100, 0)) x),
          '0002,0008,0001,0010,0011,0009', 'O4. detachment:desc: D2 first, the NULL detachment still last');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'expiry:asc', 100, 0)) x),
          '0001,0002,0008,0009,0010,0011', 'O5. there is no date to sort by: expiry (the UI''s default) falls back to name');
select is((select count(*) from pg_temp.rows_(false, null, true, 'pgtapnd', 'bogus; drop table x', 100, 0)), 6::bigint, 'O6. an unknown sort is harmless');
select is((select count(distinct employee_id) from generate_series(0, 5) i, lateral pg_temp.rows_(false, null, true, 'pgtapnd', 'name:asc', 1, i)), 6::bigint,
          'O7. p_limit 1 pages over 6 guards (two identical names) return each guard exactly once');
select is((select count(*) from generate_series(0, 5) i, lateral pg_temp.rows_(false, null, true, 'pgtapnd', 'detachment:asc', 1, i)), 6::bigint, 'O8. ... and 6 pages in all, none empty');
select is((select total_count from pg_temp.rows_(false, null, true, 'pgtapnd', 'name:asc', 2, 2) limit 1), 6::bigint, 'O9. total_count is the unpaged count on a middle page');
select is((select count(*) from pg_temp.rows_(false, null, true, 'pgtapnd', 'name:asc', 4, 4)), 2::bigint, 'O10. the last page holds the remainder');
select is((select count(*) from pg_temp.rows_(false, null, true, 'pgtapnd', 'name:asc', null, 0)), 6::bigint, 'O11. p_limit NULL = every row (no cap)');

-- O12-O16 (#2620): code | status | renewal sort; hard_copy has no state in this list, so it falls back to name.
update public.employees set status = 'borrowed' where id = pg_temp.eid(2);
update public.employees set status = 'suspended' where id = pg_temp.eid(8);
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'code:desc', 100, 0)) x), '0011,0010,0009,0008,0002,0001', 'O12. code:desc reverses the guard code order');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'status:asc', 100, 0)) x), '0002,0001,0009,0010,0011,0008', 'O13. status:asc: borrowed, on_duty (by name), suspended');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(true, null, true, 'pgtapnd', 'renewal:asc', 100, 0)) x), '0007,0001,0002,0008,0009,0010,0011', 'O14. renewal:asc puts the guard with a renewal in review (g7) first, the rest by name');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(true, null, true, 'pgtapnd', 'renewal:desc', 100, 0)) x), '0001,0002,0008,0009,0010,0011,0007', 'O15. renewal:desc puts it last');
select is((select string_agg(replace(guard_code, 'ND-', ''), ',' order by rn) from (select guard_code, row_number() over () rn from pg_temp.rows_(false, null, true, 'pgtapnd', 'hard_copy:asc', 100, 0)) x), '0001,0002,0008,0009,0010,0011', 'O16. hard_copy is not a sort here (no state): it falls back to name');

-- ---- E. a no-date guard can never enter the notice sweep ---------------------------------------------------------------------------------------------
create function pg_temp.ch(p_roles text[], p_stages text[], p_ch text[]) returns jsonb language sql immutable as
  $$ select jsonb_object_agg(r, (select jsonb_object_agg(s, case when r = any (p_roles) and s = any (p_stages) then to_jsonb(p_ch) else '[]'::jsonb end)
                                   from unnest(array['expiring', 'expired']) s))
       from unnest(array['guard', 'supervisor', 'hr']) r $$;
create function pg_temp.nd_ids() returns uuid[] language sql stable as $$ select array_agg(pg_temp.eid(n)) from unnest(array[1, 2, 8, 9, 10, 11]) n $$;
select is((select count(*) from public.doc201_licence_notice_eligible(pg_temp.today(), pg_temp.nd_ids())), 0::bigint, 'E1. doc201_licence_notice_eligible returns none of the no-date guards');
select is((select count(*) from public.doc201_licence_notice_eligible(pg_temp.today() + 400, pg_temp.nd_ids())), 0::bigint, 'E2. ... however far ahead the day is asked');
create function pg_temp.man_status(p_guard int) returns text language sql as
  $$ select r ->> 'status'
       from jsonb_array_elements(public.doc201_licence_notice_enqueue(pg_temp.today(), pg_temp.ch(array['guard', 'supervisor', 'hr'], array['expiring', 'expired'], array['in_app', 'email']),
                                                                       pg_temp.u_admin(), array[pg_temp.eid(p_guard)], 'manual:' || gen_random_uuid()) -> 'results') r
      where r ->> 'employee_id' = pg_temp.eid(p_guard)::text $$;
select is(pg_temp.man_status(1), 'not_eligible', 'E3. a manual Notify now for a no-date guard (g1) is refused: not_eligible');
select is(pg_temp.man_status(8), 'not_eligible', 'E4. ... also for the guard with a pending submission and no marker (g8)');
select is((select count(*) from public.doc201_licence_notice_members where employee_id = any (pg_temp.nd_ids())), 0::bigint, 'E5. no notice member row was written for any no-date guard');

-- ---- U. the dated list is untouched --------------------------------------------------------------------------------------------------------------------
select is(pg_get_function_identity_arguments('public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure),
          'p_today date, p_from date, p_to date, p_expired_only boolean, p_include_pending boolean, p_scope uuid[], p_all boolean, p_search text, p_sort text, p_limit integer, p_offset integer',
          'U1. doc201_licence_due_rows keeps its identity arguments (no overload was added)');
select is(pg_get_function_result('public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure),
          pg_get_function_result('public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure),
          'U2. the no-date list returns exactly the same columns, in the same order and types, as the dated list');
select is((select count(*) from pg_proc where proname = 'doc201_licence_due_rows' and pronamespace = 'public'::regnamespace), 1::bigint, 'U3. there is still exactly one doc201_licence_due_rows');
select ok(not has_function_privilege('authenticated', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'),
          'U4. its ACL is unchanged (service_role only)');

-- ---- G. grants -----------------------------------------------------------------------------------------------------------------------------------------------
select ok(has_function_privilege('service_role', 'public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'), 'G1. service_role can execute');
select ok(not has_function_privilege('anon', 'public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'), 'G2. anon cannot execute');
select ok(not has_function_privilege('authenticated', 'public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE'), 'G3. authenticated cannot execute');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure and a.grantee = 0),
          'G4. no PUBLIC grant');
select is((select prosecdef from pg_proc where oid = 'public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure), true, 'G5. SECURITY DEFINER');
select is((select proconfig from pg_proc where oid = 'public.doc201_licence_no_date_rows(boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure), array['search_path=public'], 'G6. search_path is pinned');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23e00-0000-4000-b000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select * from public.doc201_licence_no_date_rows(false, null, true, null, null, 10, 0) $$, '42501', null, 'G7. an admin-tier session cannot call it directly (the server gate does)');
select set_config('request.jwt.claims', '{"sub":"d0c23e00-0000-4000-b000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select * from public.doc201_licence_no_date_rows(false, null, true, null, null, 10, 0) $$, '42501', null, 'G8. nor a guard session');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_licence_no_date_rows(false, null, true, null, null, 10, 0) $$, '42501', null, 'G9. nor anon');
reset role;
set local role service_role;
select is((select count(*) from public.doc201_licence_no_date_rows(false, null, true, 'pgtapnd', null, 100, 0)), 6::bigint, 'G10. service_role calls it and gets the rows');
reset role;

select * from finish();
rollback;
