-- Proof for migration 20261109150000_doc201_copy_tables.sql, section 8 (clinic planner): doc201_clinic_episodes + doc201_clinic_flow.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- The real APE / Chest PA / drug test document types are used (the functions key on medical_cert + chest_xray); the existing records of
-- the two clinic types are deleted INSIDE this transaction so a dev stack's data cannot move a count. Fixture dates are 2031.
--
-- doc201_clinic_episodes(p_from = 2031-10-15, p_months = 4): distinct ACTIVE guards over APE + Chest PA
--   e1 both documents overdue -> ONE overdue guard   e2 one overdue + one future -> overdue, not a cohort member
--   e3 two future dates -> cohort of the EARLIEST month only   e4 no APE record -> its Chest PA month   e5 no Chest PA record, APE overdue
--   e6 APE overdue but a pending renewal (ignored) + Chest PA in 2032-01 -> that cohort   e7 inactive   e8 beyond the horizon
--   e9 APE exactly on p_from (not overdue: expiry < p_from)
-- doc201_clinic_flow(2031-10-01 .. 2031-11-30): measured clearances per Manila day, reconstructed by walking the current expiry back.
--   f1 staggered renewals (APE Mon 10-06 while Chest PA is still expired; Chest PA Fri 10-10): the single clearance is Friday
--   f2 both documents the same day = 1   f3 partial completion (APE renewed, Chest PA still expired) = none
--   f4 batch import day: three guards, both documents, one created_at = 3   f5 no record of Chest PA: APE alone clears = 1
--   f5b early renewal of a valid APE (old expiry after the day) = none   f6 hand renewal (manual_edit) = 1
--   f7 a typo fix (past -> past) is not a renewal   f8 scope: a drug test renewal moves nothing   f9 inactive guard
--   f10 a newly_expired event alone moves nothing; inflow comes from the expiry date crossing (g10 crosses 10-26; g11 both on 11-03 -> 11-04, once;
--       g12 second document crossing while already overdue adds nothing)
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

insert into auth.users (id, email, aud, role) values
  ('d0c20b00-0000-4000-8000-0000000000a1', 'pgtap-cpl-admin@pgtap.invalid',   'authenticated', 'authenticated'),
  ('d0c20b00-0000-4000-8000-0000000000b1', 'pgtap-cpl-pending@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c20b00-0000-4000-8000-0000000000c1', 'pgtap-cpl-guard@pgtap.invalid',   'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'  where id = 'd0c20b00-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'pending' where id = 'd0c20b00-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['guard'], status = 'active'  where id = 'd0c20b00-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('d0c20b00-0000-4000-8000-0000000000d1', 'pgTAP CPL Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20b00-0000-4000-8000-000000000001', 'pgTAP CPL D1', 'NCR', 'Pgtap City', 'd0c20b00-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.doc201_import_batches (id, status) values ('d0c20b00-0000-4000-8000-0000000000b1', 'committed');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20b00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ape()  returns uuid language sql stable as $$ select id from public.document_types where key = 'medical_cert' $$;
create function pg_temp.cpa()  returns uuid language sql stable as $$ select id from public.document_types where key = 'chest_xray' $$;
create function pg_temp.drug() returns uuid language sql stable as $$ select id from public.document_types where key = 'drug_test' $$;

-- a dev stack's own clinic records must not move a count
delete from public.employee_document_records where document_type_id in (pg_temp.ape(), pg_temp.cpa());

-- 1..60 on duty; the inactive ones are set right after
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20b00-0000-4000-8000-000000000001'::uuid, 'pgtap', 'cpl-' || n
  from generate_series(1, 60) n;
update public.employees set status = 'resigned'  where id = pg_temp.eid(7);   -- e7
update public.employees set status = 'dismissed' where id = pg_temp.eid(49);                                  -- f9

insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by) values
  ('d0c20b00-0000-4000-8000-00000000c001', pg_temp.eid(6), pg_temp.ape(), 'pending', '2032-01-01', 'pgtap/cpl-1.pdf', 'd0c20b00-0000-4000-8000-0000000000a1');

