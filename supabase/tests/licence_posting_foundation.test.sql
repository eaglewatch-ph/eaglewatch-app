-- Proof for the expired-licence duty block, migration A (20261227100000_licence_posting_foundation.sql; plan docs/superpowers/plans/2026-11-17-licence-duty-block.md, Task 1).
-- Executed as the REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
--   1. verdict: boundary, NULL, pending renewal (marker and submission), rejected renewal, the PHT 14 / 15-day edge, scope (O1, D1)
--   2. same-statement changes (judged on NEW.*), the scope flip of a posted person (O7), the report-mode coverage count (F8)
--   3. trigger matrix in enforce and report
--   4. grant rules: single use, tuple binding, stale txid, forged settings, no session access to the owner-only tables
--   5. issuer allow / deny as real roles (override actor, entitlement matrix, owner-only functions)
--   6. provenance ledger: notes, rules 1-4 (supersede, spend + re-activate, amend, supersede-never-reactivated), partial UNIQUE, prune
--   7. INVOKER reads (state, precheck, flags), report / gap populations (has_provenance, stuck_day_off)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(188);

-- ---- fixtures (privileged connection) -------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'pgtap-lpf-editor@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a2', 'pgtap-lpf-restricted@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a3', 'pgtap-lpf-supervisor@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a4', 'pgtap-lpf-inactive@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a5', 'pgtap-lpf-classified@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a6', 'pgtap-lpf-guard@pgtap.invalid',      'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin', 'super_admin'], status = 'inactive' where id = 'a5a5a5a5-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000a6';
-- classification 'hr' may not WRITE section deployment; classification 'deployment' is unrestricted
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'deployment', 'write');

insert into public.clients (id, name) values ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP LPF Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'pgTAP LPF D1', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'pgTAP LPF D2', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d5d5d5d5-0000-4000-8000-000000000004', 'pgTAP LPF D4 closed', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000005', 'pgTAP LPF D5 open',   'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'operational', null);

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e5e5e5e5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('f5f5f5f5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns date language sql stable as $f$ select public.licence_posting_today() + n $f$;
-- one person; run as the privileged connection
create function pg_temp.mk(n int, p_type text default 'guard', p_status text default 'reserve', p_det uuid default null, p_exp date default null, p_ph boolean default false)
returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date, is_placeholder)
  values (pg_temp.g(n), p_type, p_status, p_det, p_exp, p_ph);
  return pg_temp.g(n);
end $f$;
create function pg_temp.events(p_emp uuid, p_outcome text default null) returns int language sql as $f$
  select count(*)::int from public.licence_posting_events where employee_id = p_emp and (p_outcome is null or outcome = p_outcome) $f$;
create function pg_temp.live(p_emp uuid) returns int language sql as $f$
  select count(*)::int from public.licence_applied_ops where employee_id = p_emp and superseded_at is null $f$;
-- pretend the live row was written by an EARLIER transaction (the whole test is one transaction, so rule 3 "amend" would otherwise apply)
create function pg_temp.age_ops(p_emp uuid) returns void language sql as $f$ update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = p_emp and superseded_at is null $f$;
create function pg_temp.as_user(p_uid text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true); end $f$;

-- ======================================================================================================================
-- 1. verdict
-- ======================================================================================================================
select is(public.licence_posting_verdict(null, 'guard', false, date '2026-11-18', date '2026-11-17'), 'valid', 'verdict: future date is valid');
select is(public.licence_posting_verdict(null, 'guard', false, date '2026-11-17', date '2026-11-17'), 'valid', 'verdict: expiring ON the day is still valid (boundary)');
select is(public.licence_posting_verdict(null, 'guard', false, date '2026-11-16', date '2026-11-17'), 'expired', 'verdict: yesterday is expired');
select is(public.licence_posting_verdict(null, 'guard', false, null, date '2026-11-17'), 'missing', 'verdict: NULL date is missing');
select is(public.licence_posting_verdict(null, 'supervisor', false, null, date '2026-11-17'), 'missing', 'scope: a supervisor with no date is missing (O1: supervisors do not escape)');
select is(public.licence_posting_verdict(null, 'sa', false, date '2026-11-16', date '2026-11-17'), 'expired', 'scope: an SA with a past date is expired');
select is(public.licence_posting_verdict(null, 'office', false, null, date '2026-11-17'), 'valid', 'scope: office staff are out of scope');
select is(public.licence_posting_verdict(null, 'guard', true, null, date '2026-11-17'), 'valid', 'scope: a placeholder (DMC free-text guard) is exempt (D1)');

