-- Proof for migration 20261109150100 section 4b (carrying a pending renewal's hard-copy commitments when the submission is confirmed): the
-- shared carry helper, the approval / import / already_current paths, HR's Keep / Cancel on a flagged promise, the rejected / withdrawn paper
-- list with its one-click carry onto a resubmission, and receipts on a pending renewal.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Dates come from the database clock (PHT today): the promise writers validate the window against the real day. Overdue states are reached by
-- asking the projection with a LATER p_today, exactly as the app does.
--
-- Under test:
--   S  structure and privileges (the two internal helpers have no EXECUTE for anyone; the RPCs are service-role only; the list is INVOKER).
--   A  approval (doc201_apply_renewal): equal / corrected later / corrected earlier all TRANSFER and never flag; the promise is materialised
--      once with the same promise_id; receipt, promise and collected mark recorded while pending follow the paper (R8-1, R7-2); undone rows are
--      not carried; a retry adds nothing.
--   P  receipts on a pending renewal (doc201_record_hard_copy with p_for_submission_id): lane rules, compare-and-swap, undo, idempotency.
--   I  import (doc201_apply_import_writes): equal date (nothing minted), later date (flag), the same chunk that mints the generation, LESC equal
--      and later, a re-commit of the same file, a closed submission is not carried twice.
--   C  doc201_close_submission_already_current: claim + clearMarkerAndStub + carry in one transaction; equal / later; LESC stub deleted; a second
--      closer gets already_decided with no duplicate ledger rows; argument checks.
--   K  doc201_resolve_promise_mismatch: Keep, Cancel, idempotency, the opposite decision, refusals, stale, undo of the kept copy.
--   W  rejected / withdrawn: the paper list, reopen restores the lane, doc201_carry_to_resubmission (+ refusals, idempotent, then approval).
--   R  RLS under REAL roles.
--
-- LOCK ORDER proof (two psql sessions on the private stack, committed fixtures, 2026-11-09; session A holds its transaction open 6 s, session B
-- starts 1 s later; every pair below serialised behind the first session, both committed, no 40P01, no lock_timeout). Pending-lane writers take the
-- submission row FOR SHARE and then doc201_hard_copy_lock; the approval takes its record / employee row locks, then the submission FOR SHARE, then the
-- advisory lock; import and already_current take record -> submission (UPDATE) -> advisory; nobody who holds the advisory lock waits for another lock.
--   L1 pending-lane promise writer (A) / already_current close (B): B waited ~5.4 s, then closed and carried the writer's promise.
--   L2 already_current close (A) / pending-lane writer (B): B waited, then got not_pending.
--   L3 pending-lane writer (A) / doc201_apply_renewal carry (B): B waited on the advisory lock, then carried.
--   L4 doc201_apply_renewal (A) / pending-lane writer (B): B waited on the advisory lock, then wrote (the submission was still pending).
--   L5 pending-lane writer (A) / doc201_apply_import_writes confirming the submission (B): B waited on the submission row, then closed and carried.
--   L6 already_current close (A) / the same close (B): B got already_decided, one ledger result.
--   L7 doc201_apply_import_writes (A) / pending-lane writer (B): B waited, then got not_pending.
begin;
create extension if not exists pgtap with schema extensions;
select plan(144);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c23b00-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c23b00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c23b00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c23b00-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.bid() returns uuid language sql immutable as $$ select 'd0c23b00-0000-4000-c000-000000000001'::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;

-- users: 1 admin (HR), 2 supervisor of D1, 3 supervisor of D2, 10 guard e1, 11 guard e2
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-cr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 11) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'CR Admin' where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'CR Sup D1' where id = pg_temp.uid(2);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'CR Sup D2' where id = pg_temp.uid(3);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'CR G1' where id = pg_temp.uid(10);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'CR G2' where id = pg_temp.uid(11);

insert into public.clients (id, name) values ('d0c23b00-0000-4000-8000-0000000000d1', 'pgTAP CR Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP CR D' || n, 'NCR', 'Pgtap City', 'd0c23b00-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;
-- these stand for existing types, open to the in-scope supervisor: a new type is HR-only unless said otherwise
insert into public.document_types (id, key, label, requires_expiry, hr_only) values
  ('d0c23b00-0000-4000-8000-00000000a001', 'pgtap_cr_a', 'pgTAP CR A', true, false),
  ('d0c23b00-0000-4000-8000-00000000a002', 'pgtap_cr_b', 'pgTAP CR B', true, false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c23b00-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c23b00-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;

-- guards e1..e40 on D1 (e1 = user 10, e2 = user 11), supervisor e101 = user 2 (assigned to D1)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'cr-' || n, case n when 1 then pg_temp.uid(10) when 2 then pg_temp.uid(11) end
  from generate_series(1, 40) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(101), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'cr-sup', pg_temp.uid(2));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(101));

insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at) values (pg_temp.bid(), 'preview', '{}'::jsonb, '2026-10-30 10:00:00+00');

create function pg_temp.mk(emp int, typ uuid, expiry date, marker uuid default null) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date, pending_renewal_id)
     values (pg_temp.eid(emp), typ, '2025-01-01', expiry, marker) returning id $$;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.lgen(emp int) returns uuid language sql as $$ select license_generation from public.employees where id = pg_temp.eid(emp) $$;
create function pg_temp.sub(n int, emp int, typ uuid, status text default 'pending', proposed date default '2031-01-01') returns uuid language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
     values (pg_temp.sid(n), pg_temp.eid(emp), typ, pg_temp.did(1), status, proposed, 'renewals/pgtap-cr-' || n, pg_temp.uid(1)) returning id $$;
create function pg_temp.st(j jsonb) returns text language sql immutable as $$ select j ->> 'status' $$;
create function pg_temp.q(j jsonb) returns void language plpgsql as $$ begin if j ->> 'status' is distinct from 'ok' then raise exception 'fixture write failed: %', j; end if; end $$;
create function pg_temp.lid(j jsonb) returns bigint language sql immutable as $$ select (j ->> 'ledger_id')::bigint $$;
create function pg_temp.rid(j jsonb) returns bigint language sql immutable as $$ select (j ->> 'receipt_id')::bigint $$;
-- the promise that lives ON the submission row (guard promises by default)
create function pg_temp.setp(n int, plus int, kind text default 'will_submit', role text default 'guard', pemp uuid default null, puser uuid default null)
returns jsonb language sql as
  $$ select public.doc201_set_submission_promise(pg_temp.sid(n), kind, pg_temp.today() + plus, role,
       coalesce(pemp, case when role = 'guard' then (select employee_id from public.doc201_renewal_submissions where id = pg_temp.sid(n)) end), puser, pg_temp.uid(1), pg_temp.today()) $$;
-- a ledger promise / collected mark on the pending lane (sb) or the current lane (eg)
create function pg_temp.pp(emp int, k text, kind text, plus int, role text, pemp uuid, puser uuid, eg uuid, sb uuid) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy_promise(pg_temp.eid(emp), k, kind, pg_temp.today() + plus, role, pemp, puser, eg, sb,
                                                   pg_temp.uid(1), pg_temp.today(), null) $$;
create function pg_temp.collect_p(emp int, k text, plus int, sb uuid) returns jsonb language sql as
  $$ select pg_temp.pp(emp, k, 'collected', plus, 'supervisor', null, pg_temp.uid(2), null, sb) $$;