-- ===== episodes: current records ====================================================================================
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (pg_temp.eid(1), pg_temp.ape(), '2031-09-01', null), (pg_temp.eid(1), pg_temp.cpa(), '2031-09-10', null),
  (pg_temp.eid(2), pg_temp.ape(), '2031-10-01', null), (pg_temp.eid(2), pg_temp.cpa(), '2031-12-20', null),
  (pg_temp.eid(3), pg_temp.ape(), '2031-11-05', null), (pg_temp.eid(3), pg_temp.cpa(), '2031-12-05', null),
  (pg_temp.eid(4), pg_temp.cpa(), '2031-12-10', null),
  (pg_temp.eid(5), pg_temp.ape(), '2031-08-01', null),
  (pg_temp.eid(6), pg_temp.ape(), '2031-08-01', 'd0c20b00-0000-4000-8000-00000000c001'), (pg_temp.eid(6), pg_temp.cpa(), '2032-01-10', null),
  (pg_temp.eid(7), pg_temp.ape(), '2031-08-01', null),
  (pg_temp.eid(8), pg_temp.ape(), '2033-01-01', null), (pg_temp.eid(8), pg_temp.cpa(), '2033-02-01', null),
  (pg_temp.eid(9), pg_temp.ape(), '2031-10-15', null), (pg_temp.eid(9), pg_temp.cpa(), '2031-10-15', null);

create function pg_temp.epi(p_month text) returns bigint language sql as
  $$ select coalesce((select guards from public.doc201_clinic_episodes('2031-10-15', 4) where month = p_month), 0) $$;

-- ---- 1. backlog + cohorts as distinct guards --------------------------------------------------------------------------
select is(pg_temp.epi('overdue'), 3::bigint, '1a. backlog = e1 (both overdue, counted once), e2, e5 (no Chest PA record): three guards');
select is(pg_temp.epi('2031-10'), 1::bigint, '1b. e9: an expiry exactly on p_from is not overdue, it is this month''s cohort');
select is(pg_temp.epi('2031-11'), 1::bigint, '1c. e3 sits in the month of its EARLIEST due date');
select is(pg_temp.epi('2031-12'), 1::bigint, '1d. ...not also in December (one visit renews both); e2 is backlog so not a December cohort; e4 (no APE record) is');
select is(pg_temp.epi('2032-01'), 1::bigint, '1e. e6: the APE with a pending renewal is ignored, so the guard is the Chest PA''s January cohort');
select is((select count(*) from public.doc201_clinic_episodes('2031-10-15', 4)), 5::bigint, '1f. exactly the five buckets above: the inactive guard (e7) and the beyond-horizon guard (e8) add none');
select is((select sum(guards)::bigint from public.doc201_clinic_episodes('2031-10-15', 4)), 7::bigint, '1g. seven distinct guards in all');

