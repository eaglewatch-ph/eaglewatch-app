-- Proof for hand renewals in the expired-history reconstruction (migration 20261104153000_doc201_manual_edit_renewals.sql, #1622).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test: doc201_expired_counts_asof (closed months, nightly freeze) and doc201_expired_backlog_by_detachment (weekly digest).
-- Both must count a document as expired at cutoff C when a 'renewed' event OR a hand renewal (kind manual_edit,
-- old_expiry < edit's Manila day <= new_expiry) proves it.
--
-- One guard per case, each in its OWN detachment, so every case reads as a plain count. All docs are drug_test (6-month validity).
-- C = 2026-12-01 (asof cutoff; backlog p_prev = C with p_today = 2026-12-20, so the reconstruction arm is live).
-- NOT VACUOUS: every matrix doc's current record expires after C, so the `expiry_date < C` arm can never count it; the only
-- way a case reaches 1 is through its event. Case 3 is the CONTROL (identical record, no event) and must read 0.
-- Section 7 (Codex R1-B1, any renewal not just the latest): cases 21-24 use cutoff C2 = 2026-11-08 (backlog p_today = 2026-11-15).
-- Case numbers n -> detachment d0c20200-0000-4000-8000-<n as 12 hex>, guard d0c20200-0000-4000-9000-<n>.
begin;
create extension if not exists pgtap with schema extensions;
select plan(65);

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
  ('d0c20200-0000-4000-b000-000000000001', 'pgtap-mer-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'd0c20200-0000-4000-b000-000000000001';

insert into public.clients (id, name) values ('d0c20200-0000-4000-8000-0000000000d1', 'pgTAP MER Client');

create temp table mer_cases (
  n int primary key, label text not null, kind text, old_expiry date, new_expiry date,
  created_at timestamptz, rec_expiry date not null, expected int not null
) on commit drop;
insert into mer_cases values
  (1,  'hand renewal: old expired on the edit day, new in the future',   'manual_edit', '2026-10-01', '2027-11-10', '2026-11-10 10:00:00+08', '2027-11-10', 1),
  (2,  'the same row as kind renewed (parity, post-lapse)',               'renewed',     '2026-10-01', '2027-11-10', '2026-11-10 10:00:00+08', '2027-11-10', 1),
  (3,  'CONTROL: identical record, no event',                             null,          null,         null,         null,                      '2027-11-10', 0),
  (4,  'pre-lapse hand extension (old_expiry >= edit day)',               'manual_edit', '2026-11-20', '2027-11-20', '2026-11-10 10:00:00+08', '2027-11-20', 0),
  (5,  'edit to a still-past date (new_expiry < edit day)',               'manual_edit', '2026-09-01', '2026-10-15', '2026-11-10 10:00:00+08', '2028-01-01', 0),
  (6,  'Added by hand (old NULL)',                                        'manual_edit', null,         '2027-11-10', '2026-11-10 10:00:00+08', '2027-11-10', 0),
  (7,  'Cleared by hand (new NULL)',                                      'manual_edit', '2026-10-01', null,         '2026-11-10 10:00:00+08', '2028-01-01', 0),
  (8,  'hand renewal whose inferred issue date is before C',              'manual_edit', '2026-10-01', '2027-05-15', '2026-11-10 10:00:00+08', '2027-05-15', 0),
  (9,  'new_expiry = the edit day counts (no longer expired that day)',   'manual_edit', '2026-10-01', '2027-06-10', '2027-06-10 10:00:00+08', '2027-06-10', 1),
  (10, 'old_expiry = the edit day does not count (not yet expired)',      'manual_edit', '2026-11-10', '2027-11-10', '2026-11-10 10:00:00+08', '2027-11-10', 0),
  (11, 'Manila boundary: 17:00Z is the NEXT Manila day, old = the 4th',   'manual_edit', '2026-11-04', '2027-11-04', '2026-11-04 17:00:00+00', '2027-11-04', 1),
  (12, 'Manila boundary: 15:00Z is still the 4th in Manila, old = 4th',   'manual_edit', '2026-11-04', '2027-11-04', '2026-11-04 15:00:00+00', '2027-11-04', 0),
  (13, 'asymmetry: a PRE-lapse renewed row counts at a later C',          'renewed',     '2026-11-20', '2027-12-15', '2026-11-15 10:00:00+08', '2027-12-15', 1),
  (14, 'asymmetry: the identical PRE-lapse manual_edit does not',         'manual_edit', '2026-11-20', '2027-12-15', '2026-11-15 10:00:00+08', '2027-12-15', 0),
  (15, 'a later still-valid typo fix does not mask an earlier renewed',   'renewed',     '2026-10-01', '2027-11-10', '2026-11-10 10:00:00+08', '2027-11-12', 1),
  (16, 'a newer renewed with NULL old_expiry does not erase an older one','renewed',     '2026-10-01', '2027-11-10', '2026-11-10 10:00:00+08', '2027-11-10', 1);

insert into public.detachments (id, name, area, city, client_id, start_date)
select ('d0c20200-0000-4000-8000-' || lpad(to_hex(c.n), 12, '0'))::uuid, 'pgTAP MER D' || c.n, 'NCR', 'Pgtap City',
       'd0c20200-0000-4000-8000-0000000000d1', '2025-01-01'
  from mer_cases c;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date, license_expiry_date)
select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid, 'guard', 'on_duty',
       ('d0c20200-0000-4000-8000-' || lpad(to_hex(c.n), 12, '0'))::uuid, 'pgtap', 'mer-g' || c.n, '2025-01-01', null
  from mer_cases c;

-- every guard employed for the whole period: one open episode each (replace what the insert trigger wrote)
delete from public.employee_employment_episodes where employee_id::text like 'd0c20200-0000-4000-9000-%';
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid, '2025-01-01', null, null, 'manual'
  from mer_cases c;

insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id)
select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid,
       (select id from public.document_types where key = 'drug_test'), c.rec_expiry, null
  from mer_cases c;

insert into public.doc201_import_batches (id, status) values
  ('d0c20200-0000-4000-a000-00000000000a', 'committed'),
  ('d0c20200-0000-4000-a000-00000000000b', 'committed');

-- one event per case (chk_ede_source: manual_edit has no batch/submission, every other kind needs one)
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
select case when c.kind = 'renewed' then 'd0c20200-0000-4000-a000-00000000000a'::uuid end,
       ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid,
       (select id from public.document_types where key = 'drug_test'), c.kind, c.old_expiry, c.new_expiry, c.created_at
  from mer_cases c
 where c.kind is not null;

-- case 15: a LATER hand edit on the same doc, a typo fix on a still-valid doc (old_expiry >= the edit day): not a renewal
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at) values
  (null, 'd0c20200-0000-4000-9000-00000000000f', (select id from public.document_types where key = 'drug_test'),
   'manual_edit', '2027-11-10', '2027-11-12', '2026-11-20 10:00:00+08');
