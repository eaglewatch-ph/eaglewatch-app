-- Proof for public.awol_apply_notice (migration 20270313100000_awol_apply_notice.sql, public issue #345). Run by `supabase test db` on the
-- replayed schema. The function records ONE approved AWOL letter all-or-nothing: stamps the notice and moves the case on (sequence 4 also
-- closes it as permanent), idempotently, and refuses a closed case or a notice that no longer matches its case / batch. service_role only.
--
-- Each assertion names the production failure it catches. Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(46);

insert into auth.users (id, email, aud, role) values ('c9c9c9c9-0000-4000-8000-0000000000a1', 'pgtap-awolapply-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a1';
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-0000000000c1', 'pgTAP AwolApply Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
  values ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP AwolApply Store', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.awol_batches (id, week_of, status) values
  ('b9b9b9b9-0000-4000-8000-00000000000a', '2027-03-01', 'approved'),
  ('b9b9b9b9-0000-4000-8000-00000000000b', '2027-03-08', 'approved');

create function pg_temp.u(p text, n int) returns uuid language sql immutable as $f$ select (p || '-0000' || '-4000' || '-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- guard n with an open case at notice-sequence cs and a letter of sequence ns in batch A (the stamp target)
create function pg_temp.mk(n int, cs int, ns int, p_batch uuid default 'b9b9b9b9-0000-4000-8000-00000000000a') returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.u('e9e9e9e9', n), 'guard', 'awol_notice_sent', 'c9c9c9c9-0000-4000-8000-000000000001');
  insert into public.awol_cases (id, employee_id, current_notice_sequence) values (pg_temp.u('ca5ca5ca', n), pg_temp.u('e9e9e9e9', n), cs);
  insert into public.awol_notices (id, case_id, sequence, awol_batch_id) values (pg_temp.u('d9d9d9d9', n), pg_temp.u('ca5ca5ca', n), ns, p_batch);
end $f$;
-- apply guard n's letter in batch A (or the batch given), approved by the fixture admin at a fixed time
create function pg_temp.ap(n int, p_closing uuid default null, p_batch uuid default 'b9b9b9b9-0000-4000-8000-00000000000a') returns text language sql as $f$
  select public.awol_apply_notice(pg_temp.u('d9d9d9d9', n), p_batch, 'c9c9c9c9-0000-4000-8000-0000000000a1', '2027-03-05 02:00:00+00', p_closing) $f$;
-- 'case seq|closed?|outcome|employee seq|notice approved?|date_sent|still in batch A?'
create function pg_temp.st(n int) returns text language sql as $f$
  select c.current_notice_sequence || '|' || (c.closed_at is not null)::text || '|' || coalesce(c.outcome, '-') || '|' || e.awol_notice_sequence
         || '|' || (nt.approved_at is not null)::text || '|' || coalesce(nt.date_sent::text, '-') || '|' || (nt.awol_batch_id = 'b9b9b9b9-0000-4000-8000-00000000000a')::text
    from public.awol_cases c join public.employees e on e.id = c.employee_id join public.awol_notices nt on nt.case_id = c.id where c.id = pg_temp.u('ca5ca5ca', n)
$f$;
grant execute on function pg_temp.ap(int, uuid, uuid), pg_temp.st(int) to service_role;
-- guard n's filing behind a letter (awol_permanent, the movement a 4th notice closes on, or awol_notice_sent for a 1st), applied unless told otherwise
create function pg_temp.mv(n int, p_review text default 'acknowledged', p_applied boolean default true, p_type text default 'awol_permanent') returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status)
    values (pg_temp.u('f9f9f9f9', n), pg_temp.u('e9e9e9e9', n), 'c9c9c9c9-0000-4000-8000-000000000001', p_type, '2027-03-01', p_review,
            'c9c9c9c9-0000-4000-8000-0000000000a1', p_applied) $f$;

-- ===== grants ========================================================================================================================
select ok(not has_function_privilege('anon', 'public.awol_apply_notice(uuid, uuid, uuid, timestamptz, uuid)', 'execute'),
          'deny: anon cannot call it (an anonymous caller could stamp letters and close cases)');
select ok(not has_function_privilege('authenticated', 'public.awol_apply_notice(uuid, uuid, uuid, timestamptz, uuid)', 'execute'),
          'deny: authenticated cannot call it (a signed-in user would bypass the admin approve action)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.awol_apply_notice(uuid, uuid, uuid, timestamptz, uuid)'::regprocedure and a.grantee = 0), 0, 'deny: PUBLIC has no EXECUTE');