-- pending renewal: record marker, pending submission, rejected renewal, and the PHT 14 / 15-day edge
select pg_temp.mk(1, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(2, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(3, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(4, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(5, 'guard', 'reserve', null, date '2026-11-01');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by, created_at)
select v.id::uuid, pg_temp.g(v.n), (select id from public.document_types where key = 'security_license'), v.st, date '2027-11-01', 'pgtap/lpf-' || v.n || '.pdf', 'a5a5a5a5-0000-4000-8000-0000000000a3', v.ts::timestamptz
  from (values ('a5000000-0000-4000-8000-000000000001', 1, 'pending',  '2026-11-10T00:00:00Z'),   -- submission only
               ('a5000000-0000-4000-8000-000000000002', 2, 'rejected', '2026-11-10T00:00:00Z'),   -- rejected renewal
               ('a5000000-0000-4000-8000-000000000003', 3, 'pending',  '2026-11-02T16:30:00Z'),   -- PHT 11-03: 14 days on 11-17
               ('a5000000-0000-4000-8000-000000000004', 4, 'pending',  '2026-11-02T15:30:00Z'),   -- PHT 11-02: 15 days on 11-17
               ('a5000000-0000-4000-8000-000000000005', 5, 'pending',  '2026-11-10T00:00:00Z')) v(id, n, st, ts);   -- record marker
insert into public.employee_document_records (employee_id, document_type_id, pending_renewal_id)
values (pg_temp.g(5), (select id from public.document_types where key = 'security_license'), 'a5000000-0000-4000-8000-000000000005');
-- the marker case is judged by the marker alone: the submission row of employee 5 is moved out of 'pending' so only the marker can count
update public.doc201_renewal_submissions set status = 'approved' where id = 'a5000000-0000-4000-8000-000000000005';
select is(public.licence_posting_verdict(pg_temp.g(1), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'pending: a pending submission suppresses expired');
select is(public.licence_posting_verdict(pg_temp.g(5), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'pending: the record marker alone suppresses expired');
select is(public.licence_posting_verdict(pg_temp.g(2), 'guard', false, date '2026-11-01', date '2026-11-17'), 'expired', 'pending: a REJECTED renewal does not suppress (rejected renewal still passing)');
select is(public.licence_posting_verdict(pg_temp.g(3), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'PHT edge: submitted 11-03 PHT is still pending on 11-17 (14 days)');
select is(public.licence_posting_verdict(pg_temp.g(4), 'guard', false, date '2026-11-01', date '2026-11-17'), 'expired', 'PHT edge: submitted 11-02 PHT (15 days) no longer counts; a UTC-date implementation inverts both edges');

-- R1-F3: the 14 days count from the EARLIEST submission for the same licence (equal old_expiry), not from each new submission (submit / withdraw / submit again).
select pg_temp.mk(300, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(301, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(302, 'guard', 'reserve', null, date '2026-11-01');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, old_expiry, file_path, submitted_by, created_at)
select v.id::uuid, pg_temp.g(v.n), (select id from public.document_types where key = 'security_license'), v.st, date '2027-11-01', v.oe::date, 'pgtap/lpf-r13-' || v.id || '.pdf', 'a5a5a5a5-0000-4000-8000-0000000000a3', v.ts::timestamptz
  from (values ('a5000000-0000-4000-8000-000000000301', 300, 'withdrawn', '2026-11-02T00:00:00Z', '2026-11-01'),   -- A: PHT 11-02, 15 days before 11-17
               ('a5000000-0000-4000-8000-000000000302', 300, 'pending',   '2026-11-16T16:00:00Z', '2026-11-01'),   -- B: filed again today, still pending
               ('a5000000-0000-4000-8000-000000000303', 301, 'pending',   '2026-11-12T00:00:00Z', '2026-11-01'),   -- a single pending one, 5 days ago
               ('a5000000-0000-4000-8000-000000000304', 302, 'approved',  '2026-09-01T00:00:00Z', '2025-09-01'),   -- an OLD approved renewal ...
               ('a5000000-0000-4000-8000-000000000305', 302, 'pending',   '2026-11-12T00:00:00Z', '2026-11-01')) v(id, n, st, ts, oe);   -- ... then a new pending one 5 days ago
select is(public.licence_posting_verdict(pg_temp.g(300), 'guard', false, date '2026-11-01', date '2026-11-17'), 'expired', 'R1-F3: withdrawn 15 days ago then a fresh pending one does not restart the 14 days (an unchanged expired licence)');
select is(public.licence_posting_verdict(pg_temp.g(301), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'R1-F3: a single pending submission 5 days ago still counts');
select is(public.licence_posting_verdict(pg_temp.g(302), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'R1-F3: an older APPROVED renewal (a different old_expiry) is not the anchor: the next licence cycle gets its own 14 days');
select is((select count(*)::int from public.licence_posting_report(date '2026-11-17') where employee_id = pg_temp.g(302)), 0, 'report: a new licence cycle (different old_expiry) with a pending renewal is not listed; the anchor is per old_expiry');

-- R2-B1 / R2-F1: the anchor follows the CURRENT licence (old_expiry), not submission status. A cycle closed by an import, or by a rejection followed by an HR
-- hand edit, leaves an old submission that must not anchor the next cycle's 14 days.
select pg_temp.mk(303, 'guard', 'reserve', null, date '2026-11-01');
select pg_temp.mk(304, 'guard', 'reserve', null, date '2026-11-01');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, old_expiry, file_path, submitted_by, created_at)
select v.id::uuid, pg_temp.g(v.n), (select id from public.document_types where key = 'security_license'), v.st, date '2027-11-01', v.oe::date, 'pgtap/lpf-r2-' || v.id || '.pdf', 'a5a5a5a5-0000-4000-8000-0000000000a3', v.ts::timestamptz
  from (values ('a5000000-0000-4000-8000-000000000306', 303, 'confirmed_by_import', '2026-06-01T00:00:00Z', '2025-11-01'),   -- previous cycle closed by an import
               ('a5000000-0000-4000-8000-000000000307', 303, 'pending',             '2026-11-12T00:00:00Z', '2026-11-01'),   -- fresh pending, the licence has a new expiry
               ('a5000000-0000-4000-8000-000000000308', 304, 'rejected',            '2024-11-10T00:00:00Z', '2024-11-01'),   -- rejected ~2 years ago, then HR hand-edited the expiry
               ('a5000000-0000-4000-8000-000000000309', 304, 'pending',             '2026-11-12T00:00:00Z', '2026-11-01')) v(id, n, st, ts, oe);   -- fresh pending
select is(public.licence_posting_verdict(pg_temp.g(303), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'R2-B1: a previous cycle closed confirmed_by_import does not anchor a fresh pending renewal with a new old_expiry');
select is(public.licence_posting_verdict(pg_temp.g(304), 'guard', false, date '2026-11-01', date '2026-11-17'), 'pending_renewal', 'R2-F1: an old rejected submission (different old_expiry after a hand edit) does not anchor a fresh pending renewal');

-- R2-B1 follow-on: no expiry on file (NULL old_expiry) is anchored too, so withdraw-and-refile does not restart the 14 days for a person with no date.
select pg_temp.mk(305, 'guard', 'reserve', null, null);
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, old_expiry, file_path, submitted_by, created_at)
select v.id::uuid, pg_temp.g(305), (select id from public.document_types where key = 'security_license'), v.st, date '2027-11-01', null, 'pgtap/lpf-r2n-' || v.id || '.pdf', 'a5a5a5a5-0000-4000-8000-0000000000a3', v.ts::timestamptz
  from (values ('a5000000-0000-4000-8000-000000000310', 'withdrawn', '2026-10-28T00:00:00Z'),   -- 20 days before 11-17
               ('a5000000-0000-4000-8000-000000000311', 'pending',   '2026-11-16T16:00:00Z')) v(id, st, ts);   -- filed again today
select is(public.licence_posting_verdict(pg_temp.g(305), 'guard', false, null, date '2026-11-17'), 'missing', 'R2-B1: NULL old_expiry withdrawn 20 days ago + NULL old_expiry pending today: the window is not restarted (no expiry on file is missing, not pending_renewal)');

-- ======================================================================================================================
-- 2. same-statement changes, scope flip, coverage (enforce unless noted)
-- ======================================================================================================================
update public.licence_posting_settings set mode = 'enforce' where id;
select is(public.licence_posting_mode(), 'enforce', 'mode flipped to enforce for the trigger tests');

select pg_temp.mk(10, 'guard', 'reserve', null, pg_temp.d(100));
select throws_ok($$update public.employees set status = 'on_duty', license_expiry_date = null where id = pg_temp.g(10)$$, 'EWL01', 'No licence expiry date on file',
  'same statement: posting while clearing the date is judged on the NEW (cleared) date, not the old valid one');
select pg_temp.mk(11, 'guard', 'reserve', null, pg_temp.d(-30));
select lives_ok($$update public.employees set status = 'on_duty', license_expiry_date = public.licence_posting_today() + 100 where id = pg_temp.g(11)$$,
  'same statement: posting while correcting the date passes (an expired reserve guard is not wrongly rejected)');
select pg_temp.mk(12, 'office', 'reserve', null, null);
select throws_ok($$update public.employees set employee_type = 'guard', status = 'on_duty' where id = pg_temp.g(12)$$, 'EWL01', null,
  'same statement: a type change plus posting is judged as the NEW type (office -> guard with no date)');

-- scope flip while posted (O7): allowed, logged, never refused
select pg_temp.mk(13, 'office', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', null);
select lives_ok($$update public.employees set employee_type = 'guard' where id = pg_temp.g(13)$$, 'scope flip: office -> guard while posted with no date is not refused (enforce)');
select is(pg_temp.events(pg_temp.g(13), 'entered_scope_flagged'), 1, 'scope flip: exactly one entered_scope_flagged event in enforce');
select pg_temp.mk(14, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', null, true);
select lives_ok($$update public.employees set is_placeholder = false where id = pg_temp.g(14)$$, 'scope flip: placeholder resolved while posted is not refused');
select is(pg_temp.events(pg_temp.g(14), 'entered_scope_flagged'), 1, 'scope flip: placeholder flip logs one entered_scope_flagged event');
select pg_temp.mk(15, 'office', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(50));
select lives_ok($$update public.employees set employee_type = 'guard' where id = pg_temp.g(15)$$, 'scope flip with a valid date passes');
select is(pg_temp.events(pg_temp.g(15)), 0, 'scope flip with a valid date writes no event (no spurious event)');
select pg_temp.mk(16, 'office', 'reserve', null, null);
select lives_ok($$update public.employees set employee_type = 'guard' where id = pg_temp.g(16)$$, 'scope flip of a person NOT posted passes');
select is(pg_temp.events(pg_temp.g(16)), 0, 'scope flip of a non-posted person writes no event');

-- ======================================================================================================================
-- 3. trigger matrix (enforce), then report
-- ======================================================================================================================
select pg_temp.mk(20, 'guard', 'reserve', null, pg_temp.d(-5));
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(20)$$, 'EWL01', null, 'enforce: reserve -> on_duty for an expired guard raises EWL01');
select is((select status from public.employees where id = pg_temp.g(20)), 'reserve', 'enforce: the refused write changed nothing');
select pg_temp.mk(21, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(21);
select lives_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(21)$$, 'enforce: on_duty -> on_duty at the same store passes (staying is not a posting)');
select throws_ok($$update public.employees set detachment_id = 'd5d5d5d5-0000-4000-8000-000000000002' where id = pg_temp.g(21)$$, 'EWL01', null, 'enforce: store A -> B for an expired on-duty guard raises');
select lives_ok($$update public.employees set detachment_id = null where id = pg_temp.g(21)$$, 'enforce: on_duty -> NULL store passes (D2: un-assigning is never a posting)');
select lives_ok($$update public.employees set status = 'on_sick_leave' where id = pg_temp.g(21)$$, 'enforce: on_duty -> leave passes (moving OFF duty is never blocked)');
select throws_ok($$insert into public.employees (id, employee_type, status, license_expiry_date) values (pg_temp.g(22), 'guard', 'on_duty', null)$$, 'EWL01', null, 'enforce: INSERT as on_duty with no date raises');
select lives_ok($$insert into public.employees (id, employee_type, status, license_expiry_date) values (pg_temp.g(23), 'office', 'on_duty', null)$$, 'enforce: INSERT of office staff passes');
select pg_temp.mk(24, 'supervisor', 'reserve', null, null);
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(24)$$, 'EWL01', 'No licence expiry date on file', 'enforce: a supervisor with no date is blocked (O1) with the fixed message');
select pg_temp.mk(25, 'guard', 'reserve', null, date '2026-03-05');
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(25)$$, 'EWL01', 'Licence expired on 5 Mar 2026', 'enforce: the fixed message carries the date as d Mon yyyy');

update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.mk(26, 'guard', 'reserve', null, pg_temp.d(-5));
select lives_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(26)$$, 'report: the same blocked write is NOT refused');
select is(pg_temp.events(pg_temp.g(26), 'would_block'), 1, 'report: one would_block event for it');
select is((select path from public.licence_posting_events where employee_id = pg_temp.g(26) and outcome = 'would_block'), 'trigger', 'report: an unlabelled path logs path = trigger');
-- coverage (F8)
select pg_temp.mk(27, 'guard', 'reserve', null, pg_temp.d(100));
update public.employees set status = 'on_duty' where id = pg_temp.g(27);
select is(pg_temp.events(pg_temp.g(27), 'unlabelled_posting'), 1, 'coverage: a posting of a VALID person by a plain UPDATE leaves one unlabelled_posting event (report)');
select pg_temp.mk(28, 'guard', 'reserve', null, pg_temp.d(100));
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
select public.licence_grant_override(pg_temp.g(28), 'on_duty', null, null, 'some_path');
update public.employees set status = 'on_duty' where id = pg_temp.g(28);
select is(pg_temp.events(pg_temp.g(28), 'unlabelled_posting'), 0, 'coverage: the same posting after the label issuer leaves none (a labelled path is not unwired)');
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.mk(29, 'guard', 'reserve', null, pg_temp.d(100));
update public.employees set status = 'on_duty' where id = pg_temp.g(29);
select is(pg_temp.events(pg_temp.g(29), 'unlabelled_posting'), 0, 'coverage: enforce writes no unlabelled_posting');

-- ======================================================================================================================
-- 4. grant rules (enforce)
-- ======================================================================================================================
select pg_temp.mk(30, 'guard', 'reserve', null, pg_temp.d(-5));
select pg_temp.mk(31, 'guard', 'reserve', null, pg_temp.d(-5));
insert into public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path, actor_id, reason)
values ('override', pg_temp.g(30), 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'test', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'because');
select throws_ok($$update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000002' where id = pg_temp.g(30)$$, 'EWL01', null, 'grant binding: a grant for store D1 does not cover store D2');
select throws_ok($$update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(31)$$, 'EWL01', null, 'grant binding: a grant for employee A does not cover employee B');
select lives_ok($$update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(30)$$, 'grant: the matching write passes');
select is(pg_temp.events(pg_temp.g(30), 'overridden'), 1, 'grant: one overridden event carrying the grant''s actor and reason');
select is((select reason from public.licence_posting_events where employee_id = pg_temp.g(30) and outcome = 'overridden'), 'because', 'grant: the event reason is the grant''s');
update public.employees set status = 'reserve', detachment_id = null where id = pg_temp.g(30);
select throws_ok($$update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(30)$$, 'EWL01', null, 'grant: single use - the second posting in the same transaction raises');
insert into public.licence_posting_grants (txid, kind, employee_id, new_status, new_detachment_id, path)
values (txid_current() - 1, 'override', pg_temp.g(31), 'on_duty', null, 'stale');
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(31)$$, 'EWL01', null, 'grant: a row of another transaction matches nothing (stale grant)');
select set_config('app.licence_posting_ok', pg_temp.g(31)::text, true), set_config('app.licence_posting_bulk', '1', true);
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(31)$$, 'EWL01', null, 'forged settings: app.licence_posting_ok / _bulk change nothing');
insert into public.licence_posting_grants (kind, path) values ('bulk', 'reseed');
select lives_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(31)$$, 'bulk grant: lets any row of the transaction through');
delete from public.licence_posting_grants where kind = 'bulk';
update public.employees set status = 'reserve' where id = pg_temp.g(31);
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(31)$$, 'EWL01', null, 'bulk grant: gone once deleted (nothing left behind)');
-- the owner-only tables: no session role has any access
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select throws_ok($$select * from public.licence_posting_grants$$, '42501', null, 'authenticated cannot read grants');
select throws_ok($$insert into public.licence_posting_grants (kind, employee_id, path) values ('override', pg_temp.g(31), 'x')$$, '42501', null, 'authenticated cannot INSERT a grant (a forgeable authority)');
select throws_ok($$delete from public.licence_posting_grants$$, '42501', null, 'authenticated cannot DELETE grants');
select throws_ok($$select * from public.licence_posting_events$$, '42501', null, 'authenticated cannot read events');
select throws_ok($$select * from public.licence_applied_ops$$, '42501', null, 'authenticated cannot read the provenance ledger');
select throws_ok($$insert into public.licence_applied_ops (employee_id, movement_id, applied_status, applied_txid) values (pg_temp.g(31), pg_temp.m(1), 'on_duty', 1)$$, '42501', null, 'authenticated cannot write provenance');
select throws_ok($$update public.licence_posting_settings set mode = 'report'$$, '42501', null, 'authenticated cannot change the mode');
reset role;
set local role service_role;
select throws_ok($$select * from public.licence_posting_grants$$, '42501', null, 'service_role cannot read grants either');
select throws_ok($$select * from public.licence_applied_ops$$, '42501', null, 'service_role cannot read the ledger (reports go through licence_posting_report)');
select throws_ok($$select * from public.licence_posting_events$$, '42501', null, 'service_role cannot read events directly');
reset role;
-- #2579 (migration 20270106110000): guard_request_postings is owner-only like the ledger; a readable or writable row would let a session mint the proof that lets a
-- day-off return borrow another request's ledger row (the posting rows are written by materialize_one_request and deleted by the invalidation trigger only)
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select throws_ok($$select * from public.guard_request_postings$$, '42501', null, 'authenticated (an admin) cannot read the posting proof');
select throws_ok($$insert into public.guard_request_postings (request_id, movement_id, employee_id, request_type, start_date) values (gen_random_uuid(), gen_random_uuid(), pg_temp.g(31), 'swap_day_off', current_date)$$, '42501', null, 'authenticated cannot INSERT a posting proof (forgeable authority)');
select throws_ok($$delete from public.guard_request_postings$$, '42501', null, 'authenticated cannot DELETE posting proofs');
reset role;
set local role service_role;
select throws_ok($$select * from public.guard_request_postings$$, '42501', null, 'service_role cannot read the posting proof either (only the owner-code cron reads it)');
reset role;
select is((select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a where n.nspname = 'public' and c.relname = 'guard_request_postings'
            and (a.grantee = 0 or a.grantee in (select oid from pg_roles where rolname in ('anon', 'authenticated', 'service_role')))), 0, 'no ACL entry of guard_request_postings names PUBLIC, anon, authenticated or service_role');
select is((select c.relrowsecurity and not exists (select 1 from pg_policy p where p.polrelid = c.oid) from pg_class c where c.oid = 'public.guard_request_postings'::regclass), true, 'RLS is on and the table has no policy');
select is((select string_agg(distinct pg_get_userbyid(p.proowner)::text || ':' || p.prosecdef::text, ',') from pg_proc p where p.proname in ('guard_requests_postings_invalidate', 'materialize_one_request', 'cron_materialize_due_requests') and p.pronamespace = 'public'::regnamespace),
  'postgres:true', 'the trigger function and both day-off functions are SECURITY DEFINER and owned by the table owner');

-- ======================================================================================================================
-- 5. issuers as real roles
-- ======================================================================================================================
select pg_temp.mk(40, 'guard', 'reserve', null, pg_temp.d(-5));
create temp table t_k(k text primary key, v text);
grant all on t_k to authenticated, service_role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_k values ('editor', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, '  needed for coverage  ', 'p'));
reset role;
select is((select v from t_k where k = 'editor'), 'override', 'issuer allow: a Deployment editor (super admin) with a reason gets an override');
select is((select reason from public.licence_posting_grants where employee_id = pg_temp.g(40) and kind = 'override'), 'needed for coverage', 'issuer: the reason is stored trimmed');
select is((select actor_id::text from public.licence_posting_grants where employee_id = pg_temp.g(40) and kind = 'override'), 'a5a5a5a5-0000-4000-8000-0000000000a1', 'issuer: the actor is auth.uid(), never a parameter');
delete from public.licence_posting_grants where employee_id = pg_temp.g(40);
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a5');
set local role authenticated;
insert into t_k values ('classified', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, 'ok', 'p'));
reset role;
select is((select v from t_k where k = 'classified'), 'override', 'issuer allow: an admin whose classification has no deployment restriction gets an override');
delete from public.licence_posting_grants where employee_id = pg_temp.g(40);
-- deny: nothing inserted in enforce, whoever and whatever the reason
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_k values ('empty', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, '', 'p')),
                       ('blank', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, '   ', 'p')),
                       ('long', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, repeat('x', 501), 'p')),
                       ('null', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, null, 'p'));
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_k values ('restricted', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, 'a reason', 'p'));
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a3');
set local role authenticated;
insert into t_k values ('supervisor', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, 'a reason', 'p'));
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a4');
set local role authenticated;
insert into t_k values ('inactive', public.licence_grant_override(pg_temp.g(40), 'on_duty', null, 'a reason', 'p'));
reset role;
select is((select count(*)::int from t_k where k in ('empty', 'blank', 'long', 'null', 'restricted', 'supervisor', 'inactive') and v = 'label'), 7,
  'issuer deny: empty / whitespace / 501-char / NULL reason, a classification with a write restriction, a supervisor and an inactive admin never get override');
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.g(40)), 0, 'issuer deny: in enforce nothing is inserted for any of them');
set local role anon;
select throws_ok($$select public.licence_grant_override(pg_temp.g(40), 'on_duty', null, 'x', 'p')$$, '42501', null, 'issuer deny: anon has no EXECUTE');
select throws_ok($$select public.licence_posting_mode()$$, '42501', null, 'anon cannot read the mode');
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select is(public.licence_posting_mode(), 'enforce', 'authenticated can read the mode');
select is(public.licence_can_override(), true, 'licence_can_override: true for the editor');
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a2');
set local role authenticated;
select is(public.licence_can_override(), false, 'licence_can_override: false for the restricted admin');
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a3');
set local role authenticated;
select is(public.licence_can_override(), false, 'licence_can_override: false for a supervisor');
reset role;
-- report-mode label gate (#2431): only a no-session caller or an active admin tier writes a label row; anyone else still gets 'label' back
select pg_temp.mk(41, 'guard', 'reserve', null, pg_temp.d(-5));
update public.licence_posting_settings set mode = 'report' where id;
create temp table t_l(k text primary key, v text);
grant all on t_l to authenticated, service_role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_l values ('admin', public.licence_grant_override(pg_temp.g(41), 'on_duty', null, null, 'gate_admin'));
reset role;
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.g(41) and path = 'gate_admin' and kind = 'label'), 1,
  'label gate allow: an active admin-tier caller in report mode still gets one label row (a legitimate posting path would lose its label and read as unlabelled)');