-- a receipt on the pending lane of submission n (expected receipt id eid_ for the CAS) and its undo
create function pg_temp.rcvs(n int, emp int, k text, expected bigint default null) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), k, 'received', pg_temp.today(), null, null::uuid, expected, null::bigint, pg_temp.uid(1), pg_temp.today(), pg_temp.sid(n)) $$;
create function pg_temp.undos(n int, emp int, k text, rid bigint) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), k, 'cleared', null, null, null::uuid, rid, rid, pg_temp.uid(1), pg_temp.today(), pg_temp.sid(n)) $$;
-- a receipt on the current lane
create function pg_temp.rcvc(emp int, k text, eg uuid) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), k, 'received', pg_temp.today(), null, eg, null, null, pg_temp.uid(1), pg_temp.today()) $$;
-- the approval as the app drives it: claim first (pending -> approved, with this attempt's claim_id; doc201_apply_renewal requires and consumes it), then the writer
create function pg_temp.cid(n int) returns uuid language sql immutable as $$ select ('d0c23b00-0000-4000-c000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.approve(n int, emp int, typ uuid, expiry date, old date) returns void language plpgsql as $$
begin
  update public.doc201_renewal_submissions set status = 'approved', approved_expiry = expiry, decided_by = pg_temp.uid(1), claim_id = pg_temp.cid(n) where id = pg_temp.sid(n);
  perform public.doc201_apply_renewal(jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', typ, 'submission_id', pg_temp.sid(n),
    'claim_id', pg_temp.cid(n), 'claim_expiry', expiry,
    'expiry_date', expiry, 'document_number', 'N-CR', 'file_path', 'p/cr-' || n, 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', pg_temp.uid(1), 'is_lesc', false, 'event_kind', 'renewed', 'old_expiry', old, 'new_expiry', expiry));
end $$;
-- one projection row as json
create function pg_temp.pr(emp int, k text, ln text, td int default 0, canc boolean default false) returns jsonb language sql as
  $$ select to_jsonb(r) from public.doc201_copy_rows(pg_temp.today() + td, null, array[pg_temp.eid(emp)], canc) r where r.doc_key = k and r.lane = ln limit 1 $$;
-- ledger counters
create function pg_temp.nrows(emp int, k text, extra text default 'true') returns bigint language plpgsql as $$
declare n bigint; begin
  execute format('select count(*) from public.doc201_hard_copy_receipts where employee_id = %L and doc_key = %L and (%s)', pg_temp.eid(emp), k, extra) into n; return n; end $$;
create function pg_temp.total() returns bigint language sql as $$ select count(*) from public.doc201_hard_copy_receipts where employee_id::text like 'd0c23b00-%' $$;
create function pg_temp.flagged(emp int, k text) returns bigint language sql as
  $$ select id from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(emp) and doc_key = k and version_check = 'mismatch' order by id desc limit 1 $$;
-- the import commit, one call
create function pg_temp.imp(recs jsonb, conf jsonb) returns jsonb language sql as $$
  select public.doc201_apply_import_writes(jsonb_build_object('batchId', pg_temp.bid(), 'claimedAt', '2026-10-30 10:00:00+00'::timestamptz, 'userId', pg_temp.uid(1),
    'lescTypeId', pg_temp.tl(), 'recordWrites', recs, 'licenseWrites', '[]'::jsonb, 'events', '[]'::jsonb, 'confirmSubmissionIds', conf))
$$;
create function pg_temp.upd(emp int, typ uuid, expiry date, prev date) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('employeeId', pg_temp.eid(emp), 'documentTypeId', typ, 'expiry', expiry, 'op', 'update',
                                              'remindedThresholds', jsonb_build_array(7), 'prevExpiry', prev))
$$;
create function pg_temp.ids(variadic n int[]) returns jsonb language sql as $$ select coalesce(jsonb_agg(pg_temp.sid(x)), '[]'::jsonb) from unnest(n) x $$;

-- ---- S. structure and privileges -------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_carry_rows(uuid,uuid,uuid,boolean)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_carry_rows(uuid,uuid,uuid,boolean)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_carry_rows(uuid,uuid,uuid,boolean)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_carry_on_close(uuid,date,date)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_carry_on_close(uuid,date,date)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_carry_on_close(uuid,date,date)', 'EXECUTE'),
  'S1. the two internal carry helpers have no EXECUTE for any session role or the service role');
select ok(not has_function_privilege('anon', 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_resolve_promise_mismatch(bigint,text,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_resolve_promise_mismatch(bigint,text,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_carry_to_resubmission(uuid,uuid,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_carry_to_resubmission(uuid,uuid,uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_carry_to_resubmission(uuid,uuid,uuid)', 'EXECUTE'),
  'S2. already_current, Keep / Cancel and carry-to-resubmission are service-role only');
select ok((select bool_and(prosecdef and proconfig @> array['search_path=public']) from pg_proc
            where oid in ('public.doc201_carry_rows(uuid,uuid,uuid,boolean)'::regprocedure, 'public.doc201_carry_on_close(uuid,date,date)'::regprocedure,
                          'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)'::regprocedure,
                          'public.doc201_resolve_promise_mismatch(bigint,text,uuid)'::regprocedure,
                          'public.doc201_carry_to_resubmission(uuid,uuid,uuid)'::regprocedure,
                          'public.doc201_apply_import_writes(jsonb)'::regprocedure)),
  'S3. every carry function is SECURITY DEFINER with a pinned search_path');
select ok(has_function_privilege('authenticated', 'public.doc201_cancelled_paper(date,uuid,boolean)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_cancelled_paper(date,uuid,boolean)', 'EXECUTE')
          and (select not prosecdef from pg_proc where oid = 'public.doc201_cancelled_paper(date,uuid,boolean)'::regprocedure),
  'S4. the rejected / withdrawn paper list is an INVOKER function open to authenticated, closed to anon');
select ok((select prosrc like '%-- doc201-carry: begin%' from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure)
          and (select prosrc like '%-- doc201-carry: begin%' from pg_proc where oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure),
  'S5. the approval and the import writer carry the marked doc201-carry blocks');
select ok(has_function_privilege('service_role', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE'),
  'S6. the import writer is still service-role only');

-- ---- P. receipts on a pending renewal --------------------------------------------------------------------------------
select pg_temp.sub(8, 8, pg_temp.ta());
select pg_temp.mk(8, pg_temp.ta(), '2030-01-01', pg_temp.sid(8));
select pg_temp.mk(9, pg_temp.ta(), '2030-01-01');
select pg_temp.sub(9, 9, pg_temp.ta(), 'approved');
create temp table p_rcv as select pg_temp.rcvs(8, 8, 'pgtap_cr_a') as j;
select is((select pg_temp.st(j) from p_rcv), 'ok', 'P1. a receipt is recorded on a pending renewal');
select ok((select for_generation is null and for_submission_id = pg_temp.sid(8) and received_on = pg_temp.today() and action = 'received'
             from public.doc201_hard_copy_receipts where id = (select pg_temp.rid(j) from p_rcv)),
  'P2. ... bound to the submission, not to a generation');
select is((select (pg_temp.pr(8, 'pgtap_cr_a', 'pending') ->> 'possession')), 'with_hr', 'P3. the pending lane reads with HR');
select is((select (pg_temp.pr(8, 'pgtap_cr_a', 'current') ->> 'possession')), 'with_guard', 'P4. ... while the current version is untouched (a receipt on B never satisfies A)');
select is(pg_temp.st(pg_temp.rcvs(8, 8, 'pgtap_cr_a')), 'stale', 'P5. a second receipt without the id the dialog saw is stale');
select is(pg_temp.st(pg_temp.rcvs(8, 8, 'pgtap_cr_a', (select pg_temp.rid(j) from p_rcv))), 'ok', 'P6. ... and accepted when the expected receipt id matches');
select is(pg_temp.st(pg_temp.rcvs(9, 9, 'pgtap_cr_a')), 'not_pending', 'P7. a decided submission takes no receipt');
select is(pg_temp.st(pg_temp.rcvs(8, 3, 'pgtap_cr_a')), 'not_pending', 'P8. ... nor one that belongs to another guard');
select is(pg_temp.st(pg_temp.rcvs(8, 8, 'pgtap_cr_b')), 'not_pending', 'P9. ... nor another document key');
select is((public.doc201_record_hard_copy(pg_temp.eid(8), 'pgtap_cr_a', 'received', pg_temp.today(), null, pg_temp.gen(8, pg_temp.ta()), null, null, pg_temp.uid(1),
                                          pg_temp.today(), pg_temp.sid(8)) ->> 'reason'), 'exactly_one_lane', 'P10. a generation AND a submission is invalid');
select is((public.doc201_record_hard_copy(pg_temp.eid(8), 'pgtap_cr_a', 'received', pg_temp.today(), null, null, null, null, pg_temp.uid(1), pg_temp.today()) ->> 'reason'),
          'missing_argument', 'P11. neither lane is invalid (unchanged: a missing generation)');
select is((public.doc201_record_hard_copy(pg_temp.eid(8), 'pgtap_cr_a', 'received', pg_temp.today() + 1, null, null, (select max(id) from public.doc201_hard_copy_receipts
             where employee_id = pg_temp.eid(8) and action = 'received'), null, pg_temp.uid(1), pg_temp.today(), pg_temp.sid(8)) ->> 'reason'),
          'received_on_future', 'P13. a receipt dated in the future is refused on the pending lane too');
create temp table p_undo as select pg_temp.undos(8, 8, 'pgtap_cr_a', (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(8) and action = 'received')) as j;
select is((select pg_temp.st(j) from p_undo), 'ok', 'P14. the pending receipt is undone');
select is((pg_temp.pr(8, 'pgtap_cr_a', 'pending') ->> 'possession'), 'with_guard', 'P15. ... and the lane is back to with the guard');
select is((pg_temp.undos(8, 8, 'pgtap_cr_a', (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(8) and action = 'received')) ->> 'already'),
          'true', 'P16. a repeated undo is ok / already');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(8) and action = 'cleared')::int, 1, 'P17. ... and writes no second undo row');
select is((public.doc201_record_hard_copy(pg_temp.eid(8), 'pgtap_cr_a', 'cleared', null, null, null, (select min(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(8)),
             (select min(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(8)), pg_temp.uid(1), pg_temp.today(), null) ->> 'status'),
          'invalid', 'P18. a pending-lane receipt cannot be undone through the current lane');

-- ---- A. approval ---------------------------------------------------------------------------------------------------------
-- A1 equal expiry: a promise made with the submission + a receipt recorded while pending
select pg_temp.sub(1, 1, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(1, pg_temp.ta(), '2030-01-01', pg_temp.sid(1));
select pg_temp.q(pg_temp.setp(1, 10));
create temp table a1 as select hard_copy_promise_id as pid, hard_copy_promised_by as due from public.doc201_renewal_submissions where id = pg_temp.sid(1);
create temp table a1_rcv as select pg_temp.rcvs(1, 1, 'pgtap_cr_a') as j;
select is((select pg_temp.st(j) from a1_rcv), 'ok', 'A1a. fixture: a receipt recorded while the renewal is pending');
select pg_temp.approve(1, 1, pg_temp.ta(), '2031-01-01', '2030-01-01');
select is(pg_temp.nrows(1, 'pgtap_cr_a', 'for_generation = ' || quote_literal(pg_temp.gen(1, pg_temp.ta()))), 2::bigint,
  'A1b. approval at the proposed expiry: the promise and the receipt are now bound to the new generation');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts
            where employee_id = pg_temp.eid(1) and action = 'promised' and promise_id = (select pid from a1) and carried_from_id is null
              and for_generation = pg_temp.gen(1, pg_temp.ta()) and promised_by = (select due from a1) and version_check is null),
  'A1c. the promise is materialised ONCE with the same promise_id and the original date, unflagged');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts n join public.doc201_hard_copy_receipts o on o.id = n.carried_from_id
            where n.employee_id = pg_temp.eid(1) and n.action = 'received' and n.for_generation = pg_temp.gen(1, pg_temp.ta())
              and o.for_submission_id = pg_temp.sid(1) and n.received_on = o.received_on and n.recorded_by = o.recorded_by),
  'A1d. the receipt is a NEW row carried_from the pending one (date and recorder kept); the pending row stays as history');
select is((pg_temp.pr(1, 'pgtap_cr_a', 'current') ->> 'possession'), 'with_hr', 'A1e. the new version reads received (with HR)');
select is(pg_temp.nrows(1, 'pgtap_cr_a', 'for_submission_id is not null'), 1::bigint, 'A1f. the submission-bound receipt is untouched (insert-only)');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(1) and version_check is not null), 0::bigint, 'A1g. approval never flags');
-- retry: the helper run again adds nothing; so does the whole writer replayed
select is((public.doc201_carry_rows(pg_temp.sid(1), pg_temp.gen(1, pg_temp.ta()), null, false) ->> 'carried')::int
          + (public.doc201_carry_rows(pg_temp.sid(1), pg_temp.gen(1, pg_temp.ta()), null, false) ->> 'materialised')::int, 0, 'A1h. the helper re-run carries and materialises nothing');
create temp table a1_tot as select pg_temp.total() as n;
select pg_temp.approve(1, 1, pg_temp.ta(), '2031-01-01', '2031-01-01');
select is(pg_temp.total(), (select n from a1_tot), 'A1i. replaying the approval writer adds no ledger row (UNIQUE carried_from_id / promise_id)');

-- A2 corrected LATER than proposed, A3 corrected EARLIER: both transfer, neither flags
select pg_temp.sub(2, 2, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(2, pg_temp.ta(), '2030-01-01', pg_temp.sid(2));
select pg_temp.q(pg_temp.setp(2, 5, 'will_submit', 'guard', pg_temp.eid(2)));
select pg_temp.approve(2, 2, pg_temp.ta(), '2032-06-01', '2030-01-01');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(2) and action = 'promised' and carried_from_id is null
            and for_generation = pg_temp.gen(2, pg_temp.ta()) and version_check is null),
  'A2. approved with a LATER corrected expiry: the promise transfers, no flag');
select pg_temp.sub(3, 3, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(3, pg_temp.ta(), '2030-01-01', pg_temp.sid(3));
select pg_temp.q(pg_temp.setp(3, 5, 'will_submit', 'guard', pg_temp.eid(3)));
select pg_temp.approve(3, 3, pg_temp.ta(), '2030-06-01', '2030-01-01');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(3) and action = 'promised' and carried_from_id is null
            and for_generation = pg_temp.gen(3, pg_temp.ta()) and version_check is null),
  'A3. approved with an EARLIER corrected expiry: the promise transfers, no flag');