select ok(has_function_privilege('service_role', 'public.awol_apply_notice(uuid, uuid, uuid, timestamptz, uuid)', 'execute'),
          'allow: service_role can call it (else approve could never record a letter)');

-- ===== fixtures ======================================================================================================================
select pg_temp.mk(1, 0, 1);                       -- 1st letter, case fresh
select pg_temp.mv(1, p_type => 'awol_notice_sent');
select pg_temp.mk(2, 1, 2);                      -- 2nd letter; the case closes meanwhile (below)
update public.awol_cases set closed_at = '2027-03-03 00:00:00+00', outcome = 'returned' where id = pg_temp.u('ca5ca5ca', 2);
select pg_temp.mk(3, 3, 4);                       -- 4th letter, closes the case as permanent
select pg_temp.mk(4, 1, 2);                       -- 2nd letter on the normal path
select pg_temp.mk(5, 0, 2);                       -- 2nd letter on a case still at 0: out of order
select pg_temp.mk(6, 0, 1, 'b9b9b9b9-0000-4000-8000-00000000000b'); -- a letter that belongs to ANOTHER batch
select pg_temp.mk(7, 0, 1);                       -- for the all-or-nothing arm
select pg_temp.mv(7, p_type => 'awol_notice_sent');
select pg_temp.mv(3);                              -- its filing stands: applied, and the guard is at awol_permanent (below)
select pg_temp.mk(8, 3, 4);                       -- 4th letter whose filing was cancelled
select pg_temp.mv(8, 'cancelled', false);
select pg_temp.mk(9, 3, 4);                       -- 4th letter given ANOTHER guard's filing
select pg_temp.mk(10, 3, 4);                      -- 4th letter whose guard is no longer at awol_permanent (left at awol_notice_sent)
select pg_temp.mv(10);
select pg_temp.mk(11, 3, 4);                      -- 4th letter given no filing at all
select pg_temp.mv(11);
update public.employees set status = 'awol_permanent' where id in (pg_temp.u('e9e9e9e9', 3), pg_temp.u('e9e9e9e9', 8), pg_temp.u('e9e9e9e9', 9), pg_temp.u('e9e9e9e9', 11));
select pg_temp.mk(12, 0, 1, null);                -- a detached letter, for the missing-batch arm
select pg_temp.mk(13, 0, 1);                      -- for the missing-approval-time arm
select pg_temp.mk(14, 0, 1);                      -- 1st letter whose guard is no longer at awol_notice_sent (back at awol_confirmed)
select pg_temp.mv(14, p_type => 'awol_notice_sent');
update public.employees set status = 'awol_confirmed' where id = pg_temp.u('e9e9e9e9', 14);
select pg_temp.mk(15, 0, 1);                      -- 1st letter whose filing was cancelled while the guard stays at awol_notice_sent
select pg_temp.mv(15, 'cancelled', false, 'awol_notice_sent');
select pg_temp.mk(16, 0, 1);                      -- 1st letter given no filing at all
select pg_temp.mv(16, p_type => 'awol_notice_sent');

set local role service_role;