select pg_temp.as_user(null);
set local role service_role;
insert into t_l values ('service', public.licence_grant_override(pg_temp.g(41), 'on_duty', null, null, 'gate_service'));
reset role;
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.g(41) and path = 'gate_service' and kind = 'label'), 1,
  'label gate allow: a no-session caller (cron / service role) in report mode still gets one label row (the materializer would lose its label)');
-- R1-B2 (#2431): the no-session branch is for cron / service only; an authenticated session whose claims carry no sub must not pass as one
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
set local role authenticated;
insert into t_l values ('nosub', public.licence_grant_override(pg_temp.g(41), 'on_duty', null, null, 'gate_nosub'));
reset role;
select is((select count(*)::int from public.licence_posting_grants where path = 'gate_nosub') + (select count(*)::int from t_l where k = 'nosub' and v <> 'label'), 0,
  'label gate deny: an authenticated session with claims carrying no sub in report mode writes no row and gets only the label answer');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a6');
set local role authenticated;
insert into t_l values ('guard', public.licence_grant_override(pg_temp.g(41), 'on_duty', null, null, 'gate_guard'));
reset role;
select is((select count(*)::int from public.licence_posting_grants where path = 'gate_guard'), 0,
  'label gate deny: a guard account calling the RPC in report mode writes no row (otherwise it grows licence_posting_grants in a loop)');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a3');
set local role authenticated;
insert into t_l values ('supervisor', public.licence_grant_override(pg_temp.g(41), 'on_duty', null, null, 'gate_supervisor'));
reset role;
select is((select count(*)::int from public.licence_posting_grants where path = 'gate_supervisor'), 0,
  'label gate deny: an active non-admin (supervisor-only) caller in report mode writes no row');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a4');
set local role authenticated;
insert into t_l values ('inactive', public.licence_grant_override(pg_temp.g(41), 'on_duty', null, null, 'gate_inactive'));
reset role;
select is((select count(*)::int from public.licence_posting_grants where path = 'gate_inactive')
        + (select count(*)::int from t_l where k in ('guard', 'supervisor', 'inactive') and v <> 'label'), 0,
  'label gate deny: an inactive admin-tier caller writes no row, and none of the denied callers gets anything but the label answer (no raise, no override)');
update public.licence_posting_settings set mode = 'enforce' where id;
delete from public.licence_posting_grants where employee_id = pg_temp.g(41);
-- owner-only functions
select is(has_function_privilege('authenticated', 'public.licence_override_actor_ok(uuid)', 'EXECUTE'), false, 'ACL: licence_override_actor_ok denied for authenticated');
select is(has_function_privilege('service_role', 'public.licence_override_actor_ok(uuid)', 'EXECUTE'), false, 'ACL: licence_override_actor_ok denied for service_role');
select is(has_function_privilege('authenticated', 'public.licence_grant_internal(text,uuid,text,uuid,text,text,uuid)', 'EXECUTE'), false, 'ACL: licence_grant_internal denied for authenticated');
select is(has_function_privilege('service_role', 'public.licence_grant_internal(text,uuid,text,uuid,text,text,uuid)', 'EXECUTE'), false, 'ACL: licence_grant_internal denied for service_role');
select is(has_function_privilege('authenticated', 'public.licence_note_applied_op_core(uuid,uuid,uuid)', 'EXECUTE'), false, 'ACL: licence_note_applied_op_core denied for authenticated');
select is(has_function_privilege('service_role', 'public.licence_note_applied_op_core(uuid,uuid,uuid)', 'EXECUTE'), false, 'ACL: licence_note_applied_op_core denied for service_role');
select is(has_function_privilege('authenticated', 'public.licence_grant_reversal_core(uuid,uuid,uuid,text,uuid,text,uuid)', 'EXECUTE'), false, 'ACL: licence_grant_reversal_core denied for authenticated');
select is(has_function_privilege('service_role', 'public.licence_grant_reversal_core(uuid,uuid,uuid,text,uuid,text,uuid)', 'EXECUTE'), false, 'ACL: licence_grant_reversal_core denied for service_role');
select is(has_function_privilege('authenticated', 'public.licence_posting_prune()', 'EXECUTE'), false, 'ACL: licence_posting_prune denied for authenticated');
select is(has_function_privilege('anon', 'public.licence_posting_prune()', 'EXECUTE'), false, 'ACL: licence_posting_prune denied for anon');
select is(has_function_privilege('service_role', 'public.licence_posting_prune()', 'EXECUTE'), true, 'ACL: licence_posting_prune allowed for service_role');
select is(has_function_privilege('authenticated', 'public.licence_posting_report(date)', 'EXECUTE'), false, 'ACL: licence_posting_report denied for authenticated');
select is(has_function_privilege('service_role', 'public.licence_posting_report(date)', 'EXECUTE'), true, 'ACL: licence_posting_report allowed for service_role');
select is(has_function_privilege('authenticated', 'public.licence_posting_guard()', 'EXECUTE'), false, 'ACL: the trigger function is not callable');
select is(has_function_privilege('authenticated', 'public.licence_posting_precheck(uuid,jsonb)', 'EXECUTE'), true, 'ACL: precheck callable by authenticated');
select is(has_function_privilege('anon', 'public.licence_posting_precheck(uuid,jsonb)', 'EXECUTE'), false, 'ACL: precheck denied for anon');

-- ======================================================================================================================
-- 6. provenance ledger (valid-licence guards: the ledger is independent of the verdict)
-- ======================================================================================================================
select pg_temp.mk(50, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(50), null, pg_temp.g(50));
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(50);
select is((select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(50) and movement_id = pg_temp.m(50)
            and prior_status = 'on_duty' and prior_detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' and applied_status = 'on_sick_leave'
            and applied_detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' and applied_txid = txid_current() and superseded_at is null), 1,
  'ledger (a): a note plus a real change writes one row whose prior and applied state come from the real OLD / NEW');
-- (b) inert / misattached notes
select pg_temp.mk(51, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.mk(52, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(51), null, pg_temp.g(51));       -- note for A ...
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(52);          -- ... beside B's change
select is(pg_temp.live(pg_temp.g(52)), 0, 'ledger (b): a note for employee A beside B''s change writes nothing for B');
insert into public.licence_posting_grants (txid, kind, employee_id, path, op_movement_id) values (txid_current() - 1, 'op', pg_temp.g(52), 'applied_op', pg_temp.m(52));
update public.employees set status = 'on_duty' where id = pg_temp.g(52);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(52);
select is(pg_temp.live(pg_temp.g(52)), 0, 'ledger (b): a note of another transaction attaches to nothing');
-- (c) a change with no note supersedes the earlier row
update public.employees set status = 'on_duty' where id = pg_temp.g(50);
select is(pg_temp.live(pg_temp.g(50)), 0, 'ledger (c) / rule 2: the exact inverse spends the row');
select pg_temp.mk(53, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(53), null, pg_temp.g(53));
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(53);
select pg_temp.age_ops(pg_temp.g(53));
update public.employees set detachment_id = null where id = pg_temp.g(53);
select is((select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(53) and superseded_at is not null and superseded_by is null), 1,
  'ledger (c) / rule 4: a plain change that is not the inverse supersedes the row with superseded_by NULL');
select is(pg_temp.live(pg_temp.g(53)), 0, 'ledger (c): nothing live is left to replay');
-- (d) a named but unchanged column neither supersedes nor consumes
select pg_temp.mk(54, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(54), null, pg_temp.g(54));
update public.employees set status = status where id = pg_temp.g(54);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(54);
select is((select movement_id from public.licence_applied_ops where employee_id = pg_temp.g(54) and superseded_at is null), pg_temp.m(54),
  'ledger (d): UPDATE SET status = status left the note for the real change');
-- (e) a refused posting leaves no ledger row
select pg_temp.mk(55, 'guard', 'reserve', null, pg_temp.d(-5));
select public.licence_note_applied_op_core(pg_temp.m(55), null, pg_temp.g(55));
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(55)$$, 'EWL01', null, 'ledger (e): a noted posting of an expired guard is refused');
select is((select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(55)), 0, 'ledger (e): the refusal left no ledger row');
-- (f) the public note function for unentitled callers
select pg_temp.mk(56, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a3');
set local role authenticated;
select public.licence_note_applied_op(pg_temp.m(56), null, pg_temp.g(56));
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a4');
set local role authenticated;
select public.licence_note_applied_op(pg_temp.m(56), null, pg_temp.g(56));
reset role;
set local role anon;
select throws_ok($$select public.licence_note_applied_op(pg_temp.m(56), null, pg_temp.g(56))$$, '42501', null, 'ledger (f): anon cannot call the note function');
reset role;
select is((select count(*)::int from public.licence_posting_grants where kind = 'op' and employee_id = pg_temp.g(56)), 0, 'ledger (f): a supervisor and an inactive admin insert no note');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a2');
set local role authenticated;
select public.licence_note_applied_op(pg_temp.m(56), null, pg_temp.g(56));
reset role;
select is((select count(*)::int from public.licence_posting_grants where kind = 'op' and employee_id = pg_temp.g(56)), 1, 'ledger (f) allow: an active admin tier inserts the note');
delete from public.licence_posting_grants where kind = 'op' and employee_id = pg_temp.g(56);
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a3');
set local role service_role;
select public.licence_note_applied_op(pg_temp.m(56), null, pg_temp.g(56));
reset role;
select is((select count(*)::int from public.licence_posting_grants where kind = 'op' and employee_id = pg_temp.g(56)), 0, 'F10: a service-role call self-fails the admin-tier check and inserts nothing (no 42501)');

-- (g) amend: an exit with its nested store clearing keeps ONE live row at (permanent-out, NULL); different transactions would supersede
select pg_temp.mk(60, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(60), null, pg_temp.g(60));
update public.employees set status = 'resigned' where id = pg_temp.g(60);
select is((select applied_status || ':' || coalesce(applied_detachment_id::text, 'NULL') from public.licence_applied_ops where employee_id = pg_temp.g(60) and superseded_at is null), 'resigned:NULL',
  'ledger (g) / rule 3: the exit row is AMENDED by the lifecycle trigger''s nested store clearing (the undo of an exit stays supportable)');
-- (h) stack A -> B -> C, inverse C -> B re-activates row 1; a non-inverse never does
select pg_temp.mk(61, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(61), null, pg_temp.g(61));
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(61);                 -- row 1: on_duty@D1 -> leave@D1
select public.licence_note_applied_op_core(pg_temp.m(62), null, pg_temp.g(61));
update public.employees set status = 'on_emergency_leave' where id = pg_temp.g(61);            -- row 2: leave -> emergency leave
select is((select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(61) and superseded_by = (select id from public.licence_applied_ops where movement_id = pg_temp.m(62))), 1,
  'ledger (h): the first row is superseded BY the second (superseded_by = its id)');
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(61);                 -- exact inverse of row 2
select is((select movement_id from public.licence_applied_ops where employee_id = pg_temp.g(61) and superseded_at is null), pg_temp.m(61),
  'ledger (h) / rule 2: the exact inverse spends row 2 and re-activates row 1 (a stack is not broken)');
select is(pg_temp.live(pg_temp.g(61)), 1, 'ledger (h): exactly one live row');
select pg_temp.age_ops(pg_temp.g(61));
update public.employees set status = 'on_emergency_leave' where id = pg_temp.g(61);            -- not the inverse of the live row
select is(pg_temp.live(pg_temp.g(61)), 0, 'ledger (h) / rule 4: a non-inverse write supersedes, nothing re-activates (a plain edit is not a reversal)');
-- (i) two notes in one transaction: the newer wins, both deleted
select pg_temp.mk(63, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(63), null, pg_temp.g(63));
select public.licence_note_applied_op_core(pg_temp.m(64), null, pg_temp.g(63));
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(63);
select is((select movement_id from public.licence_applied_ops where employee_id = pg_temp.g(63) and superseded_at is null), pg_temp.m(64), 'ledger (i): two notes - the newest wins');
select is((select count(*)::int from public.licence_posting_grants where kind = 'op' and employee_id = pg_temp.g(63)), 0, 'ledger (i): both notes are deleted');
-- (j) partial UNIQUE
select throws_ok($$insert into public.licence_applied_ops (employee_id, movement_id, applied_status, applied_txid) values (pg_temp.g(63), pg_temp.m(65), 'on_duty', 1)$$, '23505', null,
  'ledger (j): a second live row for one employee is rejected by the partial UNIQUE index');
-- (k) prune
select pg_temp.mk(66, 'guard', 'reserve', null, pg_temp.d(100));
insert into public.licence_posting_grants (kind, employee_id, path, created_at) values ('label', pg_temp.g(66), 'old', now() - interval '2 days'), ('label', pg_temp.g(66), 'fresh', now());
insert into public.licence_posting_grants (kind, employee_id, path, op_movement_id, created_at) values ('op', pg_temp.g(66), 'applied_op', pg_temp.m(66), now() - interval '2 days');
insert into public.licence_applied_ops (employee_id, movement_id, applied_status, applied_txid, superseded_at) values (pg_temp.g(66), pg_temp.m(67), 'on_duty', 1, now() - interval '100 days');
insert into public.licence_applied_ops (employee_id, movement_id, applied_status, applied_txid, superseded_at) values (pg_temp.g(66), pg_temp.m(68), 'on_duty', 1, now() - interval '10 days');
insert into public.licence_applied_ops (employee_id, movement_id, applied_status, applied_txid) values (pg_temp.g(66), pg_temp.m(69), 'on_duty', 1);
select is(public.licence_posting_prune(), 3, 'prune (k): deletes the stale grant, the stale note and the ledger row superseded over 90 days ago');
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.g(66)), 1, 'prune (k): the fresh grant stays');
select is((select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(66)), 2, 'prune (k): a recently superseded row and the live row stay');
insert into public.licence_posting_grants (kind, employee_id, path, created_at) select 'label', pg_temp.g(66), 'bulkold', now() - interval '3 days' from generate_series(1, 250);
-- Force the nested-loop shape: an IN (subquery ... SKIP LOCKED LIMIT 200) delete rescans the subquery per outer row there
-- and deletes all 250 (the bug this pins); the locking-CTE prune deletes exactly 200 under any plan.
set local enable_hashjoin = off;
set local enable_mergejoin = off;
analyze public.licence_posting_grants;
select is(public.licence_posting_prune(), 200, 'prune (k): at most 200 rows per table per call (nested-loop plan forced)');
reset enable_hashjoin;
reset enable_mergejoin;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select public.licence_grant_override(pg_temp.g(66), 'on_duty', null, 'x', 'p');
reset role;
select is((select count(*)::int from public.licence_posting_grants where path = 'bulkold'), 50, 'prune (k): an issuer call never prunes (no prune in the hot path)');
set local role authenticated;
select throws_ok($$select public.licence_posting_prune()$$, '42501', null, 'prune: authenticated is denied');
reset role;

-- reversal core
select pg_temp.mk(70, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
select public.licence_note_applied_op_core(pg_temp.m(70), null, pg_temp.g(70));
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(70);
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(70);
select is(public.licence_grant_reversal_core(pg_temp.m(70), null, pg_temp.g(70), 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'core_test', null), true, 'reversal core: the exact prior tuple of a live row passes');
select is((select count(*)::int from public.licence_posting_grants where kind = 'reversal' and employee_id = pg_temp.g(70)), 1, 'reversal core: one reversal grant issued');
select lives_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(70)$$, 'reversal core: the blocked person is restored (O2: allowed, kept flagged)');
select is(pg_temp.events(pg_temp.g(70), 'restored_flagged'), 1, 'reversal core: the restore is logged restored_flagged');
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(70);
select is(public.licence_grant_reversal_core(pg_temp.m(70), null, pg_temp.g(70), 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'core_test', null), false, 'reversal core: a spent operation has no provenance (replay refused)');
select is(public.licence_grant_reversal_core(null, pg_temp.m(70), pg_temp.g(70), 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'core_test', null), false, 'reversal core: a request id that matches nothing has no provenance');
select throws_ok($$select public.licence_grant_reversal_core(null, null, pg_temp.g(70), 'on_duty', null, 'x', null)$$, '22023', null, 'reversal core: exactly one of movement / request id');
select is(public.licence_grant_reversal_core(pg_temp.m(70), null, pg_temp.g(70), 'reserve', null, 'core_test', null), true, 'reversal core: a write that is not a posting needs no grant and issues none');

-- ======================================================================================================================
-- 7. INVOKER reads, report and gap populations
-- ======================================================================================================================
select pg_temp.mk(80, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));
update public.employees set license_expiry_date = pg_temp.d(-3) where id = pg_temp.g(80);
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select is((select state from public.licence_posting_state(pg_temp.g(80), public.licence_posting_today())), 'expired', 'INVOKER read: an active user sees the state');
select is((public.licence_posting_precheck(pg_temp.g(80), '{"status":"on_duty"}'::jsonb) ->> 'posting')::boolean, false, 'precheck: staying on duty is not a posting');
select is((public.licence_posting_precheck(pg_temp.g(80), '{"detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"}'::jsonb) ->> 'posting')::boolean, true, 'precheck: a store change is a posting');
select is(public.licence_posting_precheck(pg_temp.g(80), '{"license_expiry_date":null}'::jsonb) ->> 'state', 'missing', 'precheck: a patched NULL date reads as missing');
select is((public.licence_posting_precheck(null, '{"employee_type":"guard","status":"on_duty","license_expiry_date":null}'::jsonb) ->> 'posting')::boolean, true, 'precheck: an HR create (employee NULL) is a posting');
select is((select count(*)::int from public.licence_posting_flags(array[pg_temp.g(80), pg_temp.g(10)], public.licence_posting_today())), 1, 'flags: only the non-valid POSTED row is returned');
select throws_ok($$select * from public.licence_posting_flags((select array_agg(gen_random_uuid()) from generate_series(1, 501)), null)$$, '22023', null, 'flags: more than 500 ids is refused');
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a4');
set local role authenticated;
select is((select count(*)::int from public.licence_posting_state(pg_temp.g(80), public.licence_posting_today())), 0, 'INVOKER read: an INACTIVE user gets no row (state read by someone RLS excludes)');
reset role;
set local role anon;
select throws_ok($$select * from public.licence_posting_state(pg_temp.g(80), public.licence_posting_today())$$, '42501', null, 'INVOKER read: anon is denied');
reset role;

