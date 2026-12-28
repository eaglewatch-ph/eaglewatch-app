-- Proof for migration 20261108140300_doc201_renewed_source_counts.sql (per-source counts on the overview Renewed chips).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- Fixture events are dated 2031 so rows already on a dev stack cannot fall inside the windows asked below.
--
-- Under test: public.doc201_renewed_source_counts(p_since timestamptz) -> one row (total, by_hand, by_import, by_renewal).
--   1 each source counted, events not employees      2 the parts add up to the total
--   3 the window edge, Manila midnight               4 inactive employees excluded exactly as the list does
--   5 only renewals count (doc201_is_renewal)        6 parity with the list-shaped query for the same filters
--   7 RLS: a caller who cannot read employees        8 attributes + grants (invoker, search_path, anon denied)
-- Employees are numbered: pg_temp.eid(n).
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20a00-0000-4000-8000-0000000000a1', 'pgtap-rsc-admin@pgtap.invalid',   'authenticated', 'authenticated'),
  ('d0c20a00-0000-4000-8000-0000000000b1', 'pgtap-rsc-pending@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'  where id = 'd0c20a00-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'pending' where id = 'd0c20a00-0000-4000-8000-0000000000b1';

insert into public.clients (id, name) values ('d0c20a00-0000-4000-8000-0000000000d1', 'pgTAP RSC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20a00-0000-4000-8000-000000000001', 'pgTAP RSC D1', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000000d1', '2025-01-01');
-- open types, like every type renewed today (a new type is HR-only unless said otherwise)
insert into public.document_types (id, key, label, hr_only) values
  ('d0c20a00-0000-4000-8000-00000000a001', 'pgtap_rsc_a', 'pgTAP RSC A', false),
  ('d0c20a00-0000-4000-8000-00000000a002', 'pgtap_rsc_b', 'pgTAP RSC B', false);
insert into public.doc201_import_batches (id, status) values ('d0c20a00-0000-4000-8000-0000000000b1', 'committed');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20a00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c20a00-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c20a00-0000-4000-8000-00000000a002'::uuid $$;
-- the window start the list passes: the Manila midnight that starts 2031-10-23
create function pg_temp.since() returns timestamptz language sql immutable as $$ select '2031-10-23 00:00:00+08'::timestamptz $$;
create function pg_temp.rsc(p_since timestamptz) returns table(total bigint, by_hand bigint, by_import bigint, by_renewal bigint)
  language sql as $$ select * from public.doc201_renewed_source_counts(p_since) $$;

-- 1..13 on duty, 14..18 one per inactive status, 19 suspended (NOT an inactive status)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard',
       case n when 14 then 'resigned' when 15 then 'dismissed' when 16 then 'awol_permanent' when 17 then 'deceased'
              when 18 then 'backout' when 19 then 'suspended' else 'on_duty' end,
       'd0c20a00-0000-4000-8000-000000000001'::uuid, 'pgtap', 'rsc-' || n
  from generate_series(1, 19) n;

-- two approved portal submissions (the renewal source); status approved so the pending-uniqueness index stays out of it
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by) values
  ('d0c20a00-0000-4000-8000-00000000c001', pg_temp.eid(8),  pg_temp.ta(), 'approved', '2032-01-01', 'pgtap/rsc-1.pdf', 'd0c20a00-0000-4000-8000-0000000000a1'),
  ('d0c20a00-0000-4000-8000-00000000c002', pg_temp.eid(13), pg_temp.ta(), 'approved', '2032-01-01', 'pgtap/rsc-2.pdf', 'd0c20a00-0000-4000-8000-0000000000a1');

-- Event fixture. src: B = import (batch), S = portal renewal (submission), H = hand edit (no batch / submission).
-- In-window ones (>= since = 2031-10-22 16:00:00Z):
--   IMPORT   e1 type A, e2 type A, e3 type A exactly AT the window start, e12 type A (kind renewed, NULL old expiry)
--   HAND     e1 type B (SAME employee as an import event: events, not employees), e5 type A, e6 type A (expired -> future), e19 type A (suspended)
--   RENEWAL  e8 type A, e13 type A
-- Out of the count:
--   e4  import one second BEFORE the window start         e7  hand edit that is an early extension (old expiry >= its Manila day)
--   e9  hand edit with a NULL old expiry (Added)           e10 newly_expired (not a renewal kind)   e11 new_record
--   e14..e18 a counted kind (import / hand / renewal) on each of the five inactive statuses
insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
select case when c.src = 'B' then 'd0c20a00-0000-4000-8000-0000000000b1'::uuid end,
       case when c.src = 'S' then c.sub end,
       pg_temp.eid(c.n), c.typ, c.kind, c.old_expiry, c.new_expiry, c.created_at
  from (values
    -- counted
    (1,  'B', null::uuid, pg_temp.ta(), 'renewed',     '2031-01-01'::date, '2032-01-01'::date, '2031-10-30 03:00:00+00'::timestamptz),
    (2,  'B', null,       pg_temp.ta(), 'renewed',     '2031-01-01',       '2032-01-01',       '2031-10-30 03:00:00+00'),
    (3,  'B', null,       pg_temp.ta(), 'renewed',     '2031-01-01',       '2032-01-01',       '2031-10-22 16:00:00+00'),
    (12, 'B', null,       pg_temp.ta(), 'renewed',     null,               '2032-01-01',       '2031-11-02 03:00:00+00'),
    (1,  'H', null,       pg_temp.tb(), 'manual_edit', '2031-10-01',       '2032-06-01',       '2031-10-30 03:00:00+00'),
    (5,  'H', null,       pg_temp.ta(), 'manual_edit', '2031-10-01',       '2032-06-01',       '2031-10-30 03:00:00+00'),
    (6,  'H', null,       pg_temp.ta(), 'manual_edit', '2031-10-01',       '2032-06-01',       '2031-11-03 03:00:00+00'),
    (19, 'H', null,       pg_temp.ta(), 'manual_edit', '2031-10-01',       '2032-06-01',       '2031-11-03 03:00:00+00'),
    (8,  'S', 'd0c20a00-0000-4000-8000-00000000c001', pg_temp.ta(), 'renewed', '2031-01-01', '2032-01-01', '2031-10-31 03:00:00+00'),
    (13, 'S', 'd0c20a00-0000-4000-8000-00000000c002', pg_temp.ta(), 'renewed', '2031-01-01', '2032-01-01', '2031-11-04 03:00:00+00'),
    -- not counted: outside the window / not a renewal
    (4,  'B', null,       pg_temp.ta(), 'renewed',     '2031-01-01',       '2032-01-01',       '2031-10-22 15:59:59+00'),
    (7,  'H', null,       pg_temp.ta(), 'manual_edit', '2032-01-01',       '2033-01-01',       '2031-10-30 03:00:00+00'),
    (9,  'H', null,       pg_temp.ta(), 'manual_edit', null,               '2032-01-01',       '2031-10-30 03:00:00+00'),
    (10, 'B', null,       pg_temp.ta(), 'newly_expired', '2031-01-01',     '2032-01-01',       '2031-10-30 03:00:00+00'),
    (11, 'B', null,       pg_temp.ta(), 'new_record',  null,               '2032-01-01',       '2031-10-30 03:00:00+00'),
    -- a counted kind on each inactive status
    (14, 'B', null,       pg_temp.ta(), 'renewed',     '2031-01-01',       '2032-01-01',       '2031-10-30 03:00:00+00'),
    (15, 'H', null,       pg_temp.ta(), 'manual_edit', '2031-10-01',       '2032-06-01',       '2031-10-30 03:00:00+00'),
    (16, 'B', null,       pg_temp.ta(), 'renewed',     '2031-01-01',       '2032-01-01',       '2031-10-30 03:00:00+00'),
    (17, 'H', null,       pg_temp.ta(), 'manual_edit', '2031-10-01',       '2032-06-01',       '2031-10-30 03:00:00+00'),
    (18, 'B', null,       pg_temp.ta(), 'renewed',     '2031-01-01',       '2032-01-01',       '2031-10-30 03:00:00+00')
  ) as c(n, src, sub, typ, kind, old_expiry, new_expiry, created_at);

-- ---- 1. each source counted; events, not employees --------------------------------------------------------------------
select is((select total      from pg_temp.rsc(pg_temp.since())), 10::bigint, '1a. total = 10 renewal events in the window');
select is((select by_import  from pg_temp.rsc(pg_temp.since())),  4::bigint, '1b. import = e1, e2, e3 (at the window start), e12 (NULL old expiry)');
select is((select by_hand    from pg_temp.rsc(pg_temp.since())),  4::bigint, '1c. by hand = e1 (type B), e5, e6, e19 (a suspended guard is not inactive)');
select is((select by_renewal from pg_temp.rsc(pg_temp.since())),  2::bigint, '1d. renewal = e8, e13 (renewed events carrying a submission)');
select is((select count(*) from pg_temp.rsc(pg_temp.since())), 1::bigint, '1e. exactly one row comes back');
select is((select count(distinct e.employee_id) from public.employee_document_events e
            where e.employee_id not between pg_temp.eid(14) and pg_temp.eid(18) and e.employee_id <= pg_temp.eid(19)
              and e.doc201_is_renewal and e.created_at >= pg_temp.since()),
          9::bigint, '1f. fixture sanity: 9 distinct employees behind the 10 events, so the total counts events (e1 has two)');

-- ---- 2. the parts add up to the total ---------------------------------------------------------------------------------
select ok((select total = by_hand + by_import + by_renewal from pg_temp.rsc(pg_temp.since())), '2a. total = by_hand + by_import + by_renewal');
select ok((select total = by_hand + by_import + by_renewal from pg_temp.rsc('2031-10-01 00:00:00+08')), '2b. ...in a wider window too');
select ok((select total = by_hand + by_import + by_renewal from pg_temp.rsc('2040-01-01 00:00:00+08')), '2c. ...and in an empty one');

-- ---- 3. the window edge, in Manila time --------------------------------------------------------------------------------
select is((select by_import from pg_temp.rsc('2031-10-23 00:00:00+08')), 4::bigint,
          '3a. an event at exactly the Manila midnight (16:00:00Z the day before) is inside the window');
select is((select by_import from pg_temp.rsc('2031-10-23 00:00:01+08')), 3::bigint,
          '3b. one second later it is outside');
select is((select by_import from pg_temp.rsc('2031-10-22 23:59:59+08')), 5::bigint,
          '3c. a window starting one second BEFORE the Manila midnight takes in e4 (created 15:59:59Z)');
select is((select total from pg_temp.rsc('2040-01-01 00:00:00+08')), 0::bigint, '3d. a window starting after every event: zero, still one row of zeros');
select is((select by_hand + by_import + by_renewal from pg_temp.rsc('2040-01-01 00:00:00+08')), 0::bigint, '3e. ...for each part');

-- ---- 4. inactive employees excluded exactly as the list does ------------------------------------------------------------
select is((select count(*) from public.employee_document_events e join public.employees m on m.id = e.employee_id
            where e.employee_id between pg_temp.eid(14) and pg_temp.eid(18) and e.doc201_is_renewal and e.created_at >= pg_temp.since()),
          5::bigint, '4a. fixture sanity: five renewal events sit on the five inactive statuses');
select is((select total from pg_temp.rsc(pg_temp.since())), 10::bigint, '4b. none of the five (resigned, dismissed, awol_permanent, deceased, backout) is in the total');
update public.employees set status = 'on_duty' where id = pg_temp.eid(14);
select is((select by_import from pg_temp.rsc(pg_temp.since())), 5::bigint, '4c. positive control: reactivating the resigned guard adds its import event');
update public.employees set status = 'resigned' where id = pg_temp.eid(14);

-- ---- 5. only renewals count --------------------------------------------------------------------------------------------
select is((select count(*) from public.employee_document_events e
            where e.kind in ('renewed', 'manual_edit') and e.created_at >= pg_temp.since() and not e.doc201_is_renewal
              and e.employee_id in (pg_temp.eid(7), pg_temp.eid(9))),
          2::bigint, '5a. fixture sanity: the early extension (e7) and the Added edit (e9) are kind-eligible, in the window, not renewals, and stay out of the total');
select is((select count(*) from public.employee_document_events e
            where e.kind in ('newly_expired', 'new_record') and e.created_at >= pg_temp.since() and e.employee_id in (pg_temp.eid(10), pg_temp.eid(11))),
          2::bigint, '5b. fixture sanity: the newly_expired and new_record events exist in the window and stay out of the total');

-- ---- 6. parity with the list-shaped query (what PostgREST builds for loadRenewedPage's filters) -----------------------------
select is((select total from pg_temp.rsc(pg_temp.since())),
          (select count(*) from public.employee_document_events e join public.employees m on m.id = e.employee_id
            where e.kind in ('renewed', 'manual_edit') and e.doc201_is_renewal and e.created_at >= pg_temp.since()
              and m.status not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')),
          '6a. total = the list query''s exact count for the same window');
select is((select by_hand from pg_temp.rsc(pg_temp.since())),
          (select count(*) from public.employee_document_events e join public.employees m on m.id = e.employee_id
            where e.kind = 'manual_edit' and e.doc201_is_renewal and e.created_at >= pg_temp.since()
              and m.status not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')),
          '6b. ...and each part = the list narrowed to that source (applyRenewalSourceFilter: hand)');
select is((select by_import + by_renewal from pg_temp.rsc(pg_temp.since())),
          (select count(*) from public.employee_document_events e join public.employees m on m.id = e.employee_id
            where e.kind = 'renewed' and e.created_at >= pg_temp.since()
              and m.status not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')),
          '6c. ...import + renewal = the renewed-kind rows');

-- ---- 7. RLS: the caller's visibility applies ----------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c20a00-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select total from public.doc201_renewed_source_counts(pg_temp.since())), 10::bigint, '7a. an active admin gets the full count');
select set_config('request.jwt.claims', '{"sub":"d0c20a00-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is((select total from public.doc201_renewed_source_counts(pg_temp.since())), 0::bigint,
          '7b. a caller whose profile is not active reads no employees, so counts none of their events (invoker, not definer)');
select is((select by_hand + by_import + by_renewal from public.doc201_renewed_source_counts(pg_temp.since())), 0::bigint, '7c. ...for every part');
reset role;

-- ---- 8. attributes + grants ---------------------------------------------------------------------------------------------
select ok((select not prosecdef and provolatile = 's' and prolang = (select oid from pg_language where lanname = 'sql')
             from pg_proc where oid = 'public.doc201_renewed_source_counts(timestamptz)'::regprocedure),
          '8a. SECURITY INVOKER, STABLE, LANGUAGE sql');
select ok((select proconfig @> array['search_path=""'] from pg_proc where oid = 'public.doc201_renewed_source_counts(timestamptz)'::regprocedure),
          '8b. search_path is pinned to the empty path');
select ok(not has_function_privilege('anon', 'public.doc201_renewed_source_counts(timestamptz)', 'EXECUTE'), '8c. anon cannot execute it');
select ok(has_function_privilege('authenticated', 'public.doc201_renewed_source_counts(timestamptz)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_renewed_source_counts(timestamptz)', 'EXECUTE'),
          '8d. authenticated and service_role can execute it');

select * from finish();
rollback;