-- case 16: a NEWER renewed event with NULL old_expiry (Codex P2): the old_expiry IS NOT NULL filter must run before DISTINCT ON
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at) values
  ('d0c20200-0000-4000-a000-00000000000b', 'd0c20200-0000-4000-9000-000000000010', (select id from public.document_types where key = 'drug_test'),
   'renewed', null, '2027-11-10', '2026-11-20 10:00:00+08');

-- ---- section 7 fixtures (cases 21-24, cutoff C2 = 2026-11-08): histories with SEVERAL renewal-type events per document --------------
-- 21: Codex R1-B1 sequence. renewed on 11-09 (old 11-01, new 2027-05-09 -> its inferred issue 2026-11-09 >= C2: the doc was
--     expired at C2 and the renewed one did not yet exist); a hand SHORTENING on 11-10 (2027-05-09 -> 11-12: old >= the edit day, so
--     not a renewal); a hand RENEWAL on 11-13 (old 11-12 -> 2027-05-13). The latest renewal-type event (the hand renewal, old 11-12)
--     is not < C2, so the old latest-only body lost the doc.
-- 22: E1 renewed 2026-01-01 -> 2026-11-30, E2 renewed (11-20) 2026-11-30 -> 2027-05-20, record 2027-05-20. The doc was VALID at C2
--     (expires 11-30): must NOT count. Using the RECORD's inferred issue (2026-11-20 >= C2) with "any event old < C2" would count it;
--     the per-event issue (E1: 11-30 - 6m = 05-30 < C2) correctly excludes it.
-- 23: renewed twice, earlier lapse (old 2026-10-20) before C2, current record valid: counted for the earlier lapse.
-- 24: CONTROL, same record as 21, no event: 0.
create temp table mer_cases2 (n int primary key, label text not null, rec_expiry date not null, expected int not null) on commit drop;
insert into mer_cases2 values
  (21, 'Codex R1-B1: renewed, hand shortening, then hand renewal',           '2027-05-13', 1),
  (22, 'E1/E2: valid at C2 (expires 11-30), renewed again later: NOT counted', '2027-05-20', 0),
  (23, 'renewed twice, earlier lapse before C2, current record valid',        '2027-11-10', 1),
  (24, 'CONTROL: same record as 21, no event',                                '2027-05-13', 0);