-- report / gap: has_provenance and stuck_day_off
select pg_temp.mk(90, 'guard', 'swap_day_off', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(-5));   -- prior will be a non-posted state
select pg_temp.mk(91, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(100));       -- a real operation from on_duty
select public.licence_note_applied_op_core(pg_temp.m(90), null, pg_temp.g(90));
update public.employees set status = 'consecutive_day_off' where id = pg_temp.g(90);                      -- prior = swap_day_off (not posted)
select public.licence_note_applied_op_core(pg_temp.m(91), null, pg_temp.g(91));
update public.employees set status = 'swap_day_off' where id = pg_temp.g(91);
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(91);
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(90)), false, 'report (l): a day-off whose live row''s prior is a non-posted state has no provenance');
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(91)), true, 'report (l): a day-off whose return would write the row''s prior has provenance');
select is((select count(*)::int from public.licence_posting_report(null) where employee_id = pg_temp.g(80) and posted), 1, 'report: a posted blocked person is listed');
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted)
values ('a6000000-0000-4000-8000-000000000001', 'swap_day_off', 'approved', pg_temp.g(91), 'a5a5a5a5-0000-4000-8000-0000000000a3', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(-10), pg_temp.d(-12));
select is((select stuck_day_off from public.licence_posting_report(null) where employee_id = pg_temp.g(91)), true, 'report (F5): a blocked person left on swap_day_off past the window is stuck_day_off');
-- report / gap with a renewal in flight (the set-based pending join): day-off people with no ledger row (no provenance), all expired
select pg_temp.mk(96, 'guard', 'consecutive_day_off', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(-5));   -- pending submission filed 2 days ago
select pg_temp.mk(97, 'guard', 'consecutive_day_off', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(-5));   -- record marker only (submission approved)
select pg_temp.mk(98, 'guard', 'consecutive_day_off', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(-5));   -- withdrawn 20 days ago, pending again 2 days ago (same old_expiry)
select pg_temp.mk(99, 'guard', 'consecutive_day_off', 'd5d5d5d5-0000-4000-8000-000000000001', pg_temp.d(-5));   -- no submission at all
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, old_expiry, file_path, submitted_by, created_at)
select v.id::uuid, pg_temp.g(v.n), (select id from public.document_types where key = 'security_license'), v.st, date '2027-11-01', pg_temp.d(-5), 'pgtap/lpf-gap-' || v.id || '.pdf', 'a5a5a5a5-0000-4000-8000-0000000000a3', now() - v.ago
  from (values ('a5000000-0000-4000-8000-000000000961', 96, 'pending',   interval '2 days'),
               ('a5000000-0000-4000-8000-000000000971', 97, 'approved',  interval '2 days'),
               ('a5000000-0000-4000-8000-000000000981', 98, 'withdrawn', interval '20 days'),
               ('a5000000-0000-4000-8000-000000000982', 98, 'pending',   interval '2 days')) v(id, n, st, ago);