-- ===== 1st letter: applied, then a replay ============================================================================================
select is(pg_temp.ap(1, pg_temp.u('f9f9f9f9', 1)), 'applied', 'seq 1: a ready letter is recorded');
select is(pg_temp.st(1), '1|false|-|1|true|2027-03-01|true',
          'seq 1: notice stamped with the batch week as date_sent, case sequence 1, guard pill mirror 1 (a half-recorded letter would show one without the other)');
select is((select approved_by from public.awol_notices where id = pg_temp.u('d9d9d9d9', 1)), 'c9c9c9c9-0000-4000-8000-0000000000a1'::uuid, 'seq 1: approved_by names the approver');
select is(pg_temp.ap(1, pg_temp.u('f9f9f9f9', 1)), 'already_applied', 'seq 1 replay: a lost-reply retry answers already_applied (not an error, not a second bump)');
select is(pg_temp.st(1), '1|false|-|1|true|2027-03-01|true', 'seq 1 replay: nothing changed');

-- ===== 1st letter whose filing does not stand ========================================================================================
select is(pg_temp.ap(14, pg_temp.u('f9f9f9f9', 14)), 'stale', 'seq 1, guard back at awol_confirmed: refused (a letter on a guard who is no longer at the notice stage)');
select is(pg_temp.st(14), '0|false|-|0|false|-|true', 'seq 1, guard not at awol_notice_sent: no writes');
select is(pg_temp.ap(15, pg_temp.u('f9f9f9f9', 15)), 'stale', 'seq 1, filing cancelled but guard still at awol_notice_sent: refused (a cancel can leave the status; the letter would record an undone movement)');
select is(pg_temp.st(15), '0|false|-|0|false|-|true', 'seq 1, filing cancelled: no writes');
select is(pg_temp.ap(16), 'stale', 'seq 1, no filing id: refused (nothing to show the movement still stands)');
select is(pg_temp.st(16), '0|false|-|0|false|-|true', 'seq 1, no filing id: no writes');

-- ===== 2nd letter on a case closed meanwhile =========================================================================================
select is(pg_temp.ap(2), 'off_ramped', 'seq 2 on a closed case: off_ramped (the old unconditional bump recorded it on a closed case)');
select is(pg_temp.st(2), '1|true|returned|0|false|-|true', 'seq 2 off-ramped: notice unstamped, sequence and the returned outcome untouched');

-- ===== 2nd letter, normal ============================================================================================================
select is(pg_temp.ap(4), 'applied', 'seq 2: applied on a case at sequence 1');
select is(pg_temp.st(4), '2|false|-|2|true|2027-03-01|true', 'seq 2: stamped and case bumped to 2 together');

-- ===== 4th letter ====================================================================================================================
select is(pg_temp.ap(3, pg_temp.u('f9f9f9f9', 3)), 'applied', 'seq 4: applied');
select is(pg_temp.st(3), '4|true|permanent|0|true|2027-03-01|true', 'seq 4: notice stamped, case closed permanent, guard pill mirror reset to 0');
select is((select closed_at from public.awol_cases where id = pg_temp.u('ca5ca5ca', 3)), '2027-03-05 02:00:00+00'::timestamptz, 'seq 4: closed_at is the approval time');
select is((select closing_movement_id from public.awol_cases where id = pg_temp.u('ca5ca5ca', 3)), pg_temp.u('f9f9f9f9', 3),
          'seq 4: the closing movement id is recorded (analytics and the discipline link read it)');
select is(pg_temp.ap(3, pg_temp.u('f9f9f9f9', 3)), 'already_applied',
          'seq 4 replay: already_applied, not off_ramped (the call itself closed the case; a replay must not read as a late off-ramp)');
select is(pg_temp.st(3), '4|true|permanent|0|true|2027-03-01|true', 'seq 4 replay: nothing changed');