-- ---- 2. backlog parity vs a SQL distinct-guard count -------------------------------------------------------------------
select is(pg_temp.epi('overdue'),
          (select count(distinct r.employee_id) from public.employee_document_records r join public.employees e on e.id = r.employee_id
            where r.document_type_id in (pg_temp.ape(), pg_temp.cpa()) and r.expiry_date < '2031-10-15' and r.pending_renewal_id is null
              and e.status not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')),
          '2a. backlog = the distinct-guard count of the same filters, computed independently');
select is((select sum(due_count)::bigint from public.doc201_due_by_month('2031-10-15', 4) where month = 'overdue' and doc_key in ('medical_cert', 'chest_xray')),
          4::bigint, '2b. fixture sanity: the per-DOCUMENT figure for the same backlog is 4 (e1 counts twice), so the unit really changed');

-- ---- 3. flow fixtures ------------------------------------------------------------------------------------------------
-- current records AFTER every event below (the walk-back starts from these)
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values
  (pg_temp.eid(21), pg_temp.ape(), '2032-10-06'), (pg_temp.eid(21), pg_temp.cpa(), '2032-10-10'),          -- f1
  (pg_temp.eid(22), pg_temp.ape(), '2032-10-12'), (pg_temp.eid(22), pg_temp.cpa(), '2032-10-12'),          -- f2
  (pg_temp.eid(23), pg_temp.ape(), '2032-10-14'), (pg_temp.eid(23), pg_temp.cpa(), '2031-08-01'),          -- f3
  (pg_temp.eid(24), pg_temp.ape(), '2032-10-20'), (pg_temp.eid(24), pg_temp.cpa(), '2032-10-20'),          -- f4 x3
  (pg_temp.eid(25), pg_temp.ape(), '2032-10-20'), (pg_temp.eid(25), pg_temp.cpa(), '2032-10-20'),
  (pg_temp.eid(26), pg_temp.ape(), '2032-10-20'), (pg_temp.eid(26), pg_temp.cpa(), '2032-10-20'),
  (pg_temp.eid(27), pg_temp.ape(), '2032-10-21'),                                                           -- f5 (no Chest PA record)
  (pg_temp.eid(28), pg_temp.ape(), '2032-12-01'),                                                           -- f5b early renewal
  (pg_temp.eid(29), pg_temp.ape(), '2032-09-01'),                                                           -- f6 hand renewal
  (pg_temp.eid(30), pg_temp.ape(), '2031-09-05'),                                                           -- f7 typo fix
  (pg_temp.eid(31), pg_temp.ape(), '2031-09-01'), (pg_temp.eid(31), pg_temp.cpa(), '2031-09-01'),          -- f8 expired APE+CPA, only a drug test renewed
  (pg_temp.eid(49), pg_temp.ape(), '2032-10-30'),                                                           -- f9 inactive
  (pg_temp.eid(40), pg_temp.ape(), '2031-10-25'),                                                           -- f10/g10 crosses 10-26
  (pg_temp.eid(41), pg_temp.ape(), '2035-01-01'),                                                           -- newly_expired event, far-future expiry
  (pg_temp.eid(42), pg_temp.ape(), '2031-11-03'), (pg_temp.eid(42), pg_temp.cpa(), '2031-11-03'),          -- g11 both cross 11-04
  (pg_temp.eid(43), pg_temp.ape(), '2031-11-05'), (pg_temp.eid(43), pg_temp.cpa(), '2031-11-10');          -- g12 first crossing 11-06 only
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(31), pg_temp.drug(), '2032-10-25');

insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
select case when c.kind = 'manual_edit' then null else 'd0c20b00-0000-4000-8000-0000000000b1'::uuid end,
       pg_temp.eid(c.n), c.typ, c.kind, c.old_expiry, c.new_expiry, c.created_at
  from (values
    -- f1 staggered: APE Monday 2031-10-06, Chest PA Friday 2031-10-10 (03:00Z = 11:00 Manila)
    (21, pg_temp.ape(), 'renewed',     '2031-09-01'::date, '2032-10-06'::date, '2031-10-06 03:00:00+00'::timestamptz),
    (21, pg_temp.cpa(), 'renewed',     '2031-09-05',       '2032-10-10',       '2031-10-10 03:00:00+00'),
    -- f2 same day
    (22, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-12',       '2031-10-13 03:00:00+00'),
    (22, pg_temp.cpa(), 'renewed',     '2031-09-02',       '2032-10-12',       '2031-10-13 03:30:00+00'),
    -- f3 partial: APE only, Chest PA stays expired
    (23, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-14',       '2031-10-14 03:00:00+00'),
    -- f4 batch import day, one created_at for everything
    (24, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-20',       '2031-10-20 03:00:00+00'),
    (24, pg_temp.cpa(), 'renewed',     '2031-09-01',       '2032-10-20',       '2031-10-20 03:00:00+00'),
    (25, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-20',       '2031-10-20 03:00:00+00'),
    (25, pg_temp.cpa(), 'renewed',     '2031-09-01',       '2032-10-20',       '2031-10-20 03:00:00+00'),
    (26, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-20',       '2031-10-20 03:00:00+00'),
    (26, pg_temp.cpa(), 'renewed',     '2031-09-01',       '2032-10-20',       '2031-10-20 03:00:00+00'),
    -- f5 no record of Chest PA
    (27, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-21',       '2031-10-21 03:00:00+00'),
    -- f5b early renewal: the APE was still valid on the day (old expiry after it)
    (28, pg_temp.ape(), 'renewed',     '2031-12-01',       '2032-12-01',       '2031-10-22 03:00:00+00'),
    -- f6 hand renewal
    (29, pg_temp.ape(), 'manual_edit', '2031-09-01',       '2032-09-01',       '2031-10-23 03:00:00+00'),
    -- f7 typo fix, past -> past: not a renewal
    (30, pg_temp.ape(), 'manual_edit', '2031-09-01',       '2031-09-05',       '2031-10-24 03:00:00+00'),
    -- f8 scope: a drug test renewal for a guard whose APE and Chest PA stay expired
    (31, pg_temp.drug(), 'renewed',    '2031-09-01',       '2032-10-25',       '2031-10-25 03:00:00+00'),
    -- f9 inactive guard
    (49, pg_temp.ape(), 'renewed',     '2031-09-01',       '2032-10-30',       '2031-10-30 03:00:00+00'),
    -- f10 newly_expired events (imports write them) are not read
    (41, pg_temp.ape(), 'newly_expired', '2034-12-01',     '2035-01-01',       '2031-10-26 03:00:00+00'),
    (40, pg_temp.ape(), 'newly_expired', '2031-09-01',     '2031-10-25',       '2031-10-26 03:00:00+00')
  ) as c(n, typ, kind, old_expiry, new_expiry, created_at);

create function pg_temp.clr(p_day date) returns bigint language sql as
  $$ select coalesce((select clearances from public.doc201_clinic_flow('2031-10-01', '2031-11-30') where day = p_day), 0) $$;
create function pg_temp.inf(p_day date) returns bigint language sql as
  $$ select coalesce((select inflow from public.doc201_clinic_flow('2031-10-01', '2031-11-30') where day = p_day), 0) $$;

-- ---- 4. clearances ----------------------------------------------------------------------------------------------------
select is(pg_temp.clr('2031-10-06'), 0::bigint, '4a. f1: APE renewed Monday while Chest PA is still expired is NOT a clearance');
select is(pg_temp.clr('2031-10-10'), 1::bigint, '4b. f1: Chest PA on Friday is the single clearance');
select is(pg_temp.clr('2031-10-13'), 1::bigint, '4c. f2: both documents the same day = one clearance (two events)');
select is(pg_temp.clr('2031-10-14'), 0::bigint, '4d. f3: partial completion (Chest PA still expired) is not a clearance');
select is(pg_temp.clr('2031-10-20'), 3::bigint, '4e. f4: a batch import day: three guards = three clearances, not six events');
select is(pg_temp.clr('2031-10-21'), 1::bigint, '4f. f5: no record of Chest PA = not overdue, so the APE alone clears the guard');
select is(pg_temp.clr('2031-10-22'), 0::bigint, '4g. f5b: renewing an APE that was still valid is not a clearance');
select is(pg_temp.clr('2031-10-23'), 1::bigint, '4h. f6: a hand renewal (manual_edit, expired -> future) clears');
select is(pg_temp.clr('2031-10-24'), 0::bigint, '4i. f7: a typo fix (past -> past) is not a renewal');
select is(pg_temp.clr('2031-10-25'), 0::bigint, '4j. f8 scope: a drug test renewal moves nothing');
select is(pg_temp.clr('2031-10-30'), 0::bigint, '4k. f9: an inactive guard is not counted');
select is(pg_temp.clr('2031-10-26'), 0::bigint, '4l. f10: newly_expired events are not read');
select is((select sum(clearances)::bigint from public.doc201_clinic_flow('2031-10-01', '2031-11-30')), 7::bigint, '4m. seven clearances in the window in all');
select is((select count(*) from public.doc201_clinic_flow('2031-10-01', '2031-11-30') where clearances > 0), 5::bigint, '4n. on five distinct days');
select is((select sum(clearances)::bigint from public.doc201_clinic_flow('2031-10-11', '2031-11-30')), 6::bigint,
          '4o. a window starting after the Friday still sees the other six (the walk-back reads events after p_to/inside)');
select is((select sum(clearances)::bigint from public.doc201_clinic_flow('2031-10-01', '2031-10-09')), 0::bigint,
          '4p. a window ending before the Friday: the Monday APE alone is no clearance (the Friday event still feeds the walk-back)');

-- ---- 5. inflow from expiry dates crossing days ----------------------------------------------------------------------------
select is(pg_temp.inf('2031-10-26'), 1::bigint, '5a. g10: the APE expiring 10-25 crosses into overdue on 10-26 (and the newly_expired event next to it changes nothing)');
select is(pg_temp.inf('2031-11-04'), 1::bigint, '5b. g11: both documents crossing the same day = one guard');
select is(pg_temp.inf('2031-11-06'), 2::bigint, '5c. g12: the APE crosses 11-06 (and so does e3''s, from the episodes fixture: two guards) ...');
select is(pg_temp.inf('2031-11-11'), 0::bigint, '5d. ...and the Chest PA crossing 11-11 adds nothing, the guard is already overdue');
select is((select sum(inflow)::bigint from public.doc201_clinic_flow('2031-10-01', '2031-11-30')), 6::bigint, '5e. six inflow guard-days in all: g10, g11, g12 + e3, and e2 (10-02) and e9 (10-16) from the episodes fixture; the far-future newly_expired guard adds none');
select is(pg_temp.inf('2031-10-02') + pg_temp.inf('2031-10-16'), 2::bigint, '5f. the episodes fixture''s e2 and e9 cross on their own dates');

-- ---- 6. RLS: invoker, not definer -------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c20b00-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select guards from public.doc201_clinic_episodes('2031-10-15', 4) where month = 'overdue'), 6::bigint, '6a. an active admin gets the backlog (e1, e2, e5 + the flow fixture''s f3, f7, f8 guards)');
select is((select sum(clearances)::bigint from public.doc201_clinic_flow('2031-10-01', '2031-11-30')), 7::bigint, '6b. ...and the clearances');
select set_config('request.jwt.claims', '{"sub":"d0c20b00-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is((select count(*) from public.doc201_clinic_episodes('2031-10-15', 4)), 0::bigint,
          '6c. a caller whose profile is not active reads no employees, so sees no guards (invoker: the caller''s RLS applies)');
select is((select count(*) from public.doc201_clinic_flow('2031-10-01', '2031-11-30')), 0::bigint, '6d. ...and no flow');
reset role;
set local role anon;
select throws_ok($$select * from public.doc201_clinic_episodes('2031-10-15', 4)$$, '42501', null, '6e. anon cannot call the episodes function');
select throws_ok($$select * from public.doc201_clinic_flow('2031-10-01', '2031-11-30')$$, '42501', null, '6f. anon cannot call the flow function');
reset role;

-- ---- 7. attributes + grants --------------------------------------------------------------------------------------------
select ok((select not prosecdef and provolatile = 's' and proconfig @> array['search_path=""']
             from pg_proc where oid = 'public.doc201_clinic_episodes(date,int)'::regprocedure)
          and (select not prosecdef and provolatile = 's' and proconfig @> array['search_path=""']
             from pg_proc where oid = 'public.doc201_clinic_flow(date,date)'::regprocedure),
          '7a. both are SECURITY INVOKER, STABLE, search_path pinned to the empty path');
select ok(has_function_privilege('authenticated', 'public.doc201_clinic_episodes(date,int)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_clinic_episodes(date,int)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_clinic_flow(date,date)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_clinic_flow(date,date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_clinic_episodes(date,int)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_clinic_flow(date,date)', 'EXECUTE'),
          '7b. authenticated + service_role execute, anon does not');

select * from finish();
rollback;