insert into public.employee_document_records (employee_id, document_type_id, pending_renewal_id)
values (pg_temp.g(97), (select id from public.document_types where key = 'security_license'), 'a5000000-0000-4000-8000-000000000971');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(90)), 1, 'gap: an active admin tier sees the unprovable day-off');
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(91)), 1, 'gap: and the stuck one (F5 population)');
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(80)), 0, 'gap: a posted blocked person is not part of the gap count');
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(96)), 0, 'gap (pending join): a pending renewal filed 2 days ago keeps the person out of the gap');
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(97)), 0, 'gap (pending join): the record marker alone keeps the person out of the gap');
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(98)), 1, 'gap (pending join): withdrawn 20 days ago then pending again does not restart the window (anchor = earliest same old_expiry)');
select is((select count(*)::int from public.licence_posting_gap(null) where employee_id = pg_temp.g(99)), 1, 'gap (pending join): an identical person with no renewal is in the gap');
reset role;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a3');
set local role authenticated;
select is((select count(*)::int from public.licence_posting_gap(null)), 0, 'gap: a supervisor gets nothing');
reset role;
set local role anon;
select throws_ok($$select * from public.licence_posting_gap(null)$$, '42501', null, 'gap: anon is denied');
reset role;
set local role authenticated;
select throws_ok($$select * from public.licence_posting_report(null)$$, '42501', null, 'report: authenticated is denied (service_role only)');
reset role;