select is((pg_temp.pr(3, 'pgtap_cr_a', 'current', 10) ->> 'deadline'), 'overdue', 'A3b. the transferred promise keeps its original date (overdue when asked ten days later)');
select ok(pg_temp.pr(3, 'pgtap_cr_a', 'pending') is null, 'A3c. ... and the pending lane is gone once the submission is approved');

-- A4 R8-1: A received + B pending with a promise that has gone overdue; HR receives B's paper while pending; approval carries it to B's generation
select pg_temp.mk(4, pg_temp.ta(), '2030-01-01');
create temp table a4 as select pg_temp.gen(4, pg_temp.ta()) as g_old;
select pg_temp.q(pg_temp.rcvc(4, 'pgtap_cr_a', (select g_old from a4)));
select pg_temp.sub(4, 4, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.q(pg_temp.setp(4, 3));
select is((pg_temp.pr(4, 'pgtap_cr_a', 'current') ->> 'possession'), 'with_hr', 'A4a. version A is received');
select is((pg_temp.pr(4, 'pgtap_cr_a', 'pending', 10) ->> 'deadline'), 'overdue', 'A4b. ... yet the pending renewal B shows its own overdue promise (A''s receipt does not satisfy B)');
select is((pg_temp.pr(4, 'pgtap_cr_a', 'pending', 10) ->> 'overdue_days')::int, 7, 'A4c. ... 7 days overdue ten days after a promise due in three');
select pg_temp.q(pg_temp.rcvs(4, 4, 'pgtap_cr_a'));
select is((pg_temp.pr(4, 'pgtap_cr_a', 'pending', 10) ->> 'possession'), 'with_hr', 'A4d. HR receives B''s paper while it is pending: the pending lane is received');
select pg_temp.approve(4, 4, pg_temp.ta(), '2031-01-01', '2030-01-01');
select ok(pg_temp.gen(4, pg_temp.ta()) <> (select g_old from a4)
          and (pg_temp.pr(4, 'pgtap_cr_a', 'current') ->> 'possession') = 'with_hr'
          and (pg_temp.pr(4, 'pgtap_cr_a', 'current') ->> 'hard_received_on')::date = pg_temp.today()
          and (pg_temp.pr(4, 'pgtap_cr_a', 'current') ->> 'hard_stale') = 'false',
  'A4e. after approval the carried receipt is B''s: the new generation reads received, not stale');
select is((pg_temp.pr(4, 'pgtap_cr_a', 'current', 10) ->> 'deadline'), 'none', 'A4f. ... and a receipt wins over the transferred promise');

-- A5 R7-2: a collected mark and a guard promise recorded on the pending lane transfer on approval
select pg_temp.sub(5, 5, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(5, pg_temp.ta(), '2030-01-01', pg_temp.sid(5));
select pg_temp.q(pg_temp.setp(5, 6));
create temp table a5 as select pg_temp.collect_p(5, 'pgtap_cr_a', 4, pg_temp.sid(5)) as j;
select is((select pg_temp.st(j) from a5), 'ok', 'A5a. fixture: a supervisor marks the original collected on the pending renewal');
select pg_temp.approve(5, 5, pg_temp.ta(), '2031-01-01', '2030-01-01');
select is((pg_temp.pr(5, 'pgtap_cr_a', 'current') ->> 'possession'), 'with_supervisor', 'A5b. approval: the new version reads with the supervisor');
select is((pg_temp.pr(5, 'pgtap_cr_a', 'current') ->> 'collected_by_name'), 'CR Sup D1', 'A5c. ... naming the supervisor');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts n where n.employee_id = pg_temp.eid(5) and n.promise_kind = 'collected'
            and n.for_generation = pg_temp.gen(5, pg_temp.ta()) and n.carried_from_id = (select pg_temp.lid(j) from a5)),
  'A5d. the collected mark is a carried copy of the pending one (carried_from_id = source)');