insert into public.detachments (id, name, area, city, client_id, start_date)
select ('d0c20200-0000-4000-8000-' || lpad(to_hex(c.n), 12, '0'))::uuid, 'pgTAP MER D' || c.n, 'NCR', 'Pgtap City',
       'd0c20200-0000-4000-8000-0000000000d1', '2025-01-01'
  from mer_cases2 c;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date, license_expiry_date)
select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid, 'guard', 'on_duty',
       ('d0c20200-0000-4000-8000-' || lpad(to_hex(c.n), 12, '0'))::uuid, 'pgtap', 'mer-g' || c.n, '2025-01-01', null
  from mer_cases2 c;
delete from public.employee_employment_episodes
 where employee_id in (select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid from mer_cases2 c);
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid, '2025-01-01', null, null, 'manual'
  from mer_cases2 c;
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id)
select ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid,
       (select id from public.document_types where key = 'drug_test'), c.rec_expiry, null
  from mer_cases2 c;

-- (batch_id, guard n, kind, old_expiry, new_expiry, created_at); manual_edit has no batch, 'renewed' needs one
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
select v.batch, ('d0c20200-0000-4000-9000-' || lpad(to_hex(v.n), 12, '0'))::uuid,
       (select id from public.document_types where key = 'drug_test'), v.kind, v.old_e::date, v.new_e::date, v.ts::timestamptz
  from (values
    ('d0c20200-0000-4000-a000-00000000000a'::uuid, 21, 'renewed',     '2026-11-01', '2027-05-09', '2026-11-09 10:00:00+08'),
    (null::uuid,                                   21, 'manual_edit', '2027-05-09', '2026-11-12', '2026-11-10 10:00:00+08'),
    (null::uuid,                                   21, 'manual_edit', '2026-11-12', '2027-05-13', '2026-11-13 10:00:00+08'),
    ('d0c20200-0000-4000-a000-00000000000a'::uuid, 22, 'renewed',     '2026-01-01', '2026-11-30', '2026-06-01 10:00:00+08'),
    ('d0c20200-0000-4000-a000-00000000000b'::uuid, 22, 'renewed',     '2026-11-30', '2027-05-20', '2026-11-20 10:00:00+08'),
    ('d0c20200-0000-4000-a000-00000000000a'::uuid, 23, 'renewed',     '2026-10-20', '2027-05-10', '2026-11-10 10:00:00+08'),
    ('d0c20200-0000-4000-a000-00000000000b'::uuid, 23, 'renewed',     '2027-05-10', '2027-11-10', '2026-11-14 10:00:00+08')
  ) as v(batch, n, kind, old_e, new_e, ts);