-- ===== 8. TS parity: the shared truth table (lib/doc201/__fixtures__/licence-posting-state-cases.json), run against the SQL functions =====
-- The Vitest file lib/doc201/__tests__/licence-posting-state.test.ts runs the SAME table against the TypeScript twin and pins that the copy
-- below equals the JSON file, so a screen chip and the database block can never disagree.
-- licence-posting-state-json-begin
create temp table lps_cases as select $json$
{
  "verdict": [
    { "id": "guard_future", "type": "guard", "placeholder": false, "expiry": "2026-12-01", "today": "2026-11-17", "verdict": "valid" },
    { "id": "guard_expires_today_is_valid", "type": "guard", "placeholder": false, "expiry": "2026-11-17", "today": "2026-11-17", "verdict": "valid" },
    { "id": "guard_expired_yesterday", "type": "guard", "placeholder": false, "expiry": "2026-11-16", "today": "2026-11-17", "verdict": "expired" },
    { "id": "guard_no_date", "type": "guard", "placeholder": false, "expiry": null, "today": "2026-11-17", "verdict": "missing" },
    { "id": "supervisor_no_date", "type": "supervisor", "placeholder": false, "expiry": null, "today": "2026-11-17", "verdict": "missing" },
    { "id": "sa_expired", "type": "sa", "placeholder": false, "expiry": "2026-01-01", "today": "2026-11-17", "verdict": "expired" },
    { "id": "office_no_date_out_of_scope", "type": "office", "placeholder": false, "expiry": null, "today": "2026-11-17", "verdict": "valid" },
    { "id": "office_expired_out_of_scope", "type": "office", "placeholder": false, "expiry": "2020-01-01", "today": "2026-11-17", "verdict": "valid" },
    { "id": "placeholder_no_date_exempt", "type": "guard", "placeholder": true, "expiry": null, "today": "2026-11-17", "verdict": "valid" },
    { "id": "no_type_is_out_of_scope", "type": null, "placeholder": false, "expiry": null, "today": "2026-11-17", "verdict": "valid" },
    { "id": "year_boundary_expired", "type": "guard", "placeholder": false, "expiry": "2026-12-31", "today": "2027-01-01", "verdict": "expired" },
    { "id": "year_boundary_valid_on_the_day", "type": "guard", "placeholder": false, "expiry": "2026-12-31", "today": "2026-12-31", "verdict": "valid" }
  ],
  "posting": [
    { "id": "reserve_to_on_duty", "oldStatus": "reserve", "oldDet": null, "newStatus": "on_duty", "newDet": "00000000-0000-4000-8000-0000000000a1", "insert": false, "posting": true },
    { "id": "reserve_to_on_duty_no_store", "oldStatus": "reserve", "oldDet": null, "newStatus": "on_duty", "newDet": null, "insert": false, "posting": true },
    { "id": "leave_to_borrowed", "oldStatus": "on_sick_leave", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "borrowed", "newDet": "00000000-0000-4000-8000-0000000000a2", "insert": false, "posting": true },
    { "id": "no_old_status", "oldStatus": null, "oldDet": null, "newStatus": "issued_assignment_order", "newDet": null, "insert": false, "posting": true },
    { "id": "on_duty_same_store_stays", "oldStatus": "on_duty", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "on_duty", "newDet": "00000000-0000-4000-8000-0000000000a1", "insert": false, "posting": false },
    { "id": "on_duty_to_other_store", "oldStatus": "on_duty", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "on_duty", "newDet": "00000000-0000-4000-8000-0000000000a2", "insert": false, "posting": true },
    { "id": "on_duty_unassigned_is_not_a_posting", "oldStatus": "on_duty", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "on_duty", "newDet": null, "insert": false, "posting": false },
    { "id": "on_duty_to_leave_is_off_duty", "oldStatus": "on_duty", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "on_sick_leave", "newDet": "00000000-0000-4000-8000-0000000000a1", "insert": false, "posting": false },
    { "id": "on_duty_to_reserve_is_off_duty", "oldStatus": "on_duty", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "reserve", "newDet": null, "insert": false, "posting": false },
    { "id": "insert_on_duty", "oldStatus": null, "oldDet": null, "newStatus": "on_duty", "newDet": "00000000-0000-4000-8000-0000000000a1", "insert": true, "posting": true },
    { "id": "insert_reserve", "oldStatus": null, "oldDet": null, "newStatus": "reserve", "newDet": null, "insert": true, "posting": false },
    { "id": "on_duty_to_borrowed_same_store", "oldStatus": "on_duty", "oldDet": "00000000-0000-4000-8000-0000000000a1", "newStatus": "borrowed", "newDet": "00000000-0000-4000-8000-0000000000a1", "insert": false, "posting": false }
  ]
}
$json$::jsonb as j;
-- licence-posting-state-json-end