select is(pg_temp.nrows(5, 'pgtap_cr_a', 'promise_kind = ' || quote_literal('will_submit') || ' and for_generation is not null'), 1::bigint,
  'A5e. the promise made with the submission was materialised as well (collected takes precedence in the projection)');

-- A6 undone rows are history, not carried: an undone promise, an undone receipt; only the latest receipt state counts
select pg_temp.sub(6, 6, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(6, pg_temp.ta(), '2030-01-01', pg_temp.sid(6));
create temp table a6p as select pg_temp.pp(6, 'pgtap_cr_a', 'will_submit', 5, 'guard', pg_temp.eid(6), null, null, pg_temp.sid(6)) as j;
create temp table a6r as select pg_temp.rcvs(6, 6, 'pgtap_cr_a') as j;
select pg_temp.q(public.doc201_clear_hard_copy_row((select pg_temp.lid(j) from a6p), pg_temp.uid(1)));
select pg_temp.q(pg_temp.undos(6, 6, 'pgtap_cr_a', (select pg_temp.rid(j) from a6r)));
select pg_temp.approve(6, 6, pg_temp.ta(), '2031-01-01', '2030-01-01');
select is(pg_temp.nrows(6, 'pgtap_cr_a', 'for_generation is not null'), 0::bigint, 'A6. an undone promise and an undone receipt are not carried');
select is((pg_temp.pr(6, 'pgtap_cr_a', 'current') ->> 'possession'), 'with_guard', 'A6b. ... the new version has nothing recorded');

-- A7 nothing bound to the submission: a plain approval writes no ledger row
select pg_temp.sub(7, 7, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(7, pg_temp.ta(), '2030-01-01', pg_temp.sid(7));
select pg_temp.approve(7, 7, pg_temp.ta(), '2031-01-01', '2030-01-01');
select is(pg_temp.nrows(7, 'pgtap_cr_a'), 0::bigint, 'A7. an approval with nothing recorded writes no ledger row');

-- ---- I. import ---------------------------------------------------------------------------------------------------------------
-- I1 equal date, UNCHANGED (diff.ts confirms before the equal-date continue; nothing is minted): carried to the current generation
select pg_temp.sub(10, 10, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(10, pg_temp.ta(), '2031-01-01', pg_temp.sid(10));
select pg_temp.q(pg_temp.setp(10, 8));
create temp table i1 as select pg_temp.gen(10, pg_temp.ta()) as g, hard_copy_promise_id as pid from public.doc201_renewal_submissions where id = pg_temp.sid(10);
select pg_temp.q(pg_temp.rcvs(10, 10, 'pgtap_cr_a'));
create temp table i1_res as select pg_temp.imp('[]', pg_temp.ids(10)) as j;
select is((select (j ->> 'confirmed')::int from i1_res), 1, 'I1a. the import closes the pending submission');
select is(pg_temp.nrows(10, 'pgtap_cr_a', 'for_generation = ' || quote_literal((select g from i1))), 2::bigint,
  'I1b. an UNCHANGED date: the promise and the receipt bind to the record''s current generation (nothing was minted)');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(10) and promise_id = (select pid from i1) and carried_from_id is null
            and version_check is null), 'I1c. ... with the same promise_id, unflagged (the file agrees with the proposed expiry)');
select is((pg_temp.pr(10, 'pgtap_cr_a', 'current') ->> 'possession'), 'with_hr', 'I1d. ... and the current version reads received');

-- I2 later date written by the SAME chunk (the write mints the generation; the carry reads it back): flagged
select pg_temp.sub(11, 11, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(11, pg_temp.ta(), '2030-01-01', pg_temp.sid(11));
select pg_temp.q(pg_temp.setp(11, 8));
select pg_temp.q(pg_temp.collect_p(11, 'pgtap_cr_a', 4, pg_temp.sid(11)));
create temp table i2 as select pg_temp.gen(11, pg_temp.ta()) as g_old;
create temp table i2_res as select pg_temp.imp(pg_temp.upd(11, pg_temp.ta(), '2032-06-01', '2030-01-01'), pg_temp.ids(11)) as j;
select ok(pg_temp.gen(11, pg_temp.ta()) <> (select g_old from i2), 'I2a. the import write moved the date and minted a new generation');
select is(pg_temp.nrows(11, 'pgtap_cr_a', 'for_generation = ' || quote_literal(pg_temp.gen(11, pg_temp.ta()))), 2::bigint,
  'I2b. the promise and the collected mark follow the paper to the generation the write minted');
select is(pg_temp.nrows(11, 'pgtap_cr_a', 'for_generation = ' || quote_literal((select g_old from i2))), 0::bigint, 'I2c. ... none to the old one');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(11) and version_check = 'mismatch' and for_generation is not null), 2::bigint,
  'I2d. a LATER confirmed expiry transfers AND flags both promise rows as a mismatch');