-- helpers: as-of count and backlog prev_count for one case's detachment, drug_test only
create function pg_temp.ac(p_n int) returns bigint language sql stable as $$
  select coalesce((select a.expired_count
                     from public.doc201_expired_counts_asof('2026-12-01', ('d0c20200-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid) a
                    where a.doc_key = 'drug_test'), 0)
$$;
create function pg_temp.bl(p_n int) returns bigint language sql stable as $$
  select coalesce((select b.prev_count
                     from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20') b
                    where b.det_id = ('d0c20200-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid), 0)
$$;
create function pg_temp.hc(p_n int) returns bigint language sql stable as $$
  select coalesce((select h.expired_count
                     from public.doc201_expired_history('2026-11-01', '2026-12-20', ('d0c20200-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid) h
                    where h.month = '2026-11' and h.doc_key = 'drug_test'), 0)
$$;

create function pg_temp.ac2(p_n int) returns bigint language sql stable as $$
  select coalesce((select a.expired_count
                     from public.doc201_expired_counts_asof('2026-11-08', ('d0c20200-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid) a
                    where a.doc_key = 'drug_test'), 0)
$$;
create function pg_temp.bl2(p_n int) returns bigint language sql stable as $$
  select coalesce((select b.prev_count
                     from public.doc201_expired_backlog_by_detachment('2026-11-08', '2026-11-15') b
                    where b.det_id = ('d0c20200-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid), 0)
$$;

-- ---- 0. the fixtures are not vacuous -----------------------------------------------------------------------------------
select is((select count(*)::int from public.employee_document_records r join public.employees e on e.id = r.employee_id
            where e.last_name like 'mer-g%' and r.expiry_date < '2026-12-01'), 0,
  '0a. no matrix record is expired at C by itself (the expiry_date < C arm cannot count any case)');
select is((select count(*)::int from public.employee_document_records r join public.employees e on e.id = r.employee_id
            where e.last_name like 'mer-g%' and r.pending_renewal_id is not null), 0,
  '0b. no matrix record is pending a renewal');
select is((select count(*)::int from mer_cases c
            where exists (select 1 from public.employee_employment_episodes ep
                           where ep.employee_id = ('d0c20200-0000-4000-9000-' || lpad(to_hex(c.n), 12, '0'))::uuid
                             and ep.exit_reason is null and ep.start_date <= '2026-11-30')), 16,
  '0c. every matrix guard has an episode covering C - 1');

-- ---- 1. doc201_expired_counts_asof(C = 2026-12-01), one row per case ---------------------------------------------------
select is(pg_temp.ac(c.n), c.expected::bigint, 'asof case ' || c.n || ': ' || c.label)
  from mer_cases c order by c.n;

-- ---- 2. doc201_expired_backlog_by_detachment(p_prev = C, p_today = 2026-12-20), same matrix -----------------------------------
select is(pg_temp.bl(c.n), c.expected::bigint, 'backlog case ' || c.n || ': ' || c.label)
  from mer_cases c order by c.n;

-- ---- 7. several renewal-type events per document: the backlog uses ANY renewal, like asof (Codex R1-B1) ---------------------
select is((select count(*)::int from public.employee_document_records r join public.employees e on e.id = r.employee_id
            where e.last_name in ('mer-g21','mer-g22','mer-g23','mer-g24') and (r.expiry_date < '2026-11-08' or r.pending_renewal_id is not null)), 0,
  '7a. section 7 records are not expired at C2 by themselves and none is awaiting renewal: the events alone must count them');
select is(pg_temp.bl2(21), 1::bigint, '7b. backlog counts the renewed / hand-shortening / hand-renewal sequence at C2 (the latest event alone would lose it)');
select is(pg_temp.ac2(21), 1::bigint, '7c. asof counts it too');
select is(pg_temp.bl2(22), 0::bigint, '7d. backlog: valid at C2 then renewed again (E1/E2): not counted');
select is(pg_temp.ac2(22), 0::bigint, '7e. asof: not counted either');
select is(pg_temp.bl2(23), 1::bigint, '7f. backlog counts a renewed-twice doc for its earlier lapse (the old latest-only body returned 0)');
select is(pg_temp.ac2(23), 1::bigint, '7g. asof counts it too');
select is(pg_temp.bl2(24), 0::bigint, '7h. CONTROL: backlog, same record as case 21 with no event = 0');
select is(pg_temp.ac2(24), 0::bigint, '7i. CONTROL: asof = 0');
select is(pg_temp.bl2(c.n), pg_temp.ac2(c.n), '7j. agreement at C2, case ' || c.n || ': backlog prev_count = asof count')
  from mer_cases2 c where c.n in (21, 22, 23, 24) order by c.n;
select is((select count(*)::int from mer_cases c where pg_temp.bl(c.n) <> pg_temp.ac(c.n)), 0,
  '7k. agreement at C = 2026-12-01 across the whole matrix (cases 1-16): backlog prev_count = asof count');

-- ---- 3. through the history functions: the closed, unfrozen month 2026-11 (cutoff 2026-12-01) --------------------------------
select is(pg_temp.hc(1), 1::bigint, '3a. doc201_expired_history counts the hand renewal in the closed month');
select is(pg_temp.hc(4), 0::bigint, '3b. ...and not the pre-lapse hand extension');
select is(
  (select expired_count from public.doc201_expired_history_by_detachment('2026-11-01', '2026-12-20')
    where det_id = 'd0c20200-0000-4000-8000-000000000001' and month = '2026-11'),
  1::bigint, '3c. doc201_expired_history_by_detachment counts it too');

-- ---- 4. SECURITY INVOKER: counted for a signed-in admin-tier user and for service_role, not just the superuser --------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c20200-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is((select expired_count from public.doc201_expired_counts_asof('2026-12-01', 'd0c20200-0000-4000-8000-000000000001')
            where doc_key = 'drug_test'), 1::bigint, '4a. asof as an authenticated admin counts the hand renewal');
select is((select prev_count from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20')
            where det_id = 'd0c20200-0000-4000-8000-000000000001'), 1::bigint, '4b. backlog as an authenticated admin counts it');
reset role;

set local role service_role;
select is((select expired_count from public.doc201_expired_counts_asof('2026-12-01', 'd0c20200-0000-4000-8000-000000000001')
            where doc_key = 'drug_test'), 1::bigint, '4c. asof as service_role counts the hand renewal');
select is((select prev_count from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20')
            where det_id = 'd0c20200-0000-4000-8000-000000000001'), 1::bigint, '4d. backlog as service_role counts it');
reset role;

-- ---- 5. privileges and function attributes are unchanged -------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE'),
  '5a. asof: closed to anon, open to authenticated and service_role');
select ok(not has_function_privilege('anon', 'public.doc201_expired_backlog_by_detachment(date, date)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_expired_backlog_by_detachment(date, date)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_expired_backlog_by_detachment(date, date)', 'EXECUTE'),
  '5b. backlog: closed to anon, open to authenticated and service_role');
select ok(not (select p.prosecdef from pg_proc p where p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure)
          and not (select p.prosecdef from pg_proc p where p.oid = 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure),
  '5c. both stay SECURITY INVOKER');
select is((select p.proconfig from pg_proc p where p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure),
  array['search_path=public'], '5d. asof keeps search_path = public');
select is((select p.proconfig from pg_proc p where p.oid = 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure),
  array['search_path=public'], '5e. backlog keeps search_path = public');
select ok((select p.provolatile = 's' from pg_proc p where p.oid = 'public.doc201_expired_counts_asof(date, uuid)'::regprocedure)
          and (select p.provolatile = 's' from pg_proc p where p.oid = 'public.doc201_expired_backlog_by_detachment(date, date)'::regprocedure),
  '5f. both stay STABLE');

-- ---- 6. the nightly freeze persists the hand renewal -----------------------------------------------------------------------
select cmp_ok(public.doc201_freeze_expired_history('2026-12-20'), '>=', 1, '6a. the freeze marks the closed months up to November');
select is((select expired_count::bigint from public.doc201_expired_history_snapshots
            where month = '2026-11-01' and detachment_id = 'd0c20200-0000-4000-8000-000000000001' and doc_key = 'drug_test'),
  1::bigint, '6b. the November snapshot holds the hand renewal');
select is((select count(*)::int from public.doc201_expired_history_snapshots
            where month = '2026-11-01' and detachment_id = 'd0c20200-0000-4000-8000-000000000004' and doc_key = 'drug_test'),
  0, '6c. ...and no row for the pre-lapse hand extension');

select * from finish();
rollback;