select is((select count(*)::int from lps_cases c cross join lateral jsonb_array_elements(c.j->'verdict')), 12, 'parity: the table carries the expected verdict cases (the loops below cannot pass vacuously)');
select is((select count(*)::int from lps_cases c cross join lateral jsonb_array_elements(c.j->'posting')), 12, 'parity: the table carries the expected posting cases');
select is((select string_agg(v->>'id' || ' -> ' || coalesce(public.licence_posting_verdict(null, v->>'type', (v->>'placeholder')::boolean, (v->>'expiry')::date, (v->>'today')::date), 'null'), '; ')
             from lps_cases c cross join lateral jsonb_array_elements(c.j->'verdict') v
            where public.licence_posting_verdict(null, v->>'type', (v->>'placeholder')::boolean, (v->>'expiry')::date, (v->>'today')::date) is distinct from v->>'verdict'),
          null, 'parity: licence_posting_verdict agrees with every case of the shared table');
select is((select string_agg(p->>'id', '; ')
             from lps_cases c cross join lateral jsonb_array_elements(c.j->'posting') p
            where public.licence_is_posting(p->>'oldStatus', (p->>'oldDet')::uuid, p->>'newStatus', (p->>'newDet')::uuid, (p->>'insert')::boolean) is distinct from (p->>'posting')::boolean),
          null, 'parity: licence_is_posting agrees with every case of the shared table');

-- ---- the #2571 / #2663 / #2648 objects (migration 20270111100300): owner-only, nobody can call or read them ----
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r(r), unnest(array[
    'public.guard_request_cron_retry_ok(uuid,text)', 'public.guard_request_cron_retry_write(uuid,text,text,uuid,text,date,uuid,bigint,timestamptz)', 'public.licence_dayoff_owns_status(uuid,uuid,boolean)',
    'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)', 'public.licence_dayoff_record_proof(uuid,uuid,uuid,boolean)', 'public.licence_dayoff_return_grant(uuid,uuid,uuid,text,text,uuid)', 'public.licence_dayoff_release_capture()']) f(f)
    where has_function_privilege(r.r, f.f, 'EXECUTE')), 0, 'ACL: the dispatcher, OWN, the proofs and the retry helpers are executable by no session role (a callable dispatcher could pick its own mode)');
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r(r)
    where has_table_privilege(r.r, 'public.guard_request_cron_retries', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')), 0, 'ACL: no session role holds any privilege on guard_request_cron_retries (a forgeable retry row would keep a request selectable)');
select is(has_function_privilege('service_role', 'public.cron_materialize_due_requests(boolean)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.cron_materialize_due_requests(boolean)', 'EXECUTE'), true, 'ACL allow / deny: the cron stays executable by service_role only');
set local role authenticated;
select throws_ok($$select count(*) from public.guard_request_cron_retries$$, '42501', null, 'ACL: authenticated cannot read the retry table');
reset role;
select is((select p.proconfig @> array['lock_timeout=1s'] and p.proconfig @> array['search_path=public, pg_catalog'] from pg_proc p where p.proname = 'cron_materialize_due_requests' and p.pronamespace = 'public'::regnamespace), true, 'bound attribute: the cron carries lock_timeout 1 s AND keeps its search_path (CREATE OR REPLACE replaces proconfig whole)');

-- #2648 case 2 / 3c (20270117100500): the record's trigger functions and K3 are executable by no session role; K3 is denied when called (a callable proof could be asked about any request); the pin column is unreadable
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r(r), unnest(array[
    'public.licence_movement_apply_witness_mark()', 'public.licence_status_source_tombstone()', 'public.licence_status_change_mark()', 'public.guard_request_postings_pin_status_change()',
    'public.licence_dayoff_record_proof(uuid,uuid,uuid,boolean)']) f(f)
    where has_function_privilege(r.r, f.f, 'EXECUTE')), 0, 'ACL: the record triggers and K3 are executable by no session role');