select is((pg_temp.pr(11, 'pgtap_cr_a', 'current') ->> 'promise_version_check'), 'mismatch', 'I2e. the projection shows the flag on the active promise (Keep / Cancel)');
select is((select count(*) from public.doc201_copy_status(pg_temp.today(), null, array[pg_temp.eid(11)], 'promised', null, 100, 0) where promise_version_check = 'mismatch')::int, 1,
  'I2f. ... through the paged status RPC too');
-- I3 re-commit of the same file: the chunk is replayed, nothing is added
create temp table i3_tot as select pg_temp.total() as n;
create temp table i3_res as select pg_temp.imp(pg_temp.upd(11, pg_temp.ta(), '2032-06-01', '2030-01-01'), pg_temp.ids(11)) as j;
select is(((select j from i3_res) ->> 'confirmed')::int, 0, 'I3a. the re-commit confirms nothing new');
select is(pg_temp.total(), (select n from i3_tot), 'I3b. ... and adds no ledger row');
select is(pg_temp.nrows(11, 'pgtap_cr_a', 'promise_kind = ' || quote_literal('collected')), 2::bigint, 'I3c. (one collected row on the submission, one carried: still two)');

-- I4 LESC equal: the licence is the authority; generation = employees.license_generation, key lesc, no type id
update public.employees set license_expiry_date = '2031-01-01' where id = pg_temp.eid(12);
select pg_temp.sub(12, 12, pg_temp.tl(), 'pending', '2031-01-01');
select pg_temp.mk(12, pg_temp.tl(), null, pg_temp.sid(12));
select pg_temp.q(pg_temp.setp(12, 8));
select pg_temp.q(pg_temp.rcvs(12, 12, 'lesc'));
create temp table i4 as select pg_temp.lgen(12) as g;
create temp table i4_res as select pg_temp.imp('[]', pg_temp.ids(12)) as j;
select is(pg_temp.nrows(12, 'lesc', 'for_generation = ' || quote_literal((select g from i4)) || ' and document_type_id is null'), 2::bigint,
  'I4a. LESC equal: promise and receipt bind to license_generation, doc_key lesc');
select is(pg_temp.nrows(12, 'lesc', 'version_check is not null'), 0::bigint, 'I4b. ... unflagged');
-- I5 LESC later
update public.employees set license_expiry_date = '2032-09-09' where id = pg_temp.eid(13);
select pg_temp.sub(13, 13, pg_temp.tl(), 'pending', '2031-01-01');
select pg_temp.mk(13, pg_temp.tl(), null, pg_temp.sid(13));
select pg_temp.q(pg_temp.setp(13, 8));
create temp table i5_res as select pg_temp.imp('[]', pg_temp.ids(13)) as j;
select is(pg_temp.nrows(13, 'lesc', 'for_generation = ' || quote_literal(pg_temp.lgen(13)) || ' and version_check = ' || quote_literal('mismatch')), 1::bigint,
  'I5. LESC later: the promise transfers and is flagged');
-- I6 a submission the import did NOT close (already approved) is never carried by it; a closed one is not carried twice
select pg_temp.mk(14, pg_temp.ta(), '2031-01-01');
select pg_temp.sub(14, 14, pg_temp.ta(), 'approved', '2031-01-01');
create temp table i6_tot as select pg_temp.total() as n;
select pg_temp.imp('[]', pg_temp.ids(14, 10));
select is(pg_temp.total(), (select n from i6_tot), 'I6. ids that are no longer pending (approved / already closed) add nothing');
-- I7 approve after the import closed it: the app's status guard reports it; the already_current writer says so too, with no double
select is((public.doc201_close_submission_already_current(pg_temp.sid(10), pg_temp.uid(1), '2031-01-01', '2031-01-01') ->> 'status'), 'already_decided',
  'I7a. a closer that arrives after the import gets already_decided');
select is(pg_temp.total(), (select n from i6_tot), 'I7b. ... and writes no ledger row');

