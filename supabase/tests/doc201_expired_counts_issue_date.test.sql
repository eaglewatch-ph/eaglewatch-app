-- Proof for migration 20261108140200_doc201_expired_counts_issue_date.sql (R2: the seven non-LESC record types read the event's real
-- issue date in the expired-history counts).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: doc201_expired_counts_asof / doc201_expired_backlog_by_detachment, their doc_counts arm for neuro_psych, drug_test,
-- nbi_clearance, barangay_clearance, police_clearance, medical_cert, chest_xray:
--   an event (kind renewed, or a hand edit that moved an expired expiry into the future) with old_expiry < cutoff counts when
--   COALESCE(ev.new_issue_date, new_expiry - default_validity_months) >= cutoff (the shape the LESC arm already has).
-- Cutoff C = 2026-12-01 (asof p_cutoff; backlog p_prev = C, p_today = 2026-12-20). One guard per case, each in its OWN detachment.
-- Three validity stages (12 months, NULL, 0) over one case table; the expected counts per stage are written out per case.
begin;
create extension if not exists pgtap with schema extensions;
select plan(194);

-- ---- hermetic against the nightly freeze --------------------------------------------------------------------------------------
-- The local stack runs pg_cron, so the job doc201-freeze-expired-history (00:20 PHT = 16:20 UTC) fires with the REAL clock and COMMITS month
-- markers (Jan..the month before today). A db run that overlaps it, or any marker left by an earlier committed run, makes the closed months
-- read as frozen: history reads come from snapshots, and the freeze below returns less than the months it is asked to mark (#3329).
-- The freeze takes this same advisory lock first, so a cron run waits until this transaction ends; the delete (cascades to snapshots and
-- items) starts every month unfrozen. Both are undone by the final rollback.
do $$ begin
  perform pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));
  delete from public.doc201_expired_history_months;
end $$;

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20900-0000-4000-b000-000000000001', 'pgtap-eci-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20900-0000-4000-8000-0000000000d1', 'pgTAP ECI Client');
insert into public.doc201_import_batches (id, status) values ('d0c20900-0000-4000-a000-00000000000a', 'committed');

create function pg_temp.dn(n int) returns uuid language sql immutable as
  $$ select ('d0c20900-0000-4000-8000-' || lpad(to_hex(100 + n), 12, '0'))::uuid $$;
create function pg_temp.en(n int) returns uuid language sql immutable as
  $$ select ('d0c20900-0000-4000-9000-' || lpad(to_hex(100 + n), 12, '0'))::uuid $$;
create function pg_temp.ty(k text) returns uuid language sql stable as $$ select id from public.document_types where key = k $$;
create function pg_temp.setv(v int) returns void language sql as
  $$ update public.document_types set default_validity_months = v
      where key in ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray','security_license') $$;

-- Columns: doc = the document key ('lesc' = Security License); kind/old/new/issue/at = the renewal event; e12 / enull / e0 = the expected
-- as-of count at C with validity 12 / NULL / 0 months; bmul 0 = the backlog drops it (pending stub, resigned guard).
create temp table x_cases (
  n int primary key, label text not null, doc text not null, emp_status text not null default 'on_duty', pending boolean not null default false,
  kind text not null, old_expiry date, new_expiry date, issue date, at timestamptz not null default '2026-12-10 10:00:00+08',
  e12 int not null, enull int not null, e0 int not null, bmul int not null default 1
) on commit drop;