set local role authenticated;
select throws_ok($$select public.licence_dayoff_record_proof(null, null, null, false)$$, '42501', null, 'ACL deny: authenticated cannot call K3');
reset role;
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r(r) where has_column_privilege(r.r, 'public.guard_request_postings', 'status_change_id', 'SELECT,UPDATE,INSERT')), 0, 'ACL: no session role can read or write the pin column');

-- #303: has_provenance of a BORROWED guard must follow the store the loan will really return to (guard_movement_reports.prior_detachment_id; gm_return_borrowed asks the reversal proof for that store), not only
-- "the ledger row has some prior store". Catches: an expired-licence guard whose loan returns to a store the ledger never recorded (the drifted case a transfer undo creates, #275) stayed off the Anomalies card
-- although the return is refused licence_unprovable. Both guards: on_duty at D2, loaned to D3 (live ledger row prior on_duty@D2, applied borrowed@D3), licence then expired.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5d5d5d5-0000-4000-8000-000000000003', 'pgTAP LPF D3', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01');
select pg_temp.mk(400, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', pg_temp.d(100));   -- normal loan: returns to D2, the ledger's prior store
select pg_temp.mk(401, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', pg_temp.d(100));   -- drifted loan: return store D1, ledger prior store D2
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, prior_detachment_id, borrowed_to_detachment_id) values
  (pg_temp.m(400), pg_temp.g(400), 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty_borrowed', pg_temp.d(-1), 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000003'),
  (pg_temp.m(401), pg_temp.g(401), 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty_borrowed', pg_temp.d(-1), 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'd5d5d5d5-0000-4000-8000-000000000003');
select public.licence_note_applied_op_core(pg_temp.m(400), null, pg_temp.g(400));
update public.employees set status = 'borrowed', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000003' where id = pg_temp.g(400);
select public.licence_note_applied_op_core(pg_temp.m(401), null, pg_temp.g(401));
update public.employees set status = 'borrowed', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000003' where id = pg_temp.g(401);
update public.employees set license_expiry_date = pg_temp.d(-5) where id in (pg_temp.g(400), pg_temp.g(401));
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(400)), true, 'report (#303): a borrowed guard whose loan returns to the ledger''s prior store has provenance');
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(401)), false, 'report (#303): a borrowed guard whose loan returns to another store than the ledger''s prior store has no provenance');
select is((select count(*)::int from public.licence_posting_report(null) where employee_id in (pg_temp.g(400), pg_temp.g(401)) and posted), 2, 'report (#303): both are still listed as posted blocked guards');
-- #303 R1-B1: a loan whose return store is the store the guard is already borrowed at is no posting (licence_is_posting is false): the return needs no proof, so the guard stays provable although the ledger prior store (D2) differs.
-- Catches a false Anomalies entry for a same-store return. #303 R1-B2: the nightly return stamps returned_at even when the licence block refuses the restore (the guard stays borrowed): the mismatch must keep showing.
select pg_temp.mk(402, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', pg_temp.d(100));   -- loan return store D3 = the store the guard is borrowed at
select pg_temp.mk(403, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', pg_temp.d(100));   -- drifted like 401, loan then stamped returned_at by a refused nightly return
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, prior_detachment_id, borrowed_to_detachment_id) values
  (pg_temp.m(402), pg_temp.g(402), 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty_borrowed', pg_temp.d(-1), 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000003', 'd5d5d5d5-0000-4000-8000-000000000003'),
  (pg_temp.m(403), pg_temp.g(403), 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty_borrowed', pg_temp.d(-1), 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'd5d5d5d5-0000-4000-8000-000000000003');
select public.licence_note_applied_op_core(pg_temp.m(402), null, pg_temp.g(402));
update public.employees set status = 'borrowed', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000003' where id = pg_temp.g(402);
select public.licence_note_applied_op_core(pg_temp.m(403), null, pg_temp.g(403));
update public.employees set status = 'borrowed', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000003' where id = pg_temp.g(403);
update public.employees set license_expiry_date = pg_temp.d(-5) where id in (pg_temp.g(402), pg_temp.g(403));
update public.guard_movement_reports set returned_at = now() where id = pg_temp.m(403);
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(402)), true, 'report (#303 R1-B1): a loan returning to the store the guard is already at is no posting, so the guard stays provable');
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(403)), false, 'report (#303 R1-B2): a drifted loan the nightly return closed (returned_at stamped, guard still borrowed) still has no provenance');

-- #341: a drifted loan (return store != ledger prior store D2, like 401/403) whose return store has since CLOSED. gm_return_borrowed can only finish that return as a closed-store unassign (store NULL) and the nightly return
-- takes it as not_moved, so neither needs proof: the report must not list the guard as missing provenance. The report reads the closed store inline (one snapshot); the parity assertions below catch it and gm_closed_store_conflict drifting apart. Catches a false Anomalies entry for a loan whose home store closed. 405 = the same drift with the return store still open
-- (the return writes that store, the reversal proof compares it to D2): still no provenance.
-- (D4 closed and D5 open are created with the fixtures above: a terminated store can only be inserted before a session claim is set)
select pg_temp.mk(404, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', pg_temp.d(100));   -- drifted loan, return store D4 closed
select pg_temp.mk(405, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', pg_temp.d(100));   -- drifted loan, return store D5 still open
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, prior_detachment_id, borrowed_to_detachment_id) values
  (pg_temp.m(404), pg_temp.g(404), 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty_borrowed', pg_temp.d(-1), 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000003'),
  (pg_temp.m(405), pg_temp.g(405), 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty_borrowed', pg_temp.d(-1), 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000003');
select public.licence_note_applied_op_core(pg_temp.m(404), null, pg_temp.g(404));
update public.employees set status = 'borrowed', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000003' where id = pg_temp.g(404);
select public.licence_note_applied_op_core(pg_temp.m(405), null, pg_temp.g(405));
update public.employees set status = 'borrowed', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000003' where id = pg_temp.g(405);
-- the drift (#275): the loans' return stores move away from the ledger's prior store D2
update public.guard_movement_reports set prior_detachment_id = 'd5d5d5d5-0000-4000-8000-000000000004' where id = pg_temp.m(404);
update public.guard_movement_reports set prior_detachment_id = 'd5d5d5d5-0000-4000-8000-000000000005' where id = pg_temp.m(405);
update public.employees set license_expiry_date = pg_temp.d(-5) where id in (pg_temp.g(404), pg_temp.g(405));
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(404)), true, 'report (#341): a drifted loan whose return store has closed returns to no store, needs no proof, so the guard is not missing provenance');
select is((select has_provenance from public.licence_posting_report(null) where employee_id = pg_temp.g(405)), false, 'report (#341): the same drift with the return store still open stays missing provenance');
select is((select public.gm_closed_store_conflict('borrowed', 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000004', false) is not null), true, 'report (#341) parity: the shared closed-store rule says the closed return store D4 conflicts, as the report treats it');
select is((select public.gm_closed_store_conflict('borrowed', 'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000005', false) is not null), false, 'report (#341) parity: the shared closed-store rule says the open return store D5 does not conflict, as the report treats it');

select * from finish();
rollback;