-- ---- C. doc201_close_submission_already_current ---------------------------------------------------------------------------------
select pg_temp.sub(16, 16, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(16, pg_temp.ta(), '2031-01-01', pg_temp.sid(16));
select pg_temp.q(pg_temp.setp(16, 7));
select pg_temp.q(pg_temp.rcvs(16, 16, 'pgtap_cr_a'));
create temp table c1 as select public.doc201_close_submission_already_current(pg_temp.sid(16), pg_temp.uid(1), '2031-01-01', '2031-01-01') as j;
select is((select j ->> 'status' from c1), 'ok', 'C1a. the already-current close succeeds');
select ok((select status = 'confirmed_by_import' and decided_by = pg_temp.uid(1) and decided_at is not null from public.doc201_renewal_submissions where id = pg_temp.sid(16)),
  'C1b. the submission is claimed (confirmed_by_import, decided_by the actor)');
select ok((select pending_renewal_id is null from public.employee_document_records where employee_id = pg_temp.eid(16) and document_type_id = pg_temp.ta()),
  'C1c. clearMarkerAndStub: the record loses its marker (kept: it is not a stub)');
select is(pg_temp.nrows(16, 'pgtap_cr_a', 'for_generation = ' || quote_literal(pg_temp.gen(16, pg_temp.ta())) || ' and version_check is null'), 2::bigint,
  'C1d. promise and receipt carried to the CURRENT generation, unflagged (current expiry = effective expiry)');
-- retry of the same close
create temp table c1_tot as select pg_temp.total() as n;
select is((public.doc201_close_submission_already_current(pg_temp.sid(16), pg_temp.uid(1), '2031-01-01', '2031-01-01') ->> 'status'), 'already_decided',
  'C2a. a second closer (the race loser / a retry) gets already_decided');
select is(pg_temp.total(), (select n from c1_tot), 'C2b. ... and no duplicate ledger row');
-- later current expiry -> mismatch
select pg_temp.sub(17, 17, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(17, pg_temp.ta(), '2033-03-03', pg_temp.sid(17));
select pg_temp.q(pg_temp.setp(17, 7));
select pg_temp.q(public.doc201_close_submission_already_current(pg_temp.sid(17), pg_temp.uid(1), '2031-01-01', '2033-03-03'));
select is(pg_temp.nrows(17, 'pgtap_cr_a', 'version_check = ' || quote_literal('mismatch') || ' and for_generation = ' || quote_literal(pg_temp.gen(17, pg_temp.ta()))), 1::bigint,
  'C3a. the current expiry differs from the effective one: the promise transfers flagged');
-- an HR-corrected expiry equal to the current one is NOT a mismatch even if the proposal differed
select pg_temp.sub(18, 18, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(18, pg_temp.ta(), '2031-05-05', pg_temp.sid(18));
select pg_temp.q(pg_temp.setp(18, 7));
select pg_temp.q(public.doc201_close_submission_already_current(pg_temp.sid(18), pg_temp.uid(1), '2031-05-05', '2031-05-05'));
select is(pg_temp.nrows(18, 'pgtap_cr_a', 'version_check is not null'), 0::bigint, 'C3b. the HR-corrected expiry equals the current one: no flag');
-- LESC: the record is a bare stub carrying the marker; it is deleted, the carry binds to license_generation
update public.employees set license_expiry_date = '2031-01-01' where id = pg_temp.eid(19);
select pg_temp.sub(19, 19, pg_temp.tl(), 'pending', '2031-01-01');
insert into public.employee_document_records (employee_id, document_type_id, pending_renewal_id) values (pg_temp.eid(19), pg_temp.tl(), pg_temp.sid(19));
select pg_temp.q(pg_temp.setp(19, 7));
select pg_temp.q(public.doc201_close_submission_already_current(pg_temp.sid(19), pg_temp.uid(1), '2031-01-01', '2031-01-01'));
select is((select count(*) from public.employee_document_records where employee_id = pg_temp.eid(19) and document_type_id = pg_temp.tl()), 0::bigint,
  'C4a. clearMarkerAndStub: a bare stub is deleted');
select is(pg_temp.nrows(19, 'lesc', 'for_generation = ' || quote_literal(pg_temp.lgen(19))), 1::bigint, 'C4b. ... and the LESC promise is carried to license_generation');
-- argument and state checks
select is((public.doc201_close_submission_already_current(null, pg_temp.uid(1), null, null) ->> 'status'), 'invalid', 'C5a. a missing submission id is invalid');
select is((public.doc201_close_submission_already_current(pg_temp.sid(16), gen_random_uuid(), null, null) ->> 'reason'), 'unknown_actor', 'C5b. an actor that is no profile is refused');
select is((public.doc201_close_submission_already_current(gen_random_uuid(), pg_temp.uid(1), null, null) ->> 'status'), 'not_found', 'C5c. an unknown submission is not_found');
select pg_temp.mk(20, pg_temp.ta(), '2031-01-01');
select pg_temp.sub(20, 20, pg_temp.ta(), 'rejected', '2031-01-01');
select is((public.doc201_close_submission_already_current(pg_temp.sid(20), pg_temp.uid(1), '2031-01-01', '2031-01-01') ->> 'status'), 'already_decided',
  'C5d. a rejected submission cannot be closed as already current');

-- ---- K. Keep / Cancel ---------------------------------------------------------------------------------------------------------
-- flagged rows: e11 (import, two: promise + collected), e17 (already_current), e13 (LESC import)
create temp table k_f as select pg_temp.flagged(17, 'pgtap_cr_a') as id17, pg_temp.flagged(13, 'lesc') as id13;
select is((pg_temp.pr(17, 'pgtap_cr_a', 'current') ->> 'promise_version_check'), 'mismatch', 'K1. before the decision the active promise is flagged');
select is((public.doc201_resolve_promise_mismatch((select id17 from k_f), 'bogus', pg_temp.uid(1)) ->> 'reason'), 'bad_decision', 'K2. an unknown decision is invalid');
select is((public.doc201_resolve_promise_mismatch(null, 'keep', pg_temp.uid(1)) ->> 'status'), 'invalid', 'K3. a missing row id is invalid');
select is((public.doc201_resolve_promise_mismatch((select id17 from k_f), 'keep', gen_random_uuid()) ->> 'reason'), 'unknown_actor', 'K4. an unknown actor is refused');
create temp table k_keep as select public.doc201_resolve_promise_mismatch((select id17 from k_f), 'keep', pg_temp.uid(1)) as j;
select is((select j ->> 'status' from k_keep), 'ok', 'K5. Keep succeeds');
select ok((select k.version_check is null and k.action = 'promised' and k.carried_from_id = f.id and k.promise_id = f.promise_id and k.promised_by = f.promised_by
              and k.for_generation = f.for_generation
             from public.doc201_hard_copy_receipts k join public.doc201_hard_copy_receipts f on f.id = (select id17 from k_f)
            where k.id = (select pg_temp.lid(j) from k_keep)),
  'K6. Keep = a carried copy of the flagged row (same promise_id, date, generation) with the flag removed');
select ok((select count(*) = 1 from public.doc201_hard_copy_receipts where action = 'cleared' and clears_id = (select id17 from k_f)),
  'K7. ... and an undo row on the flagged one, so it can never reappear');
select ok((pg_temp.pr(17, 'pgtap_cr_a', 'current') ->> 'promise_version_check') is null
          and (pg_temp.pr(17, 'pgtap_cr_a', 'current') ->> 'promise_id') = (select promise_id::text from public.doc201_hard_copy_receipts where id = (select id17 from k_f)),
  'K8. the projection now shows the same promise unflagged');
create temp table k_tot as select pg_temp.total() as n;
select is((public.doc201_resolve_promise_mismatch((select id17 from k_f), 'keep', pg_temp.uid(1)) ->> 'already'), 'true', 'K9. a repeated Keep is ok / already');
select is((public.doc201_resolve_promise_mismatch((select id17 from k_f), 'cancel', pg_temp.uid(1)) ->> 'status'), 'already_resolved', 'K10. Cancel after Keep is refused (already_resolved)');
select is(pg_temp.total(), (select n from k_tot), 'K11. ... neither wrote a row');
-- undoing the kept copy reveals nothing
select pg_temp.q(public.doc201_clear_hard_copy_row((select pg_temp.lid(j) from k_keep), pg_temp.uid(1)));
select is((pg_temp.pr(17, 'pgtap_cr_a', 'current') ->> 'deadline'), 'none', 'K12. undoing the kept copy leaves no promise (the flagged row stays undone)');
-- Cancel
create temp table k_cancel as select public.doc201_resolve_promise_mismatch((select id13 from k_f), 'cancel', pg_temp.uid(1)) as j;
select is((select j ->> 'status' from k_cancel), 'ok', 'K13. Cancel succeeds');
select ok((select action = 'cleared' and clears_id = (select id13 from k_f) and recorded_by = pg_temp.uid(1) from public.doc201_hard_copy_receipts where id = (select pg_temp.lid(j) from k_cancel)),
  'K14. Cancel = a cleared row on the flagged one, by the actor');
select is((pg_temp.pr(13, 'lesc', 'current') ->> 'deadline'), 'none', 'K15. the cancelled promise is gone from the projection');
select is((public.doc201_resolve_promise_mismatch((select id13 from k_f), 'cancel', pg_temp.uid(1)) ->> 'already'), 'true', 'K16. a repeated Cancel is ok / already');
select is((public.doc201_resolve_promise_mismatch((select id13 from k_f), 'keep', pg_temp.uid(1)) ->> 'status'), 'already_resolved', 'K17. Keep after Cancel is refused');
-- refusals
select is((public.doc201_resolve_promise_mismatch((select min(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(1) and action = 'promised'), 'keep', pg_temp.uid(1)) ->> 'reason'),
          'not_a_mismatch', 'K18. an unflagged promise is not a mismatch');
select is((public.doc201_resolve_promise_mismatch((select min(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(1) and action = 'received'), 'keep', pg_temp.uid(1)) ->> 'reason'),
          'not_a_mismatch', 'K19. a receipt row is refused');
select is((public.doc201_resolve_promise_mismatch(-1, 'keep', pg_temp.uid(1)) ->> 'reason'), 'not_a_mismatch', 'K20. an unknown row is refused');
-- stale: the flagged promise of e11 (collected + promise) once the version moves
update public.employee_document_records set expiry_date = '2034-01-01' where employee_id = pg_temp.eid(11) and document_type_id = pg_temp.ta();
select is((public.doc201_resolve_promise_mismatch(pg_temp.flagged(11, 'pgtap_cr_a'), 'keep', pg_temp.uid(1)) ->> 'status'), 'stale', 'K21. a flagged promise of a version that has moved is stale');

-- ---- W. rejected / withdrawn ------------------------------------------------------------------------------------------------------
-- W1 rejected with paper received (e1 / B: also the guard-visible row for the RLS checks), W2 withdrawn with a collected mark (e21), W3 rejected with only a promise (e22)
select pg_temp.sub(30, 1, pg_temp.tb(), 'pending', '2031-01-01');
select pg_temp.mk(1, pg_temp.tb(), '2030-01-01', pg_temp.sid(30));
select pg_temp.q(pg_temp.setp(30, 9));
select pg_temp.q(pg_temp.rcvs(30, 1, 'pgtap_cr_b'));
select pg_temp.sub(31, 21, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(21, pg_temp.ta(), '2030-01-01', pg_temp.sid(31));
select pg_temp.q(pg_temp.collect_p(21, 'pgtap_cr_a', 5, pg_temp.sid(31)));
select pg_temp.sub(32, 22, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(22, pg_temp.ta(), '2030-01-01', pg_temp.sid(32));
select pg_temp.q(pg_temp.setp(32, 9));
select is((select count(*) from public.doc201_cancelled_paper(pg_temp.today()) where employee_id in (pg_temp.eid(1), pg_temp.eid(21), pg_temp.eid(22))), 0::bigint,
  'W1. nothing is listed while the renewals are pending');
update public.doc201_renewal_submissions set status = 'rejected', rejected_reason = 'typo' where id = pg_temp.sid(30);
update public.doc201_renewal_submissions set status = 'withdrawn' where id = pg_temp.sid(31);
update public.doc201_renewal_submissions set status = 'rejected', rejected_reason = 'typo' where id = pg_temp.sid(32);
select is((pg_temp.pr(1, 'pgtap_cr_b', 'pending', 0, true) ->> 'lane_state'), 'cancelled', 'W2. a rejected submission''s lane reads cancelled');
select is((pg_temp.pr(1, 'pgtap_cr_b', 'pending', 12, true) ->> 'deadline'), 'none', 'W3. ... with no deadline (even long after the promised date)');
select ok(pg_temp.pr(1, 'pgtap_cr_b', 'pending') is null, 'W4. ... and invisible unless cancelled lanes are requested');
select is((select string_agg(employee_id::text || ':' || possession, ',' order by employee_id) from public.doc201_cancelled_paper(pg_temp.today())
            where employee_id in (pg_temp.eid(1), pg_temp.eid(21), pg_temp.eid(22))),
          pg_temp.eid(1)::text || ':with_hr,' || pg_temp.eid(21)::text || ':with_supervisor',
  'W5. the paper list holds the received (with HR) and collected (with supervisor) lanes, not the promise-only one');
select is((select submission_status from public.doc201_cancelled_paper(pg_temp.today()) where employee_id = pg_temp.eid(21)), 'withdrawn', 'W6. ... naming rejected / withdrawn');
select is((select collected_by_name from public.doc201_cancelled_paper(pg_temp.today()) where employee_id = pg_temp.eid(21)), 'CR Sup D1', 'W7. ... and who holds the collected original');
select ok((select resubmission_id is null and not already_carried from public.doc201_cancelled_paper(pg_temp.today()) where employee_id = pg_temp.eid(1)), 'W8. no resubmission yet');
-- reopen restores the lane with the same promise id and date
create temp table w9 as select hard_copy_promise_id as pid, hard_copy_promised_by as due from public.doc201_renewal_submissions where id = pg_temp.sid(32);
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(32);
select ok((pg_temp.pr(22, 'pgtap_cr_a', 'pending') ->> 'lane_state') = 'active'
          and (pg_temp.pr(22, 'pgtap_cr_a', 'pending') ->> 'promise_id') = (select pid::text from w9)
          and (pg_temp.pr(22, 'pgtap_cr_a', 'pending') ->> 'due_date')::date = (select due from w9),
  'W9. reopen restores the lane: active again, the same promise_id and date');
select is((pg_temp.pr(22, 'pgtap_cr_a', 'pending', 12) ->> 'deadline'), 'overdue', 'W10. ... tracked again (overdue at once when the date has passed)');
-- the guard resubmits the same document: the list offers the new submission; carry
select pg_temp.sub(33, 1, pg_temp.tb(), 'pending', '2031-02-02');
select is((select resubmission_id from public.doc201_cancelled_paper(pg_temp.today()) where employee_id = pg_temp.eid(1)), pg_temp.sid(33), 'W11. the list names the guard''s pending resubmission');
select pg_temp.sub(34, 21, pg_temp.tb(), 'pending', '2031-02-02');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(30), pg_temp.sid(34), pg_temp.uid(1)) ->> 'status'), 'different_document', 'W12. a submission for another guard / document is refused');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(33), pg_temp.sid(33), pg_temp.uid(1)) ->> 'status'), 'invalid', 'W13. a submission cannot be carried onto itself');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(32), pg_temp.sid(33), pg_temp.uid(1)) ->> 'status'), 'old_not_cancelled', 'W14. the old submission must be rejected / withdrawn (this one was reopened)');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(30), pg_temp.sid(9), pg_temp.uid(1)) ->> 'status'), 'not_pending', 'W15. the new submission must be pending');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(30), gen_random_uuid(), pg_temp.uid(1)) ->> 'status'), 'not_found', 'W16. an unknown submission is not_found');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(30), pg_temp.sid(33), gen_random_uuid()) ->> 'reason'), 'unknown_actor', 'W17. an unknown actor is refused');
create temp table w_carry as select public.doc201_carry_to_resubmission(pg_temp.sid(30), pg_temp.sid(33), pg_temp.uid(1)) as j;
select is((select j ->> 'status' from w_carry), 'ok', 'W18. carry onto the resubmission succeeds');
select is((select (j ->> 'carried')::int + (j ->> 'materialised')::int from w_carry), 2, 'W19. ... the receipt carried and the old submission''s promise materialised');
select ok((pg_temp.pr(1, 'pgtap_cr_b', 'pending') ->> 'possession') = 'with_hr' and (pg_temp.pr(1, 'pgtap_cr_b', 'pending') ->> 'submission_id') = pg_temp.sid(33)::text,
  'W20. the new submission''s lane reads received');