-- Generated for each of the seven types: actual issue and inferred issue (new_expiry - 12 months) on OPPOSITE sides of C, both directions,
-- plus a NULL issue date on either side (the old inferred result).
insert into x_cases (n, label, doc, kind, old_expiry, new_expiry, issue, e12, enull, e0)
select (row_number() over (order by t.i, v.o))::int, t.k || ': ' || v.label, t.k, 'renewed', date '2026-10-01', v.new_expiry, v.issue, v.e12, v.enull, v.e0
  from unnest(array['neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray']) with ordinality t(k, i)
 cross join (values
   (1, 'actual issue AFTER C, inferred BEFORE (counts now)',  date '2027-11-20', date '2026-12-05', 1, 1, 1),
   (2, 'actual issue BEFORE C, inferred AFTER (no longer counts)', date '2027-12-20', date '2026-11-25', 0, 0, 0),
   (3, 'NULL issue, inferred AFTER: old result (counts)',     date '2027-12-20', null,              1, 0, 1),
   (4, 'NULL issue, inferred BEFORE: old result (no)',        date '2027-11-20', null,              0, 0, 1)
 ) v(o, label, new_expiry, issue, e12, enull, e0);

insert into x_cases (n, label, doc, kind, old_expiry, new_expiry, issue, at, e12, enull, e0, emp_status, pending, bmul)
select 28 + (row_number() over ())::int, v.label, v.doc, v.kind, v.old_expiry, v.new_expiry, v.issue, v.at::timestamptz, v.e12, v.enull, v.e0,
       v.emp_status, v.pending, v.bmul
  from (values
  -- early renewal: issued (11-10) BEFORE the old expiry (11-20) => never lapsed, although the inferred date (12-20) is after C
  ('neuro_psych: early renewal (issue < old_expiry) never lapsed', 'neuro_psych', 'renewed', date '2026-11-20', date '2027-12-20', date '2026-11-10', '2026-11-12 10:00:00+08', 0, 0, 0, 'on_duty', false, 1),
  -- the date boundary: issue ON C counts, the day before does not
  ('drug_test: issue on C itself counts (inferred before)', 'drug_test', 'renewed', date '2026-10-01', date '2027-11-20', date '2026-12-01', '2026-12-10 10:00:00+08', 1, 1, 1, 'on_duty', false, 1),
  ('drug_test: issue the day before C does not (inferred after)', 'drug_test', 'renewed', date '2026-10-01', date '2027-12-20', date '2026-11-30', '2026-12-10 10:00:00+08', 0, 0, 0, 'on_duty', false, 1),
  -- PHT: a hand edit at 2026-11-30 17:00 UTC = 2026-12-01 01:00 Manila; old_expiry 11-30 is already lapsed on the Manila day (12-01), not on the UTC day
  ('nbi_clearance: hand edit at the PHT day boundary, issue on C', 'nbi_clearance', 'manual_edit', date '2026-11-30', date '2027-12-20', date '2026-12-01', '2026-11-30 17:00:00+00', 1, 1, 1, 'on_duty', false, 1),
  ('nbi_clearance: hand edit at the PHT day boundary, issue before C', 'nbi_clearance', 'manual_edit', date '2026-11-30', date '2027-12-20', date '2026-11-30', '2026-11-30 17:00:00+00', 0, 0, 0, 'on_duty', false, 1),
  ('police_clearance: pre-lapse hand extension (old_expiry >= edit day) is not a renewal', 'police_clearance', 'manual_edit', date '2026-12-20', date '2027-12-20', date '2026-12-10', '2026-12-10 10:00:00+08', 0, 0, 0, 'on_duty', false, 1),
  ('medical_cert: old_expiry >= C (not expired at C) never counts', 'medical_cert', 'renewed', date '2026-12-05', date '2027-12-20', date '2026-12-10', '2026-12-10 10:00:00+08', 0, 0, 0, 'on_duty', false, 1),
  ('chest_xray: renewal event without a new_expiry never counts', 'chest_xray', 'renewed', date '2026-10-01', null, null, '2026-12-10 10:00:00+08', 0, 0, 0, 'on_duty', false, 1),
  -- the employment / pending filters are unchanged
  ('barangay_clearance: pending-renewal stub: asof counts it, the backlog drops it', 'barangay_clearance', 'renewed', date '2026-10-01', date '2027-11-20', date '2026-12-05', '2026-12-10 10:00:00+08', 1, 1, 1, 'on_duty', true, 0),
  ('medical_cert: resigned guard: asof (episode-based) counts it, the backlog status filter drops it', 'medical_cert', 'renewed', date '2026-10-01', date '2027-11-20', date '2026-12-05', '2026-12-10 10:00:00+08', 1, 1, 1, 'resigned', false, 0),
  -- the LESC arm is unchanged (it already preferred the event issue date)
  ('lesc: actual issue AFTER C, inferred BEFORE', 'lesc', 'renewed', date '2026-10-01', date '2027-11-20', date '2026-12-05', '2026-12-10 10:00:00+08', 1, 1, 1, 'on_duty', false, 1),
  ('lesc: actual issue BEFORE C, inferred AFTER', 'lesc', 'renewed', date '2026-10-01', date '2027-12-20', date '2026-11-25', '2026-12-10 10:00:00+08', 0, 0, 0, 'on_duty', false, 1),
  ('lesc: NULL issue, inferred AFTER', 'lesc', 'renewed', date '2026-10-01', date '2027-12-20', null, '2026-12-10 10:00:00+08', 1, 0, 1, 'on_duty', false, 1),
  ('lesc: NULL issue, inferred BEFORE', 'lesc', 'renewed', date '2026-10-01', date '2027-11-20', null, '2026-12-10 10:00:00+08', 0, 0, 1, 'on_duty', false, 1)
  ) v(label, doc, kind, old_expiry, new_expiry, issue, at, e12, enull, e0, emp_status, pending, bmul);

insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.dn(c.n), 'pgTAP ECI C' || c.n, 'NCR', 'Pgtap City', 'd0c20900-0000-4000-8000-0000000000d1', '2025-01-01' from x_cases c;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date)
select pg_temp.en(c.n), 'guard', c.emp_status, pg_temp.dn(c.n), 'pgtap', 'eci-c' || c.n, '2025-01-01' from x_cases c;
delete from public.employee_employment_episodes where employee_id::text like 'd0c20900-0000-4000-9000-%';
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
select pg_temp.en(c.n), '2025-01-01', null, null, 'manual' from x_cases c;

-- current records: far-future expiry (so only the event can make a record count at C); the pending case carries a stub
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, proposed_expiry, file_path, submitted_by)
select ('d0c20900-0000-4000-c000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid, pg_temp.en(c.n), pg_temp.ty(c.doc), '2032-01-01', 'pgtap-eci/stub-' || c.n,
       'd0c20900-0000-4000-b000-000000000001'
  from x_cases c where c.pending;
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id)
select pg_temp.en(c.n), pg_temp.ty(c.doc), date '2031-01-01',
       case when c.pending then ('d0c20900-0000-4000-c000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid end
  from x_cases c where c.doc <> 'lesc';
-- the events (chk_ede_source: manual_edit has no batch / submission, every other kind needs a batch)
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at)
select case when c.kind = 'renewed' then 'd0c20900-0000-4000-a000-00000000000a'::uuid end, pg_temp.en(c.n),
       pg_temp.ty(case when c.doc = 'lesc' then 'security_license' else c.doc end), c.kind, c.old_expiry, c.new_expiry, c.issue, c.at
  from x_cases c;

create function pg_temp.xa(k int) returns bigint language sql stable as $$
  select coalesce((select a.expired_count from x_cases c, public.doc201_expired_counts_asof('2026-12-01', pg_temp.dn(k)) a
                    where c.n = k and a.doc_key = c.doc), 0) $$;
