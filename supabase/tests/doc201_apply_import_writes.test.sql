-- Proof for doc201_apply_import_writes / doc201_prune_abandoned_previews (migration 20261031090000_doc201_apply_import_writes.sql).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: the 201 import commit writes a chunk of record writes, licence writes and their history events in ONE
-- transaction, fenced on the batch claim, so "the write landed" <=> "its event exists" (no crash plus admin edit can separate them).
--
-- Employees are numbered: pg_temp.eid(n). Document types: TA / TB / TC are record types, TL is the LESC type.
-- Batches are fixed UUIDs b001.. with their own claim stamp. Sections:
--   1  grants + definition        2  the fence (both errors, nothing written)      3  every outcome + idempotent replay
--   4  atomicity (bad event kind) 5  crash -> admin edit -> Finish                 6  the owner's scale case (1,400 writes, 7 calls)
--   7  confirmation-only call     8  prune (event cap, locks, lease)               9  timing notices
begin;
create extension if not exists pgtap with schema extensions;
select plan(105);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20200-0000-4000-8000-0000000000a1', 'pgtap-aiw-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20200-0000-4000-8000-0000000000d1', 'pgTAP AIW Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20200-0000-4000-8000-000000000001', 'pgTAP AIW D1', 'NCR', 'Pgtap City', 'd0c20200-0000-4000-8000-0000000000d1', '2025-01-01');
-- open types, like every type renewed today (a new type is HR-only unless said otherwise)
insert into public.document_types (id, key, label, hr_only) values
  ('d0c20200-0000-4000-8000-00000000a001', 'pgtap_aiw_a', 'pgTAP AIW A', false),
  ('d0c20200-0000-4000-8000-00000000a002', 'pgtap_aiw_b', 'pgTAP AIW B', false),
  ('d0c20200-0000-4000-8000-00000000a003', 'pgtap_aiw_lesc', 'pgTAP AIW LESC', false),
  ('d0c20200-0000-4000-8000-00000000a004', 'pgtap_aiw_c', 'pgTAP AIW C', false);

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20200-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.bid(n int) returns uuid language sql immutable as
  $$ select ('d0c20200-0000-4000-8000-00000000b' || lpad(to_hex(n), 3, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c20200-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c20200-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tl() returns uuid language sql immutable as $$ select 'd0c20200-0000-4000-8000-00000000a003'::uuid $$;
create function pg_temp.tc() returns uuid language sql immutable as $$ select 'd0c20200-0000-4000-8000-00000000a004'::uuid $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c20200-0000-4000-8000-0000000000a1'::uuid $$;

-- Employees 1..20 (the small scenarios) and 1001..2400 (the scale case); no licence unless a scenario sets one.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20200-0000-4000-8000-000000000001'::uuid, 'pgtap', 'aiw-' || n
  from generate_series(1, 20) n
union all
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20200-0000-4000-8000-000000000001'::uuid, 'pgtap', 'aiw-' || n
  from generate_series(1001, 2400) n;

-- Batches: b001..b007 are claimed previews with a staged plan (claim stamp 2026-10-30 10:00 UTC); b101.. are the prune fixtures.
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at)
select pg_temp.bid(n), 'preview', '{}'::jsonb, '2026-10-30 10:00:00+00' from generate_series(1, 9) n;

-- A call's payload. Writes carry their plan fields; prevExpiry is present only when has_prev (a legacy plan has no key).
create function pg_temp.w(emp int, typ uuid, op text, expiry date, prev date, has_prev boolean, kind text default 'renewed')
returns jsonb language sql as $$
  select jsonb_build_object('employeeId', pg_temp.eid(emp), 'documentTypeId', typ, 'expiry', expiry, 'op', op,
                            'remindedThresholds', jsonb_build_array(7))
         || case when has_prev then jsonb_build_object('prevExpiry', prev) else '{}'::jsonb end
         || case when kind is not null then jsonb_build_object('event', jsonb_build_object('kind', kind, 'oldExpiry', prev, 'newExpiry', expiry)) else '{}'::jsonb end
$$;
create function pg_temp.pl(batch uuid, claimed timestamptz, recs jsonb default '[]', lics jsonb default '[]',
                           evs jsonb default '[]', conf jsonb default '[]') returns jsonb language sql as $$
  select jsonb_build_object('batchId', batch, 'claimedAt', claimed, 'userId', pg_temp.usr(), 'lescTypeId', pg_temp.tl(),
                            'recordWrites', recs, 'licenseWrites', lics, 'events', evs, 'confirmSubmissionIds', conf)
$$;
-- employees a..b, all conditional updates 2026-01-01 -> 2026-06-01 on TA
create function pg_temp.upd_range(a int, b int, kind text default 'renewed') returns jsonb language sql as $$
  select coalesce(jsonb_agg(pg_temp.w(n, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', true, kind) order by n), '[]'::jsonb)
    from generate_series(a, b) n
$$;
-- Records every call's result and its wall time, so a test can read both.
create table pg_temp.res (name text primary key, j jsonb, ms numeric);
create function pg_temp.run(nm text, p jsonb) returns jsonb language plpgsql as $$
declare t0 timestamptz := clock_timestamp(); r jsonb;
begin
  r := public.doc201_apply_import_writes(p);
  insert into pg_temp.res values (nm, r, round(extract(epoch from clock_timestamp() - t0) * 1000, 1));
  return r;
end $$;
create function pg_temp.j(nm text) returns jsonb language sql as $$ select j from pg_temp.res where name = nm $$;
create function pg_temp.ev(batch uuid, emp int, typ uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where batch_id = batch and employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.evn(batch uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where batch_id = batch $$;
create function pg_temp.exp(emp int, typ uuid) returns date language sql as
  $$ select expiry_date from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.dups(batch uuid) returns bigint language sql as
  $$ select count(*) from (select 1 from public.employee_document_events where batch_id = batch
                            group by employee_id, document_type_id having count(*) > 1) d $$;

-- ---- 1. grants + definition --------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE'), '1a. anon cannot execute the apply function');
select ok(not has_function_privilege('authenticated', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE'), '1b. authenticated cannot execute the apply function');
select ok(has_function_privilege('service_role', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE'), '1c. service_role can execute the apply function');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure and a.grantee = 0),
          '1d. PUBLIC has no EXECUTE on the apply function');
-- the reject/withdraw cleanup (#2621 R1-B2): service_role only, definer with a pinned search_path
select ok(not has_function_privilege('anon', 'public.doc201_clear_renewal_marker(uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_clear_renewal_marker(uuid)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                           where p.oid = 'public.doc201_clear_renewal_marker(uuid)'::regprocedure and a.grantee = 0),
          '1j. anon, authenticated and PUBLIC cannot execute the renewal marker cleanup');
select ok(has_function_privilege('service_role', 'public.doc201_clear_renewal_marker(uuid)', 'EXECUTE'),
          '1k. service_role can execute the renewal marker cleanup');
select ok((select prosecdef and proconfig = array['search_path=public'] from pg_proc where oid = 'public.doc201_clear_renewal_marker(uuid)'::regprocedure),
          '1l. the renewal marker cleanup is SECURITY DEFINER with search_path = public');
select ok(not has_function_privilege('anon', 'public.doc201_prune_abandoned_previews(uuid, timestamptz)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_prune_abandoned_previews(uuid, timestamptz)', 'EXECUTE'),
          '1e. anon and authenticated cannot execute the prune function');
select ok(has_function_privilege('service_role', 'public.doc201_prune_abandoned_previews(uuid, timestamptz)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                           where p.oid = 'public.doc201_prune_abandoned_previews(uuid, timestamptz)'::regprocedure and a.grantee = 0),
          '1f. only service_role executes the prune function (PUBLIC has none)');
select ok((select prosecdef and proconfig @> array['search_path=public'] and proconfig @> array['statement_timeout=120s']
             from pg_proc where oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure),
          '1g. the apply function is SECURITY DEFINER with a pinned search_path and statement_timeout');
select ok((select prosecdef and proconfig @> array['search_path=public']
             from pg_proc where oid = 'public.doc201_prune_abandoned_previews(uuid, timestamptz)'::regprocedure),
          '1h. the prune function is SECURITY DEFINER with a pinned search_path');
set local role anon;
select throws_ok($$ select public.doc201_apply_import_writes('{}'::jsonb) $$, '42501', null, '1i. anon is refused at the door');
reset role;
set local role authenticated;
select throws_ok($$ select public.doc201_prune_abandoned_previews(null, now()) $$, '42501', null, '1j. authenticated is refused the prune');
reset role;

-- ---- 2. the fence: both errors, nothing written -----------------------------------------------------------------------
insert into public.employee_document_records (employee_id, document_type_id, expiry_date)
values (pg_temp.eid(1), pg_temp.ta(), '2026-01-01');
update public.doc201_import_batches set commit_plan = null, commit_started_at = null where id = pg_temp.bid(7);          -- Discard
update public.doc201_import_batches set status = 'committed', commit_plan = null where id = pg_temp.bid(8);               -- committed
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
                        pg_temp.pl(pg_temp.bid(1), '2026-10-30 10:00:01+00', pg_temp.upd_range(1, 1))),
                 'P0001', 'doc201_claim_lost', '2a. a different claim stamp is doc201_claim_lost');
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
                        pg_temp.pl(pg_temp.bid(7), '2026-10-30 10:00:00+00', pg_temp.upd_range(1, 1))),
                 'P0001', 'doc201_claim_lost', '2b. a discarded batch (plan and claim cleared) is doc201_claim_lost');
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
                        pg_temp.pl(pg_temp.bid(8), '2026-10-30 10:00:00+00', pg_temp.upd_range(1, 1))),
                 'P0001', 'doc201_batch_committed', '2c. a committed batch is doc201_batch_committed');
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
                        pg_temp.pl('d0c20200-0000-4000-8000-00000000bfff', '2026-10-30 10:00:00+00', pg_temp.upd_range(1, 1))),
                 'P0001', 'doc201_claim_lost', '2d. an unknown batch is doc201_claim_lost');
select is(pg_temp.exp(1, pg_temp.ta()), '2026-01-01'::date, '2e. none of the refused calls wrote the record');
select is((select count(*) from public.employee_document_events where batch_id in (pg_temp.bid(1), pg_temp.bid(7), pg_temp.bid(8))), 0::bigint,
          '2f. ...or any event');
-- A call whose claim is null (bad input) cannot match a claim either.
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
                        pg_temp.pl(pg_temp.bid(1), null, pg_temp.upd_range(1, 1))),
                 'P0001', 'doc201_claim_lost', '2g. a missing claim stamp never matches');
delete from public.employee_document_records where employee_id = pg_temp.eid(1);

-- ---- 3. every outcome, then the same call again -----------------------------------------------------------------------
-- Record types TA. Starting rows (privileged):
--   e2 2026-01-01 (conditional update -> applied)      e3 2026-06-01 (holds the target -> already, restamped)
--   e4 2026-03-03 (holds neither -> skipped)           e5 no row, conditional update -> skipped
--   e6 no row, LEGACY update (no prevExpiry key) -> missing, event still written
--   e7 2026-02-02, LEGACY update -> applied            e8 insert, no row -> applied
--   e9 insert, row holds the target -> already (writes nothing)       e10 insert, row holds another value -> skipped
--   e11 expiry NULL, prevExpiry present-null update -> applied
-- Licences (employees.license_expiry_date, event type = lescTypeId): e12 2026-01-01 -> applied, e13 holds another -> skipped,
--   e14 holds the target -> already, e15 LEGACY (no prevExpiry) -> applied.  Unbound event: e16 newly_expired, and one for e2 (already bound).
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, reminded_thresholds, updated_by) values
  (pg_temp.eid(2), pg_temp.ta(), '2026-01-01', '{}', null),
  (pg_temp.eid(3), pg_temp.ta(), '2026-06-01', '{}', null),
  (pg_temp.eid(4), pg_temp.ta(), '2026-03-03', '{}', null),
  (pg_temp.eid(7), pg_temp.ta(), '2026-02-02', '{}', null),
  (pg_temp.eid(9), pg_temp.ta(), '2026-06-01', '{}', null),
  (pg_temp.eid(10), pg_temp.ta(), '2026-03-03', '{}', null),
  (pg_temp.eid(11), pg_temp.ta(), null, '{}', null);
update public.employees set license_expiry_date = '2026-01-01' where id = pg_temp.eid(12);
update public.employees set license_expiry_date = '2026-03-03' where id = pg_temp.eid(13);
update public.employees set license_expiry_date = '2026-07-01' where id = pg_temp.eid(14);

create function pg_temp.lic(emp int, expiry date, prev date, has_prev boolean) returns jsonb language sql as $$
  select jsonb_build_object('employeeId', pg_temp.eid(emp), 'expiry', expiry,
                            'event', jsonb_build_object('kind', 'renewed', 'oldExpiry', prev, 'newExpiry', expiry))
         || case when has_prev then jsonb_build_object('prevExpiry', prev) else '{}'::jsonb end
$$;
create function pg_temp.p3() returns jsonb language sql as $$
  select pg_temp.pl(pg_temp.bid(2), '2026-10-30 10:00:00+00',
    jsonb_build_array(
      pg_temp.w(2, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', true),
      pg_temp.w(3, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', true),
      pg_temp.w(4, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', true),
      pg_temp.w(5, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', true),
      pg_temp.w(6, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', false),
      pg_temp.w(7, pg_temp.ta(), 'update', '2026-06-01', '2026-02-02', false),
      pg_temp.w(8, pg_temp.ta(), 'insert', '2026-06-01', null, false, 'new_record'),
      pg_temp.w(9, pg_temp.ta(), 'insert', '2026-06-01', null, false, 'new_record'),
      pg_temp.w(10, pg_temp.ta(), 'insert', '2026-06-01', null, false, 'new_record'),
      pg_temp.w(11, pg_temp.ta(), 'update', '2026-06-01', null, true)),
    jsonb_build_array(
      pg_temp.lic(12, '2026-07-01', '2026-01-01', true),
      pg_temp.lic(13, '2026-07-01', '2026-01-01', true),
      pg_temp.lic(14, '2026-07-01', '2026-01-01', true),
      pg_temp.lic(15, '2026-07-01', '2026-01-01', false)),
    jsonb_build_array(
      jsonb_build_object('employeeId', pg_temp.eid(16), 'documentTypeId', pg_temp.ta(), 'kind', 'newly_expired', 'oldExpiry', '2026-05-05', 'newExpiry', '2026-05-05'),
      jsonb_build_object('employeeId', pg_temp.eid(2), 'documentTypeId', pg_temp.ta(), 'kind', 'newly_expired', 'oldExpiry', '2026-05-05', 'newExpiry', '2026-05-05')))
$$;
select lives_ok($$ select pg_temp.run('c3', pg_temp.p3()) $$, '3a. the mixed call succeeds');
select is(pg_temp.j('c3'), '{"applied":6,"already":3,"skipped":4,"missing":1,"eventsInserted":11,"confirmed":0,"markersSkipped":0,"confirmedIds":[],"skippedMarkerIds":[],"fenceSkipped":0}'::jsonb,
          '3b. counts: applied (e2 e7 e8 e11 + licences e12 e15), already (e3 e9 e14), skipped (e4 e5 e10 e13), missing (e6), 11 events');
select is(pg_temp.exp(2, pg_temp.ta()), '2026-06-01'::date, '3c. conditional update applied (row held the old value)');
select is(pg_temp.exp(4, pg_temp.ta()), '2026-03-03'::date, '3d. conditional update skipped (row held neither value): left as it is');
select ok(pg_temp.exp(5, pg_temp.ta()) is null and not exists (select 1 from public.employee_document_records where employee_id = pg_temp.eid(5)),
          '3e. conditional update with no row: skipped, no row created');
select ok(pg_temp.exp(6, pg_temp.ta()) is null and not exists (select 1 from public.employee_document_records where employee_id = pg_temp.eid(6)),
          '3f. legacy update with no row: missing, no row created');
select is(pg_temp.exp(7, pg_temp.ta()), '2026-06-01'::date, '3g. legacy update is unconditional');
select is(pg_temp.exp(8, pg_temp.ta()), '2026-06-01'::date, '3h. insert with no row: created');
select ok((select created_by = pg_temp.usr() and updated_by = pg_temp.usr() and reminded_thresholds = '{7}'
             from public.employee_document_records where employee_id = pg_temp.eid(8)), '3i. ...stamped with the user and the plan''s reminded_thresholds');
select ok((select expiry_date = '2026-06-01' and reminded_thresholds = '{}' and updated_by is null
             from public.employee_document_records where employee_id = pg_temp.eid(9)),
          '3j. insert where the row already holds the target: already, nothing rewritten');
select is(pg_temp.exp(10, pg_temp.ta()), '2026-03-03'::date, '3k. insert where the row holds another value: skipped, left as it is');
select is(pg_temp.exp(11, pg_temp.ta()), '2026-06-01'::date, '3l. prevExpiry present-null matches a row with no expiry');
select ok((select expiry_date = '2026-06-01' and reminded_thresholds = '{7}' and updated_by = pg_temp.usr()
             from public.employee_document_records where employee_id = pg_temp.eid(3)),
          '3m. update where the row already holds the target (already): the patch is re-applied (restamped), like the old filter');
select is((select license_expiry_date from public.employees where id = pg_temp.eid(12)), '2026-07-01'::date, '3n. licence applied');
select is((select license_expiry_date from public.employees where id = pg_temp.eid(13)), '2026-03-03'::date, '3o. licence skipped: left as it is');
select is((select license_expiry_date from public.employees where id = pg_temp.eid(15)), '2026-07-01'::date, '3p. legacy licence write is unconditional');
select is(pg_temp.evn(pg_temp.bid(2)), 11::bigint, '3q. 11 events stored for the batch');
select ok(pg_temp.ev(pg_temp.bid(2), 4, pg_temp.ta()) = 0 and pg_temp.ev(pg_temp.bid(2), 5, pg_temp.ta()) = 0
          and pg_temp.ev(pg_temp.bid(2), 10, pg_temp.ta()) = 0 and pg_temp.ev(pg_temp.bid(2), 13, pg_temp.tl()) = 0,
          '3r. a skipped write gets NO event (records e4 e5 e10, licence e13)');
select ok(pg_temp.ev(pg_temp.bid(2), 6, pg_temp.ta()) = 1 and pg_temp.ev(pg_temp.bid(2), 3, pg_temp.ta()) = 1
          and pg_temp.ev(pg_temp.bid(2), 9, pg_temp.ta()) = 1 and pg_temp.ev(pg_temp.bid(2), 14, pg_temp.tl()) = 1,
          '3s. already rows get their event, and a legacy update writes its event even when no row matched (e6)');
select ok(pg_temp.ev(pg_temp.bid(2), 12, pg_temp.tl()) = 1 and pg_temp.ev(pg_temp.bid(2), 15, pg_temp.tl()) = 1,
          '3t. licence events are stored under the LESC type');
select ok(pg_temp.ev(pg_temp.bid(2), 16, pg_temp.ta()) = 1 and pg_temp.ev(pg_temp.bid(2), 2, pg_temp.ta()) = 1,
          '3u. an unbound event is stored once, and not again for a key whose write already carries one (e2)');
-- the same call again: every key already holds its target
select lives_ok($$ select pg_temp.run('c3b', pg_temp.p3()) $$, '3v. the identical call replays cleanly');
select is(pg_temp.j('c3b'), '{"applied":2,"already":7,"skipped":4,"missing":1,"eventsInserted":0,"confirmed":0,"markersSkipped":0,"confirmedIds":[],"skippedMarkerIds":[],"fenceSkipped":0}'::jsonb,
          '3w. replay: nothing new is "applied" except the two unconditional legacy writes, no event inserted');
select ok(pg_temp.evn(pg_temp.bid(2)) = 11 and pg_temp.dups(pg_temp.bid(2)) = 0, '3x. replay left exactly the same 11 events and no duplicate');

-- ---- 4. atomicity: a bad event kind rolls the same call's record writes back ------------------------------------------
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values
  (pg_temp.eid(1), pg_temp.ta(), '2026-01-01');
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
    pg_temp.pl(pg_temp.bid(3), '2026-10-30 10:00:00+00', jsonb_build_array(
      pg_temp.w(1, pg_temp.ta(), 'update', '2026-06-01', '2026-01-01', true),
      pg_temp.w(17, pg_temp.ta(), 'insert', '2026-06-01', null, false, 'new_record'),
      pg_temp.w(18, pg_temp.ta(), 'insert', '2026-06-01', null, false, 'bogus_kind')))),
  '23514', null, '4a. an event the table refuses fails the call');
select is(pg_temp.exp(1, pg_temp.ta()), '2026-01-01'::date, '4b. ...and the conditional update in that call is NOT visible');
select ok(not exists (select 1 from public.employee_document_records where employee_id in (pg_temp.eid(17), pg_temp.eid(18))),
          '4c. ...nor the inserts: a record write never survives without its event');
select is(pg_temp.evn(pg_temp.bid(3)), 0::bigint, '4d. ...and no event was stored');

-- ---- 5. crash -> admin edit -> Finish ---------------------------------------------------------------------------------
-- Six conditional updates on TB in two chunks of three. Call 1 commits; call 2 carries a bad event kind (the attempt dies between
-- the record writes and the events), so its writes are ABSENT. Then an admin edits one key from each chunk. Finish replays both
-- chunks (corrected): the chunk-1 edit keeps its one event, the chunk-2 edit gets none, everything else lands with one event.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date)
select pg_temp.eid(n), pg_temp.tb(), '2026-01-01' from generate_series(1, 6) n;
create function pg_temp.upd_tb(a int, b int, bad_for int default null) returns jsonb language sql as $$
  select jsonb_agg(pg_temp.w(n, pg_temp.tb(), 'update', '2026-06-01', '2026-01-01', true, case when n = bad_for then 'bogus_kind' else 'renewed' end) order by n)
    from generate_series(a, b) n
$$;
select lives_ok(format($f$ select pg_temp.run('c5a', %L::jsonb) $f$, pg_temp.pl(pg_temp.bid(4), '2026-10-30 10:00:00+00', pg_temp.upd_tb(1, 3))),
                '5a. chunk 1 commits');
select throws_ok(format($f$ select pg_temp.run('c5b', %L::jsonb) $f$, pg_temp.pl(pg_temp.bid(4), '2026-10-30 10:00:00+00', pg_temp.upd_tb(4, 6, 6))),
                 '23514', null, '5b. chunk 2 dies on its bad event');
select ok(pg_temp.exp(4, pg_temp.tb()) = '2026-01-01' and pg_temp.exp(5, pg_temp.tb()) = '2026-01-01' and pg_temp.exp(6, pg_temp.tb()) = '2026-01-01',
          '5c. ...and chunk 2''s record writes are ABSENT (checked before any admin edit)');
select is(pg_temp.evn(pg_temp.bid(4)), 3::bigint, '5d. only chunk 1''s three events exist');
update public.employee_document_records set expiry_date = '2026-09-09' where employee_id = pg_temp.eid(1) and document_type_id = pg_temp.tb();   -- chunk 1 key
update public.employee_document_records set expiry_date = '2026-09-09' where employee_id = pg_temp.eid(4) and document_type_id = pg_temp.tb();   -- chunk 2 key
select lives_ok(format($f$ select pg_temp.run('c5c', %L::jsonb) $f$, pg_temp.pl(pg_temp.bid(4), '2026-10-30 10:00:00+00', pg_temp.upd_tb(1, 3))),
                '5e. Finish replays chunk 1');
select lives_ok(format($f$ select pg_temp.run('c5d', %L::jsonb) $f$, pg_temp.pl(pg_temp.bid(4), '2026-10-30 10:00:00+00', pg_temp.upd_tb(4, 6))),
                '5f. Finish replays chunk 2 (corrected)');
select is(pg_temp.j('c5c'), '{"applied":0,"already":2,"skipped":1,"missing":0,"eventsInserted":0,"confirmed":0,"markersSkipped":0,"confirmedIds":[],"skippedMarkerIds":[],"fenceSkipped":0}'::jsonb,
          '5g. chunk 1 replay: the edited key is skipped, the other two are already');
select is(pg_temp.j('c5d'), '{"applied":2,"already":0,"skipped":1,"missing":0,"eventsInserted":2,"confirmed":0,"markersSkipped":0,"confirmedIds":[],"skippedMarkerIds":[],"fenceSkipped":0}'::jsonb,
          '5h. chunk 2 replay: the edited key is skipped, the other two land with their events');
select ok(pg_temp.ev(pg_temp.bid(4), 1, pg_temp.tb()) = 1, '5i. the chunk-1 edited key KEEPS its one event (its write landed before the edit)');
select ok(pg_temp.ev(pg_temp.bid(4), 4, pg_temp.tb()) = 0, '5j. the chunk-2 edited key has NO event (the import never changed it)');
select ok(pg_temp.ev(pg_temp.bid(4), 2, pg_temp.tb()) = 1 and pg_temp.ev(pg_temp.bid(4), 3, pg_temp.tb()) = 1
          and pg_temp.ev(pg_temp.bid(4), 5, pg_temp.tb()) = 1 and pg_temp.ev(pg_temp.bid(4), 6, pg_temp.tb()) = 1,
          '5k. every other key has exactly one event');
select ok(pg_temp.evn(pg_temp.bid(4)) = 5 and pg_temp.dups(pg_temp.bid(4)) = 0, '5l. five events in total, no duplicates');
select ok(pg_temp.exp(1, pg_temp.tb()) = '2026-09-09' and pg_temp.exp(4, pg_temp.tb()) = '2026-09-09',
          '5m. the admin edits were not overwritten');

-- ---- 6. the owner's scale case: 1,400 writes in 7 calls of 200 -----------------------------------------------------------
-- Employees 1001..2400 on TA at 2026-01-01. Calls 1-6 (employees 1001..2200) commit = 1,200 stored events (> 1,000), then the attempt
-- dies before call 7. An admin edits a stored key BEYOND position 1,000 (employee 2100, position 1,100) and a never-applied key
-- (employee 2300, position 1,300). Finish replays all 7 calls: the stored key keeps exactly its one event, the never-applied edited
-- key has none, every other key exactly one: 1,399 events.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date)
select pg_temp.eid(n), pg_temp.ta(), '2026-01-01' from generate_series(1001, 2400) n;
select lives_ok(format($f$ select pg_temp.run('c6_' || %s, pg_temp.pl(pg_temp.bid(5), '2026-10-30 10:00:00+00', pg_temp.upd_range(%s, %s))) $f$,
                       g, 1001 + (g - 1) * 200, 1000 + g * 200), '6a. call ' || g || ' of 6 commits')
  from generate_series(1, 6) g;
select is(pg_temp.evn(pg_temp.bid(5)), 1200::bigint, '6b. 1,200 events are stored for the batch before the crash');
select ok((select bool_and((j->>'applied')::int = 200 and (j->>'eventsInserted')::int = 200) from pg_temp.res where name like 'c6\_%'), '6c. each call applied 200 and stored 200');
update public.employee_document_records set expiry_date = '2026-09-09' where employee_id = pg_temp.eid(2100) and document_type_id = pg_temp.ta();
update public.employee_document_records set expiry_date = '2026-09-09' where employee_id = pg_temp.eid(2300) and document_type_id = pg_temp.ta();
select lives_ok(format($f$ select pg_temp.run('c6f_' || %s, pg_temp.pl(pg_temp.bid(5), '2026-10-30 10:00:00+00', pg_temp.upd_range(%s, %s))) $f$,
                       g, 1001 + (g - 1) * 200, 1000 + g * 200), '6d. Finish replays call ' || g || ' of 7')
  from generate_series(1, 7) g;
select is(pg_temp.ev(pg_temp.bid(5), 2100, pg_temp.ta()), 1::bigint, '6e. the edited key stored beyond position 1,000 keeps exactly its one event');
select is(pg_temp.ev(pg_temp.bid(5), 2300, pg_temp.ta()), 0::bigint, '6f. the edited key that was never applied has no event');
select is(pg_temp.evn(pg_temp.bid(5)), 1399::bigint, '6g. 1,399 events in total');
select is(pg_temp.dups(pg_temp.bid(5)), 0::bigint, '6h. no key has a duplicate event');
select is((select count(*) from public.employee_document_events where batch_id = pg_temp.bid(5) and kind = 'renewed' and new_expiry = '2026-06-01'), 1399::bigint,
          '6i. every stored event is the plan''s renewal');
select is((select count(*) from public.employee_document_records where document_type_id = pg_temp.ta() and employee_id between pg_temp.eid(1001) and pg_temp.eid(2400)
             and expiry_date = '2026-06-01'), 1398::bigint, '6j. 1,398 records hold the target (the two edited ones keep the admin''s date)');
select is((select sum((j->>'skipped')::int) from pg_temp.res where name like 'c6f\_%'), 2::bigint, '6k. the replay skipped exactly the two edited keys');

-- ---- 7. confirmation-only calls (HR's file confirmed pending renewals) ------------------------------------------------
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
select ('d0c20200-0000-4000-8000-00000000c' || lpad(to_hex(n), 3, '0'))::uuid, pg_temp.eid(n), pg_temp.tc(), 'pending', '2026-08-08', 'pgtap/c7-' || n || '.pdf', pg_temp.usr()
  from generate_series(1, 3) n;
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
values ('d0c20200-0000-4000-8000-00000000c0f0', pg_temp.eid(4), pg_temp.tc(), 'approved', '2026-08-08', 'pgtap/c7-approved.pdf', pg_temp.usr());
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id)
select pg_temp.eid(n), pg_temp.tc(), '2026-01-01', ('d0c20200-0000-4000-8000-00000000c' || lpad(to_hex(n), 3, '0'))::uuid from generate_series(1, 3) n;
select lives_ok(format($f$ select pg_temp.run('c7', %L::jsonb) $f$,
    pg_temp.pl(pg_temp.bid(6), '2026-10-30 10:00:00+00', '[]', '[]', '[]',
               jsonb_build_array('d0c20200-0000-4000-8000-00000000c001', 'd0c20200-0000-4000-8000-00000000c002', 'd0c20200-0000-4000-8000-00000000c0f0'))),
  '7a. a call with only confirmSubmissionIds succeeds');
select is(pg_temp.j('c7'), '{"applied":0,"already":0,"skipped":0,"missing":0,"eventsInserted":0,"confirmed":2,"markersSkipped":0,"confirmedIds":["d0c20200-0000-4000-8000-00000000c001","d0c20200-0000-4000-8000-00000000c002"],"skippedMarkerIds":[],"fenceSkipped":0}'::jsonb,
          '7b. two pending submissions confirmed (and listed in confirmedIds); the already-approved one is not touched, nor listed');
select ok((select count(*) from public.doc201_renewal_submissions where status = 'confirmed_by_import') = 2
          and (select status from public.doc201_renewal_submissions where id = 'd0c20200-0000-4000-8000-00000000c0f0') = 'approved'
          and (select status from public.doc201_renewal_submissions where id = 'd0c20200-0000-4000-8000-00000000c003') = 'pending',
          '7c. only the pending ones in the list were closed');
select ok((select decided_at is not null from public.doc201_renewal_submissions where id = 'd0c20200-0000-4000-8000-00000000c001'),
          '7d. ...and stamped decided_at');
select ok((select pending_renewal_id is null from public.employee_document_records where employee_id = pg_temp.eid(1) and document_type_id = pg_temp.tc())
          and (select pending_renewal_id is null from public.employee_document_records where employee_id = pg_temp.eid(2) and document_type_id = pg_temp.tc())
          and (select pending_renewal_id is not null from public.employee_document_records where employee_id = pg_temp.eid(3) and document_type_id = pg_temp.tc()),
          '7e. the markers of the confirmed submissions were cleared, and only those');
select is((select (j->>'confirmed')::int from pg_temp.res where name = 'c7'), 2, '7f. (counts echo)');
select is((select (j->>'markersSkipped')::int from pg_temp.res where name = 'c7'), 0, '7f2. no marker was skipped on the plain path (markersSkipped = 0)');
select lives_ok(format($f$ select pg_temp.run('c7b', %L::jsonb) $f$,
    pg_temp.pl(pg_temp.bid(6), '2026-10-30 10:00:00+00', '[]', '[]', '[]',
               jsonb_build_array('d0c20200-0000-4000-8000-00000000c001', 'd0c20200-0000-4000-8000-00000000c002'))),
  '7g. replaying the confirmation is a no-op');
select is((pg_temp.j('c7b')->>'confirmed')::int, 0, '7h. ...it confirms nothing new');
select is(pg_temp.j('c7b')->'confirmedIds', '["d0c20200-0000-4000-8000-00000000c001","d0c20200-0000-4000-8000-00000000c002"]'::jsonb,
          '7h2. ...and still reports them as confirmedIds (the list the caller''s marker replay is scoped to)');
select throws_ok(format($f$ select public.doc201_apply_import_writes(%L::jsonb) $f$,
    pg_temp.pl(pg_temp.bid(7), '2026-10-30 10:00:00+00', '[]', '[]', '[]', jsonb_build_array('d0c20200-0000-4000-8000-00000000c003'))),
  'P0001', 'doc201_claim_lost', '7i. a confirmation-only call on a discarded batch is doc201_claim_lost');
select is((select status from public.doc201_renewal_submissions where id = 'd0c20200-0000-4000-8000-00000000c003'), 'pending',
          '7j. ...and confirmed nothing');

-- ---- 8. prune ----------------------------------------------------------------------------------------------------------
-- Candidates are all older than the 7-day cutoff unless stated. Clear every other preview first so the count is ours alone.
delete from public.doc201_import_batches where status = 'preview';
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at, created_at) values
  ('d0c20200-0000-4000-8000-00000000d001', 'preview', null, null, now() - interval '30 days'),                         -- deletable
  ('d0c20200-0000-4000-8000-00000000d002', 'preview', null, null, now() - interval '30 days'),                         -- 1,001 events -> kept
  ('d0c20200-0000-4000-8000-00000000d003', 'preview', null, null, now() - interval '30 days'),                         -- 1 event -> kept
  ('d0c20200-0000-4000-8000-00000000d004', 'preview', '{}', null, now() - interval '30 days'),                          -- plan staged -> kept
  ('d0c20200-0000-4000-8000-00000000d005', 'preview', null, now() - interval '1 minute', now() - interval '30 days'),   -- live claim, no plan yet -> kept
  ('d0c20200-0000-4000-8000-00000000d006', 'preview', null, now() - interval '11 minutes', now() - interval '30 days'), -- lease expired -> deletable
  ('d0c20200-0000-4000-8000-00000000d007', 'preview', null, null, now() - interval '30 days'),                         -- the batch being previewed (p_keep)
  ('d0c20200-0000-4000-8000-00000000d008', 'preview', null, null, now() - interval '1 day'),                           -- too new -> kept
  ('d0c20200-0000-4000-8000-00000000d009', 'committed', null, null, now() - interval '30 days');                       -- committed -> kept
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
select 'd0c20200-0000-4000-8000-00000000d002', pg_temp.eid(1000 + g), pg_temp.tc(), 'renewed', '2026-01-01', '2026-02-02' from generate_series(1, 1001) g;
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
values ('d0c20200-0000-4000-8000-00000000d003', pg_temp.eid(1), pg_temp.tc(), 'renewed', '2026-01-01', '2026-02-02');
select is(public.doc201_prune_abandoned_previews('d0c20200-0000-4000-8000-00000000d007', now() - interval '7 days'), 2,
          '8a. exactly the eventless, planless, unclaimed old previews are deleted (d001, and d006 whose claim is past the lease)');
select ok(not exists (select 1 from public.doc201_import_batches where id in ('d0c20200-0000-4000-8000-00000000d001', 'd0c20200-0000-4000-8000-00000000d006')),
          '8b. ...those two are gone');
select is((select count(*) from public.doc201_import_batches where id in (
             'd0c20200-0000-4000-8000-00000000d002', 'd0c20200-0000-4000-8000-00000000d003', 'd0c20200-0000-4000-8000-00000000d004',
             'd0c20200-0000-4000-8000-00000000d005', 'd0c20200-0000-4000-8000-00000000d007', 'd0c20200-0000-4000-8000-00000000d008',
             'd0c20200-0000-4000-8000-00000000d009')), 7::bigint,
          '8c. the batch with 1,001 events, the one with 1, the staged one, the live claim, p_keep, the new one and the committed one all stay');
select is((select count(*) from public.employee_document_events where batch_id in (
             'd0c20200-0000-4000-8000-00000000d002', 'd0c20200-0000-4000-8000-00000000d003')), 1002::bigint, '8d. ...with all their events (no cascade)');
select is(public.doc201_prune_abandoned_previews(null, now() - interval '7 days'), 1, '8e. a null p_keep excludes nothing: d007 now goes');
select is(public.doc201_prune_abandoned_previews(null, now() - interval '7 days'), 0, '8f. a second run deletes nothing');

-- ---- 9. timing notices (informational; the arms spec adds the 12,000-write plan) -------------------------------------------
-- One 1,000-write call (employees 1001..2000 on TB, inserted fresh) and one 200-id confirmation call.
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at)
values ('d0c20200-0000-4000-8000-00000000b0f1', 'preview', '{}', '2026-10-30 10:00:00+00');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date)
select pg_temp.eid(n), pg_temp.tb(), '2026-01-01' from generate_series(1001, 2000) n;
select lives_ok(format($f$ select pg_temp.run('t1000', %L::jsonb) $f$,
    pg_temp.pl('d0c20200-0000-4000-8000-00000000b0f1', '2026-10-30 10:00:00+00',
      (select jsonb_agg(pg_temp.w(n, pg_temp.tb(), 'update', '2026-06-01', '2026-01-01', true) order by n) from generate_series(1001, 2000) n))),
  '9a. a 1,000-write call succeeds');