select ok((select count(*) from public.doc201_hard_copy_receipts where for_submission_id = pg_temp.sid(30)) = 1
          and (select hard_copy_promise_id is not null from public.doc201_renewal_submissions where id = pg_temp.sid(30)),
  'W21. the old receipt stays bound to the old submission and its row keeps the promise (history)');
select is((select count(*) from public.doc201_cancelled_paper(pg_temp.today()) where employee_id = pg_temp.eid(1)), 0::bigint, 'W22. an already carried lane leaves the list ...');
select is((select count(*) from public.doc201_cancelled_paper(pg_temp.today(), null, true) where employee_id = pg_temp.eid(1) and already_carried), 1::bigint, 'W23. ... unless carried rows are requested');
create temp table w_tot as select pg_temp.total() as n;
select is((public.doc201_carry_to_resubmission(pg_temp.sid(30), pg_temp.sid(33), pg_temp.uid(1)) ->> 'carried')::int, 0, 'W24. a repeated carry adds nothing');
select is(pg_temp.total(), (select n from w_tot), 'W25. ... no ledger row');
-- the withdrawn collected mark (e21) carries too; then approve the resubmission: the carried rows follow to the new generation
select pg_temp.sub(35, 21, pg_temp.ta(), 'pending', '2031-02-02');
select is((public.doc201_carry_to_resubmission(pg_temp.sid(31), pg_temp.sid(35), pg_temp.uid(1)) ->> 'status'), 'ok', 'W26. a withdrawn collected mark carries onto the resubmission');
select is((pg_temp.pr(21, 'pgtap_cr_a', 'pending') ->> 'possession'), 'with_supervisor', 'W27. ... still with the supervisor');
select pg_temp.approve(35, 21, pg_temp.ta(), '2031-02-02', '2030-01-01');
select is((pg_temp.pr(21, 'pgtap_cr_a', 'current') ->> 'possession'), 'with_supervisor', 'W28. ... and after approval on the new version');
select is(pg_temp.nrows(21, 'pgtap_cr_a', 'for_generation = ' || quote_literal(pg_temp.gen(21, pg_temp.ta())) || ' and promise_kind = ' || quote_literal('collected')), 1::bigint,
  'W29. exactly one collected row reaches the new generation (carried twice, never duplicated)');