-- ===== 4th letter whose filing does not stand ========================================================================================
select is(pg_temp.ap(8, pg_temp.u('f9f9f9f9', 8)), 'stale', 'seq 4, filing cancelled: refused (it would close the case on a movement that was undone)');
select is(pg_temp.st(8), '3|false|-|3|false|-|true', 'seq 4, filing cancelled: no writes');
select is(pg_temp.ap(9, pg_temp.u('f9f9f9f9', 3)), 'stale', 'seq 4, another guard''s filing: refused (the case would point at someone else''s movement)');
select is(pg_temp.st(9), '3|false|-|3|false|-|true', 'seq 4, another guard''s filing: no writes');
select is(pg_temp.ap(10, pg_temp.u('f9f9f9f9', 10)), 'stale', 'seq 4, guard no longer at awol_permanent: refused (a permanent case on a guard who is not)');
select is(pg_temp.st(10), '3|false|-|3|false|-|true', 'seq 4, guard not at awol_permanent: no writes');
select is(pg_temp.ap(11), 'stale', 'seq 4, no filing id: refused (a permanent closure with no closing movement)');
select is(pg_temp.st(11), '3|false|-|3|false|-|true', 'seq 4, no filing id: no writes');

-- ===== missing arguments =============================================================================================================
select throws_ok($$select public.awol_apply_notice(pg_temp.u('d9d9d9d9', 13), 'b9b9b9b9-0000-4000-8000-00000000000a', null, null, null)$$,
                 '22004', 'awol_apply_notice: approval time and batch are required', 'no approval time: raises (approved_at is the only replay marker)');
select is(pg_temp.st(13), '0|false|-|0|false|-|true', 'no approval time: no writes');
select throws_ok($$select public.awol_apply_notice(pg_temp.u('d9d9d9d9', 12), null, null, now(), null)$$,
                 '22004', 'awol_apply_notice: approval time and batch are required', 'no batch: raises (a detached letter would match a null batch)');
select is((select count(*)::int from public.awol_notices n join public.awol_cases c on c.id = n.case_id
            where n.id = pg_temp.u('d9d9d9d9', 12) and n.approved_at is null and c.current_notice_sequence = 0), 1, 'no batch: no writes');

-- ===== stale / not found =============================================================================================================
select is(pg_temp.ap(5), 'stale', 'stale: a 2nd letter on a case still at 0 is refused (a sequence is never skipped)');
select is(pg_temp.st(5), '0|false|-|0|false|-|true', 'stale (order): no writes');
select is(pg_temp.ap(6), 'stale', 'stale: a letter that belongs to another batch is refused (this batch must not stamp another batch''s letter)');
select is(pg_temp.st(6), '0|false|-|0|false|-|false', 'stale (batch): no writes, the letter stays in its own batch');
select is(public.awol_apply_notice('d9d9d9d9-0000-4000-8000-0000000009ff', 'b9b9b9b9-0000-4000-8000-00000000000a', null, now(), null), 'not_found',
          'not_found: an unknown notice id answers not_found');

reset role;

-- ===== all-or-nothing ================================================================================================================
create function pg_temp.refuse_update() returns trigger language plpgsql as $f$ begin raise exception 'forced failure for this test'; end $f$;
create trigger pgtap_refuse_update before update on public.awol_cases execute function pg_temp.refuse_update();
select throws_ok($$select pg_temp.ap(7, pg_temp.u('f9f9f9f9', 7))$$, 'P0001', 'forced failure for this test', 'all-or-nothing: a failing case write raises');
select is(pg_temp.st(7), '0|false|-|0|false|-|true', 'all-or-nothing: nothing is recorded when the case update fails');
drop trigger pgtap_refuse_update on public.awol_cases;
select is(pg_temp.ap(7, pg_temp.u('f9f9f9f9', 7)), 'applied', 'all-or-nothing control: with the failure gone the same call applies');
select is(pg_temp.st(7), '1|false|-|1|true|2027-03-01|true', 'all-or-nothing control: stamped and moved');

select * from finish();
rollback;