create function pg_temp.xb(k int) returns bigint language sql stable as $$
  select coalesce((select b.prev_count from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20') b where b.det_id = pg_temp.dn(k)), 0) $$;
create function pg_temp.xbc(k int) returns bigint language sql stable as $$
  select coalesce((select b.current_count from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20') b where b.det_id = pg_temp.dn(k)), 0) $$;

-- ---- 1. the fixture is not vacuous ---------------------------------------------------------------------------------------
select is((select count(*)::int from x_cases c where c.doc <> 'lesc') , 28 + 10, '1a. 28 generated cases (7 types x 4) and 10 hand-written non-LESC cases');
select is((select count(distinct c.doc)::int from x_cases c where c.doc <> 'lesc'), 7, '1b. all seven non-LESC types are exercised');
select is((select count(*)::int from x_cases c join public.employee_document_records r on r.employee_id = pg_temp.en(c.n) where r.expiry_date < '2026-12-01'), 0,
  '1c. no current record is expired at C by itself: every counted case can only count through its event');
select is((select count(*)::int from x_cases c where pg_temp.xbc(c.n) <> 0), 0, '1d. nothing is expired TODAY (the history arm is for p_prev only)');
select is((select count(*)::int from public.employee_document_events e where e.employee_id::text like 'd0c20900-0000-4000-9000-%' and e.new_issue_date is not null),
  (select count(*)::int from x_cases c where c.issue is not null), '1e. the events carry the fixture issue dates');

-- ---- 2. validity 12 months ---------------------------------------------------------------------------------------------------
select pg_temp.setv(12);
select is(pg_temp.xa(c.n), c.e12::bigint, '12 months, asof case ' || c.n || ': ' || c.label) from x_cases c order by c.n;
select is(pg_temp.xb(c.n), (c.e12 * c.bmul)::bigint, '12 months, backlog case ' || c.n || ': ' || c.label) from x_cases c order by c.n;
-- the backlog agrees with the counts for the same cutoff wherever the filters let it
select is((select count(*)::int from x_cases c where c.bmul = 1 and pg_temp.xa(c.n) <> pg_temp.xb(c.n)), 0, '2a. backlog prev_count = asof count for every case the filters keep');

-- ---- 3. NULL validity ----------------------------------------------------------------------------------------------------------
select pg_temp.setv(null);
select is(pg_temp.xa(c.n), c.enull::bigint, 'NULL validity, asof case ' || c.n || ': ' || c.label) from x_cases c order by c.n;
select is((select count(*)::int from x_cases c where pg_temp.xb(c.n) <> c.enull * c.bmul), 0, '3a. NULL validity: the backlog matches the table for every case');

-- ---- 4. zero validity ------------------------------------------------------------------------------------------------------------
select pg_temp.setv(0);
select is(pg_temp.xa(c.n), c.e0::bigint, '0 months, asof case ' || c.n || ': ' || c.label) from x_cases c order by c.n;
select is((select count(*)::int from x_cases c where pg_temp.xb(c.n) <> c.e0 * c.bmul), 0, '4a. 0 months: the backlog matches the table for every case');
select pg_temp.setv(12);

-- ---- 5. the history read: closed months not yet frozen move, frozen months do not --------------------------------------------------
-- November 2026 is closed and unfrozen on 2026-12-20: it is the as-of count at 2026-12-01 (case 1: neuro_psych actual issue after C).
select is((select h.expired_count from public.doc201_expired_history('2026-11-01', '2026-12-20', pg_temp.dn(1)) h where h.month = '2026-11' and h.doc_key = 'neuro_psych'),
  1::bigint, '5a. an unfrozen closed month reads the as-of count (new rule)');
-- a frozen month is read from its snapshot only: January 2026 frozen with a count the events could never produce
insert into public.doc201_expired_history_months (month, method) values ('2026-01-01', 'catch-up') on conflict (month) do nothing;
insert into public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count) values ('2026-01-01', pg_temp.dn(1), 'neuro_psych', 7);
create temp table eci_snap_before on commit drop as
  select md5(string_agg(s.month::text || '|' || coalesce(s.detachment_id::text, '-') || '|' || s.doc_key || '|' || s.expired_count::text, ',' order by s.month, s.doc_key,
                        coalesce(s.detachment_id::text, '-'))) as h
    from public.doc201_expired_history_snapshots s where s.month = '2026-01-01';
select is((select h.expired_count from public.doc201_expired_history('2026-01-01', '2026-12-20', pg_temp.dn(1)) h where h.month = '2026-01' and h.doc_key = 'neuro_psych'),
  7::bigint, '5b. a frozen month reads its snapshot, whatever the events say');
select is(public.doc201_freeze_expired_history('2026-12-20') >= 0, true, '5c. the freeze runs');
select is((select md5(string_agg(s.month::text || '|' || coalesce(s.detachment_id::text, '-') || '|' || s.doc_key || '|' || s.expired_count::text, ',' order by s.month, s.doc_key,
                                 coalesce(s.detachment_id::text, '-')))
             from public.doc201_expired_history_snapshots s where s.month = '2026-01-01'),
  (select h from eci_snap_before), '5d. ...and the already-frozen January snapshot is byte-identical afterwards');
select is((select h.expired_count from public.doc201_expired_history('2026-11-01', '2026-12-20', pg_temp.dn(1)) h where h.month = '2026-11' and h.doc_key = 'neuro_psych'),
  1::bigint, '5e. November, now frozen by that run, holds the new-rule count');

-- ---- 6. definitions: attributes and grants, from pg_proc ----------------------------------------------------------------------------
select ok((select p.prolang = (select oid from pg_language where lanname = 'sql') and p.provolatile = 's' and not p.prosecdef
             from pg_proc p where p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure),
  '6a. counts: LANGUAGE sql, STABLE, SECURITY INVOKER');
select ok((select p.prolang = (select oid from pg_language where lanname = 'sql') and p.provolatile = 's' and not p.prosecdef
             from pg_proc p where p.oid = 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure),
  '6b. backlog: LANGUAGE sql, STABLE, SECURITY INVOKER');
select is((select p.proconfig from pg_proc p where p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure), array['search_path=public'],
  '6c. counts: search_path pinned, nothing else');
select is((select p.proconfig from pg_proc p where p.oid = 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure), array['search_path=public'],
  '6d. backlog: search_path pinned, nothing else');
select ok(not has_function_privilege('anon', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE'),
  '6e. counts: anon denied, authenticated + service_role allowed');
select ok(not has_function_privilege('anon', 'public.doc201_expired_backlog_by_detachment(date, date)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_expired_backlog_by_detachment(date, date)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_expired_backlog_by_detachment(date, date)', 'EXECUTE'),
  '6f. backlog: anon denied, authenticated + service_role allowed');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid in ('public.doc201_expired_counts_asof(date, uuid)'::regprocedure, 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure)
                         and a.grantee = 0),
  '6g. neither function has a PUBLIC EXECUTE grant');
select is((select (length(p.prosrc) - length(replace(p.prosrc, 'COALESCE(ev.new_issue_date,', ''))) / length('COALESCE(ev.new_issue_date,')
             from pg_proc p where p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure), 2,
  '6h. counts: the real issue date is read in both arms (the seven types and LESC)');
select is((select (length(p.prosrc) - length(replace(p.prosrc, 'COALESCE(ev.new_issue_date,', ''))) / length('COALESCE(ev.new_issue_date,')
             from pg_proc p where p.oid = 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure), 2,
  '6i. backlog: the real issue date is read in both arms (the seven types and LESC)');
select ok((select obj_description('public.doc201_expired_counts_asof(date, uuid)'::regprocedure, 'pg_proc') like '%new_issue_date%'
             and obj_description('public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure, 'pg_proc') like '%new_issue_date%'),
  '6j. both function comments describe the event issue date');
-- the session roles really can call them (SECURITY INVOKER: RLS applies, the grant is what is under test)
set local role authenticated;
select lives_ok($$ select * from public.doc201_expired_counts_asof('2026-12-01', null) $$, '6k. authenticated can execute the counts');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_expired_counts_asof('2026-12-01', null) $$, '42501', null, '6l. anon cannot');
select throws_ok($$ select * from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20') $$, '42501', null, '6m. anon cannot execute the backlog either');
reset role;

select * from finish();
rollback;