select is((select count(*) from public.doc201_cancelled_paper(pg_temp.today()) where employee_id = pg_temp.eid(21)), 0::bigint, 'W30. ... and the withdrawn lane is off the list');

-- ---- R. RLS under REAL roles ----------------------------------------------------------------------------------------------------------
-- one more rejected lane with paper, for guard 2 (user 11), so a guard-scoped list has something it must NOT show
select pg_temp.sub(36, 2, pg_temp.tb(), 'pending', '2031-01-01');
select pg_temp.mk(2, pg_temp.tb(), '2030-01-01', pg_temp.sid(36));
select pg_temp.q(pg_temp.rcvs(36, 2, 'pgtap_cr_b'));
update public.doc201_renewal_submissions set status = 'withdrawn' where id = pg_temp.sid(36);
-- and a flagged promise nobody has resolved yet (already_current, later current expiry)
select pg_temp.sub(37, 23, pg_temp.ta(), 'pending', '2031-01-01');
select pg_temp.mk(23, pg_temp.ta(), '2033-03-03', pg_temp.sid(37));
select pg_temp.q(pg_temp.setp(37, 7));
select pg_temp.q(public.doc201_close_submission_already_current(pg_temp.sid(37), pg_temp.uid(1), '2031-01-01', '2033-03-03'));

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23b00-0000-4000-b000-00000000000a","role":"authenticated"}', true);   -- guard e1 (user 10)
select is((select count(*) from public.doc201_cancelled_paper(current_date, null, true) where employee_id <> 'd0c23b00-0000-4000-9000-000000000001'), 0::bigint,
  'R1. a guard''s paper list holds only their own lanes');
select ok((select count(*) from public.doc201_cancelled_paper(current_date, null, true) where employee_id = 'd0c23b00-0000-4000-9000-000000000001') >= 1,
  'R2. ... and their own lane is there');
select is((select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where promise_version_check is not null
             and employee_id <> 'd0c23b00-0000-4000-9000-000000000001'), 0::bigint, 'R3. a guard sees no other guard''s flagged promise');
select throws_ok($$ select public.doc201_carry_to_resubmission('d0c23b00-0000-4000-a000-000000000030', 'd0c23b00-0000-4000-a000-000000000033', 'd0c23b00-0000-4000-b000-00000000000a') $$,
  '42501', null, 'R4. a signed-in guard cannot carry');
select throws_ok($$ select public.doc201_resolve_promise_mismatch(1, 'keep', 'd0c23b00-0000-4000-b000-00000000000a') $$, '42501', null, 'R5. ... nor resolve a mismatch');
select throws_ok($$ select public.doc201_close_submission_already_current('d0c23b00-0000-4000-a000-000000000030', 'd0c23b00-0000-4000-b000-00000000000a', null, null) $$,
  '42501', null, 'R6. ... nor close a submission');
select throws_ok($$ select public.doc201_carry_rows('d0c23b00-0000-4000-a000-000000000030', gen_random_uuid(), null, false) $$, '42501', null, 'R7. ... nor call the internal helper');
select set_config('request.jwt.claims', '{"sub":"d0c23b00-0000-4000-b000-000000000002","role":"authenticated"}', true);   -- supervisor
select ok((select count(*) from public.doc201_cancelled_paper(current_date, null, true) where employee_id in
            ('d0c23b00-0000-4000-9000-000000000001', 'd0c23b00-0000-4000-9000-000000000002', 'd0c23b00-0000-4000-9000-000000000015')) >= 2,
  'R8. a supervisor sees every guard''s rejected / withdrawn paper');
select set_config('request.jwt.claims', '{"sub":"d0c23b00-0000-4000-b000-000000000001","role":"authenticated"}', true);   -- HR
select ok((select count(*) from public.doc201_copy_status(current_date, null, null, 'promised', null, 1000, 0) where promise_version_check = 'mismatch') >= 1,
  'R9. HR sees the flagged promises that still wait for Keep / Cancel');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_cancelled_paper(current_date) $$, '42501', null, 'R10. anon cannot read the paper list');
reset role;

select * from finish();
rollback;