select is(pg_temp.j('t1000'), '{"applied":1000,"already":0,"skipped":0,"missing":0,"eventsInserted":1000,"confirmed":0,"markersSkipped":0,"confirmedIds":[],"skippedMarkerIds":[],"fenceSkipped":0}'::jsonb, '9b. ...all applied, 1,000 events');
select diag('TIMING 1,000-write call (record updates + 1,000 events): ' || (select ms from pg_temp.res where name = 't1000') || ' ms');
select diag('TIMING 200-write call (scale case, call 1 of 6): ' || (select ms from pg_temp.res where name = 'c6_1') || ' ms');
-- each submission's own record (they exist from 9a) carries its marker (#2664: the import confirms only a marker-stamped submission)
with s as (
  insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  select gen_random_uuid(), pg_temp.eid(n), pg_temp.tb(), 'pending', '2026-08-08', 'pgtap/c8-' || n || '.pdf', pg_temp.usr() from generate_series(1001, 1200) n
  returning id, employee_id)
update public.employee_document_records r set pending_renewal_id = s.id
  from s where r.employee_id = s.employee_id and r.document_type_id = pg_temp.tb();
select lives_ok(format($f$ select pg_temp.run('t200c', %L::jsonb) $f$,
    pg_temp.pl('d0c20200-0000-4000-8000-00000000b0f1', '2026-10-30 10:00:00+00', '[]', '[]', '[]',
      (select jsonb_agg(id) from public.doc201_renewal_submissions where document_type_id = pg_temp.tb() and status = 'pending'))),
  '9c. a 200-id confirmation call succeeds');
select is((pg_temp.j('t200c')->>'confirmed')::int, 200, '9d. ...and confirms all 200');
select diag('TIMING 200-id confirmation call: ' || (select ms from pg_temp.res where name = 't200c') || ' ms');

select * from finish();
rollback;
