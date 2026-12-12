-- Proof for the frozen "Expired documents - monthly history" (migration 20261015120000_doc201_expired_history_snapshots.sql).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test: doc201_expired_counts_asof, doc201_freeze_expired_history, the month/snapshot tables and their RLS/grants, and the
-- three month kinds of doc201_expired_history / doc201_expired_history_by_detachment (frozen -> snapshots, closed+unfrozen -> as-of,
-- current -> today's live logic).
--
-- Fixed clock: every history call uses p_today = 2026-06-20, so June 2026 is the current month and Jan..May are closed.
-- Detachment DA carries the scenario guards (so company seed data never matters); DB carries one more for the by-detachment check.
-- Membership at a cutoff comes from employee_employment_episodes (employed on cutoff-1); the status audit is only the fallback for a
-- guard with no episode or an undated exit. The employees insert trigger writes an episode per fixture guard (G1: closed, no dates).
--   G1 neuro_psych  exp 2026-02-10, resigned 2026-04-15 (audit row)      -> still counted in Feb/Mar, gone from Apr (undated exit -> audit)
--   G2 drug_test    exp 2026-01-05, open episode from 2026-04-10         -> not counted before Apr (hired later)
--   G3 nbi_clearance exp 2026-03-05, renewal PENDING                     -> counted in closed months, excluded from the current month
--   G4 police_clearance exp 2026-11-15, renewed twice (events)           -> lapsed Jan31..Feb28 and Apr30..May15: counted in Jan and Apr only
--   G6 LESC exp 2026-03-10                                               -> Mar..Jun
--   G7 LESC exp 2026-02-01, security_license renewal PENDING             -> Feb..May, not June
--   G5 (DB) neuro_psych exp 2026-01-02                                   -> every month
-- Detachment DC (the episode-membership scenarios; keeps DA's expected series above untouched), episodes written explicitly:
--   G8  medical_cert exp 2026-01-01 + LESC exp 2026-01-15, stint 1 Jan 5..Mar 10, REHIRED (stint 2 open from May 2) -> Jan, Feb, May only
--   G9  chest_xray   exp 2026-01-01, exit effective 2026-09-29 but ENCODED 2026-10-02 (audit row)      -> counted at Aug month-end, not Sep
--   G10 barangay_clearance exp 2026-01-01, undated bulk-import exit (end 2026-05-27), audit resigned 04-25 -> Jan..Mar, then audit says gone
--   G11 drug_test    exp 2026-01-01, NO episode, start_date 2026-02-10, audit resigned 04-20             -> Feb, Mar (fallback to start_date + audit)
--   G12 neuro_psych  exp 2026-01-01, stint Feb 28..Mar 31 (first and last day = a month-end)           -> Feb, Mar (month-end day itself counts)
--   G13 nbi_clearance exp 2026-01-01, CLOSED episode with NO start_date, real exit 2026-03-15           -> Feb month-end only (the import never knew the start)
begin;
create extension if not exists pgtap with schema extensions;
select plan(59);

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
  ('d0c20100-0000-4000-8000-0000000000a1', 'pgtap-edh-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c20100-0000-4000-8000-0000000000b1', 'pgtap-edh-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c20100-0000-4000-8000-0000000000c1', 'pgtap-edh-supervisor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active' where id = 'd0c20100-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'],      status = 'active' where id = 'd0c20100-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'd0c20100-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('d0c20100-0000-4000-8000-0000000000d1', 'pgTAP EDH Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20100-0000-4000-8000-000000000001', 'pgTAP EDH DA', 'NCR', 'Pgtap City', 'd0c20100-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c20100-0000-4000-8000-000000000002', 'pgTAP EDH DB', 'NCR', 'Pgtap City', 'd0c20100-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c20100-0000-4000-8000-000000000003', 'pgTAP EDH DC', 'NCR', 'Pgtap City', 'd0c20100-0000-4000-8000-0000000000d1', '2025-01-01');

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date, license_expiry_date) values
  ('d0c20100-0000-4000-8000-0000000000e1', 'guard', 'resigned', 'd0c20100-0000-4000-8000-000000000001', 'pgtap', 'edh-g1', null, null),
  ('d0c20100-0000-4000-8000-0000000000e2', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000001', 'pgtap', 'edh-g2', '2026-04-10', null),
  ('d0c20100-0000-4000-8000-0000000000e3', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000001', 'pgtap', 'edh-g3', null, null),
  ('d0c20100-0000-4000-8000-0000000000e4', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000001', 'pgtap', 'edh-g4', null, null),
  ('d0c20100-0000-4000-8000-0000000000e5', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000002', 'pgtap', 'edh-g5', null, null),
  ('d0c20100-0000-4000-8000-0000000000e6', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000001', 'pgtap', 'edh-g6', null, '2026-03-10'),
  ('d0c20100-0000-4000-8000-0000000000e7', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000001', 'pgtap', 'edh-g7', null, '2026-02-01'),
  ('d0c20100-0000-4000-8000-0000000000e8', 'guard', 'on_duty',  'd0c20100-0000-4000-8000-000000000003', 'pgtap', 'edh-g8', '2026-05-02', '2026-01-15'),
  ('d0c20100-0000-4000-8000-0000000000e9', 'guard', 'resigned', 'd0c20100-0000-4000-8000-000000000003', 'pgtap', 'edh-g9', null, null),
  ('d0c20100-0000-4000-8000-0000000000ea', 'guard', 'resigned', 'd0c20100-0000-4000-8000-000000000003', 'pgtap', 'edh-g10', null, null),
  ('d0c20100-0000-4000-8000-0000000000eb', 'guard', 'resigned', 'd0c20100-0000-4000-8000-000000000003', 'pgtap', 'edh-g11', '2026-02-10', null),
  ('d0c20100-0000-4000-8000-0000000000ec', 'guard', 'resigned', 'd0c20100-0000-4000-8000-000000000003', 'pgtap', 'edh-g12', null, null),
  ('d0c20100-0000-4000-8000-0000000000ed', 'guard', 'resigned', 'd0c20100-0000-4000-8000-000000000003', 'pgtap', 'edh-g13', null, null);

-- DC's episodes, explicit: drop what the insert trigger wrote (G8 keeps its open stint 2 from 2026-05-02), then add each guard's real history.
delete from public.employee_employment_episodes
 where employee_id in ('d0c20100-0000-4000-8000-0000000000e9', 'd0c20100-0000-4000-8000-0000000000ea', 'd0c20100-0000-4000-8000-0000000000eb', 'd0c20100-0000-4000-8000-0000000000ec', 'd0c20100-0000-4000-8000-0000000000ed');
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source) values
  ('d0c20100-0000-4000-8000-0000000000e8', '2026-01-05', '2026-03-10', 'resigned', 'manual'),
  ('d0c20100-0000-4000-8000-0000000000e9', '2026-01-01', '2026-09-29', 'resigned', 'manual'),
  ('d0c20100-0000-4000-8000-0000000000ea', '2026-01-20', '2026-05-27', 'resigned', 'xls_import'),
  ('d0c20100-0000-4000-8000-0000000000ec', '2026-02-28', '2026-03-31', 'resigned', 'manual'),
  ('d0c20100-0000-4000-8000-0000000000ed', null, '2026-03-15', 'resigned', 'xls_import');
-- G11 has no episode row at all.

delete from public.employees_status_audit
 where employee_id in ('d0c20100-0000-4000-8000-0000000000e9', 'd0c20100-0000-4000-8000-0000000000ea', 'd0c20100-0000-4000-8000-0000000000eb');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_at) values
  ('d0c20100-0000-4000-8000-0000000000e9', 'on_duty', 'resigned', '2026-10-02 10:00:00+08'),
  ('d0c20100-0000-4000-8000-0000000000ea', 'on_duty', 'resigned', '2026-04-25 10:00:00+08'),
  ('d0c20100-0000-4000-8000-0000000000eb', 'on_duty', 'resigned', '2026-04-20 10:00:00+08');

-- G1's status history: the audit trigger fires on UPDATE only, so write the row the movement flow would have written.
delete from public.employees_status_audit where employee_id = 'd0c20100-0000-4000-8000-0000000000e1';
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_at) values
  ('d0c20100-0000-4000-8000-0000000000e1', 'on_duty', 'resigned', '2026-04-15 10:00:00+08');

-- Pending renewals (G3 nbi_clearance, G7 security_license).
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by) values
  ('d0c20100-0000-4000-8000-0000000000f3', 'd0c20100-0000-4000-8000-0000000000e3',
   (select id from public.document_types where key = 'nbi_clearance'), 'pending', '2027-03-05', 'pgtap/edh-g3.pdf', 'd0c20100-0000-4000-8000-0000000000a1'),
  ('d0c20100-0000-4000-8000-0000000000f7', 'd0c20100-0000-4000-8000-0000000000e7',
   (select id from public.document_types where key = 'security_license'), 'pending', '2027-02-01', 'pgtap/edh-g7.pdf', 'd0c20100-0000-4000-8000-0000000000a1');

insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  ('d0c20100-0000-4000-8000-0000000000e1', (select id from public.document_types where key = 'neuro_psych'),       '2026-02-10', null),
  ('d0c20100-0000-4000-8000-0000000000e2', (select id from public.document_types where key = 'drug_test'),         '2026-01-05', null),
  ('d0c20100-0000-4000-8000-0000000000e3', (select id from public.document_types where key = 'nbi_clearance'),     '2026-03-05', 'd0c20100-0000-4000-8000-0000000000f3'),
  ('d0c20100-0000-4000-8000-0000000000e4', (select id from public.document_types where key = 'police_clearance'),  '2026-11-15', null),
  ('d0c20100-0000-4000-8000-0000000000e5', (select id from public.document_types where key = 'neuro_psych'),       '2026-01-02', null),
  ('d0c20100-0000-4000-8000-0000000000e7', (select id from public.document_types where key = 'security_license'),  null,         'd0c20100-0000-4000-8000-0000000000f7'),
  ('d0c20100-0000-4000-8000-0000000000e8', (select id from public.document_types where key = 'medical_cert'),       '2026-01-01', null),
  ('d0c20100-0000-4000-8000-0000000000e9', (select id from public.document_types where key = 'chest_xray'),         '2026-01-01', null),
  ('d0c20100-0000-4000-8000-0000000000ea', (select id from public.document_types where key = 'barangay_clearance'), '2026-01-01', null),
  ('d0c20100-0000-4000-8000-0000000000eb', (select id from public.document_types where key = 'drug_test'),          '2026-01-01', null),
  ('d0c20100-0000-4000-8000-0000000000ec', (select id from public.document_types where key = 'neuro_psych'),        '2026-01-01', null),
  ('d0c20100-0000-4000-8000-0000000000ed', (select id from public.document_types where key = 'nbi_clearance'),       '2026-01-01', null);

-- G4's two renewals (police_clearance has a 6-month validity): the first lapsed 01-31 and the renewed doc was issued ~02-28
-- (new_expiry - 6 months); the second lapsed 04-30 and was issued ~05-15. created_at orders them: the LATEST is the second.
insert into public.doc201_import_batches (id, status) values ('d0c20100-0000-4000-8000-0000000000ba', 'committed'), ('d0c20100-0000-4000-8000-0000000000bb', 'committed');
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at) values
  ('d0c20100-0000-4000-8000-0000000000ba', 'd0c20100-0000-4000-8000-0000000000e4', (select id from public.document_types where key = 'police_clearance'),
   'renewed', '2026-01-31', '2026-08-31', '2026-03-01 09:00:00+08'),
  ('d0c20100-0000-4000-8000-0000000000bb', 'd0c20100-0000-4000-8000-0000000000e4', (select id from public.document_types where key = 'police_clearance'),
   'renewed', '2026-04-30', '2026-11-15', '2026-05-20 09:00:00+08');

-- one DA count for (month, doc key) from the history function, as of the fixed clock
create function pg_temp.hc(p_month text, p_key text) returns bigint language sql stable as $$
  select coalesce((select h.expired_count
                     from public.doc201_expired_history('2026-01-01', '2026-06-20', 'd0c20100-0000-4000-8000-000000000001') h
                    where h.month = p_month and h.doc_key = p_key), 0)
$$;

-- DC's count for (month, doc key) from the history function, and for an arbitrary cutoff from the as-of function
create function pg_temp.dc(p_month text, p_key text) returns bigint language sql stable as $$
  select coalesce((select h.expired_count
                     from public.doc201_expired_history('2026-01-01', '2026-06-20', 'd0c20100-0000-4000-8000-000000000003') h
                    where h.month = p_month and h.doc_key = p_key), 0)
$$;
create function pg_temp.ac(p_cutoff date, p_key text) returns bigint language sql stable as $$
  select coalesce((select a.expired_count
                     from public.doc201_expired_counts_asof(p_cutoff, 'd0c20100-0000-4000-8000-000000000003') a
                    where a.doc_key = p_key), 0)
$$;

-- ---- 1. status as of the month-end, not today's -----------------------------------------------------------------------
select is(pg_temp.hc('2026-03', 'neuro_psych'), 1::bigint, '1a. a guard who resigned in April still counts in March');
select is(pg_temp.hc('2026-04', 'neuro_psych'), 0::bigint, '1b. ...and is gone from April (the status audit says resigned before the cutoff)');

-- ---- 2. employment start ------------------------------------------------------------------------------------------------------
select is(pg_temp.hc('2026-03', 'drug_test'), 0::bigint, '2a. a guard whose employment starts 2026-04-10 is not counted in March');
select is(pg_temp.hc('2026-04', 'drug_test'), 1::bigint, '2b. ...and is counted from April');

-- ---- 3. pending-renewal docs --------------------------------------------------------------------------------------------
select is(pg_temp.hc('2026-03', 'nbi_clearance'), 1::bigint, '3a. a doc awaiting renewal verification counts in a closed month');
select is(pg_temp.hc('2026-06', 'nbi_clearance'), 0::bigint, '3b. ...but not in the current month (it matches the live Expired card)');
select is(pg_temp.hc('2026-06', 'lesc'), 1::bigint, '3c. LESC keeps its pending guard in the current month (G7 out, G6 in)');
select is(pg_temp.hc('2026-05', 'lesc'), 2::bigint, '3d. ...and counts both in a closed month');

-- ---- 4. a doc renewed twice ----------------------------------------------------------------------------------------------
select is(pg_temp.hc('2026-01', 'police_clearance'), 1::bigint, '4a. renewed-twice doc counts in the FIRST lapsed month (Jan)');
select is(pg_temp.hc('2026-04', 'police_clearance'), 1::bigint, '4b. ...and in the SECOND (Apr)');
select is(pg_temp.hc('2026-02', 'police_clearance') + pg_temp.hc('2026-03', 'police_clearance') + pg_temp.hc('2026-05', 'police_clearance'), 0::bigint,
  '4c. ...and in no month between the lapses');

-- ---- full DA series, unfrozen: Jan..May as-of, June live ------------------------------------------------------------------
select results_eq(
  $$ select month, doc_key, expired_count from public.doc201_expired_history('2026-01-01', '2026-06-20', 'd0c20100-0000-4000-8000-000000000001') $$,
  $$ values ('2026-01'::text, 'police_clearance'::text, 1::bigint),
            ('2026-02', 'lesc', 1), ('2026-02', 'neuro_psych', 1),
            ('2026-03', 'lesc', 2), ('2026-03', 'nbi_clearance', 1), ('2026-03', 'neuro_psych', 1),
            ('2026-04', 'drug_test', 1), ('2026-04', 'lesc', 2), ('2026-04', 'nbi_clearance', 1), ('2026-04', 'police_clearance', 1),
            ('2026-05', 'drug_test', 1), ('2026-05', 'lesc', 2), ('2026-05', 'nbi_clearance', 1),
            ('2026-06', 'drug_test', 1), ('2026-06', 'lesc', 1) $$,
  '5a. the unfrozen DA series is exactly the expected as-of reconstruction + live current month');

-- an unfrozen closed month recomputes: move G2's episode start past April and April's drug_test falls out, then restore
update public.employee_employment_episodes set start_date = '2026-06-01' where employee_id = 'd0c20100-0000-4000-8000-0000000000e2';
select is(pg_temp.hc('2026-04', 'drug_test'), 0::bigint, '5b. an unfrozen closed month reflects the as-of compute (G2 hired later -> April drops)');
update public.employee_employment_episodes set start_date = '2026-04-10' where employee_id = 'd0c20100-0000-4000-8000-0000000000e2';

-- ---- 10. who was employed at the cutoff comes from the episodes (rehires, effective dates), the audit only as a fallback ------------
select results_eq(
  $$ select m, pg_temp.dc(m, 'medical_cert') from (values ('2026-01'), ('2026-02'), ('2026-03'), ('2026-04'), ('2026-05')) v(m) order by 1 $$,
  $$ values ('2026-01'::text, 1::bigint), ('2026-02', 1), ('2026-03', 0), ('2026-04', 0), ('2026-05', 1) $$,
  '10a. a rehired guard counts in the months of the earlier stint (Jan, Feb), not in the gap (Mar, Apr), and again once rehired (May)');
select results_eq(
  $$ select m, pg_temp.dc(m, 'lesc') from (values ('2026-01'), ('2026-02'), ('2026-03'), ('2026-04'), ('2026-05')) v(m) order by 1 $$,
  $$ values ('2026-01'::text, 1::bigint), ('2026-02', 1), ('2026-03', 0), ('2026-04', 0), ('2026-05', 1) $$,
  '10b. ...and the LESC arm follows the same membership');
select results_eq(
  $$ select pg_temp.ac('2026-09-01', 'chest_xray'), pg_temp.ac('2026-10-01', 'chest_xray') $$,
  $$ values (1::bigint, 0::bigint) $$,
  '10c. an exit effective 29 Sep but encoded 2 Oct counts at the August month-end and NOT at September month-end (effective date, not encode time)');
select results_eq(
  $$ select pg_temp.ac('2026-09-01', 'lesc'), pg_temp.ac('2026-10-01', 'lesc') $$,
  $$ values (1::bigint, 1::bigint) $$,
  '10d. ...and the rehired LESC guard (open stint) is still counted in both September cutoffs');
select results_eq(
  $$ select m, pg_temp.dc(m, 'barangay_clearance') from (values ('2026-01'), ('2026-02'), ('2026-03'), ('2026-04'), ('2026-05')) v(m) order by 1 $$,
  $$ values ('2026-01'::text, 1::bigint), ('2026-02', 1), ('2026-03', 1), ('2026-04', 0), ('2026-05', 0) $$,
  '10e. an undated (bulk-import) exit falls back to the status audit: counted until the audit says resigned (April), not until the placeholder date');
select results_eq(
  $$ select m, pg_temp.dc(m, 'drug_test') from (values ('2026-01'), ('2026-02'), ('2026-03'), ('2026-04'), ('2026-05')) v(m) order by 1 $$,
  $$ values ('2026-01'::text, 0::bigint), ('2026-02', 1), ('2026-03', 1), ('2026-04', 0), ('2026-05', 0) $$,
  '10f. a guard with no episode falls back to start_date (Feb) and the status audit (gone from April)');
select results_eq(
  $$ select m, pg_temp.dc(m, 'neuro_psych') from (values ('2026-01'), ('2026-02'), ('2026-03'), ('2026-04')) v(m) order by 1 $$,
  $$ values ('2026-01'::text, 0::bigint), ('2026-02', 1), ('2026-03', 1), ('2026-04', 0) $$,
  '10h. boundary: employed on the month-end day itself counts (starts Feb 28 -> in Feb; last day Mar 31 -> still in Mar, gone in Apr)');
select is(
  (select count(*)::int from public.employee_employment_episodes where employee_id = 'd0c20100-0000-4000-8000-0000000000eb'), 0,
  '10g. positive control: the fallback guard really has no episode');

-- ---- by-detachment totals = per-detachment sum of the 3-arg function (unfrozen path) ---------------------------------------
select results_eq(
  $$ select det_id, month, expired_count
       from public.doc201_expired_history_by_detachment('2026-01-01', '2026-06-20')
      where det_id in ('d0c20100-0000-4000-8000-000000000001', 'd0c20100-0000-4000-8000-000000000002')
      order by 1, 2 $$,
  $$ select d.id, h.month, sum(h.expired_count)::bigint
       from (values ('d0c20100-0000-4000-8000-000000000001'::uuid), ('d0c20100-0000-4000-8000-000000000002'::uuid)) d(id)
       cross join lateral public.doc201_expired_history('2026-01-01', '2026-06-20', d.id) h
      group by d.id, h.month
      order by 1, 2 $$,
  '7a. by_detachment totals equal the per-detachment sum of doc201_expired_history (unfrozen months)');

-- ---- 8. the current month equals the live Expired-by-detachment league -----------------------------------------------------
select results_eq(
  $$ select doc_key, expired_count from public.doc201_expired_history('2026-06-01', '2026-06-20') where month = '2026-06' order by 1 $$,
  $$ select j.key, sum(j.value::bigint)::bigint
       from public.doc201_expired_by_detachment('2026-06-20') d
       cross join lateral jsonb_each_text(d.per_type) j
      group by j.key order by 1 $$,
  '8a. the current month equals doc201_expired_by_detachment per doc key, company-wide');
select is(
  (select sum(expired_count)::bigint from public.doc201_expired_history('2026-06-01', '2026-06-20') where month = '2026-06'),
  (select sum(expired_docs)::bigint from public.doc201_expired_by_detachment('2026-06-20')),
  '8b. ...and in total');

-- ---- the freeze ---------------------------------------------------------------------------------------------------------
select is(public.doc201_freeze_expired_history('2026-06-20'), 5, '5c. the freeze marks Jan..May (the five closed months before June)');
select is((select count(*)::int from public.doc201_expired_history_months where method = 'catch-up'), 5,
  '5d. frozen on 06-20, more than 3 days after each month closed -> all catch-up');
select is((select count(*)::int from public.doc201_expired_history_months where month >= '2026-06-01'), 0,
  '5e. the current month is never frozen');
select results_eq(
  $$ select month::text, doc_key, expired_count::bigint from public.doc201_expired_history_snapshots
      where detachment_id = 'd0c20100-0000-4000-8000-000000000001' and month < '2026-06-01'
      order by 1, 2 $$,
  $$ values ('2026-01-01'::text, 'police_clearance'::text, 1::bigint),
            ('2026-02-01', 'lesc', 1), ('2026-02-01', 'neuro_psych', 1),
            ('2026-03-01', 'lesc', 2), ('2026-03-01', 'nbi_clearance', 1), ('2026-03-01', 'neuro_psych', 1),
            ('2026-04-01', 'drug_test', 1), ('2026-04-01', 'lesc', 2), ('2026-04-01', 'nbi_clearance', 1), ('2026-04-01', 'police_clearance', 1),
            ('2026-05-01', 'drug_test', 1), ('2026-05-01', 'lesc', 2), ('2026-05-01', 'nbi_clearance', 1) $$,
  '5f. the snapshot rows are the as-of counts (non-zero only)');

select results_eq(
  $$ select month, doc_key, expired_count from public.doc201_expired_history('2026-01-01', '2026-06-20', 'd0c20100-0000-4000-8000-000000000001') $$,
  $$ values ('2026-01'::text, 'police_clearance'::text, 1::bigint),
            ('2026-02', 'lesc', 1), ('2026-02', 'neuro_psych', 1),
            ('2026-03', 'lesc', 2), ('2026-03', 'nbi_clearance', 1), ('2026-03', 'neuro_psych', 1),
            ('2026-04', 'drug_test', 1), ('2026-04', 'lesc', 2), ('2026-04', 'nbi_clearance', 1), ('2026-04', 'police_clearance', 1),
            ('2026-05', 'drug_test', 1), ('2026-05', 'lesc', 2), ('2026-05', 'nbi_clearance', 1),
            ('2026-06', 'drug_test', 1), ('2026-06', 'lesc', 1) $$,
  '5g. read from the snapshots, the DA series is unchanged');

-- by-detachment again, now reading frozen months
select results_eq(
  $$ select det_id, month, expired_count
       from public.doc201_expired_history_by_detachment('2026-01-01', '2026-06-20')
      where det_id in ('d0c20100-0000-4000-8000-000000000001', 'd0c20100-0000-4000-8000-000000000002')
      order by 1, 2 $$,
  $$ select d.id, h.month, sum(h.expired_count)::bigint
       from (values ('d0c20100-0000-4000-8000-000000000001'::uuid), ('d0c20100-0000-4000-8000-000000000002'::uuid)) d(id)
       cross join lateral public.doc201_expired_history('2026-01-01', '2026-06-20', d.id) h
      group by d.id, h.month
      order by 1, 2 $$,
  '7b. by_detachment totals equal the per-detachment sum of doc201_expired_history (frozen months)');

-- the underlying data now changes in every way that would move a recomputed closed month; the current month moves, closed ones do not
update public.employees set start_date = '2026-06-01' where id = 'd0c20100-0000-4000-8000-0000000000e2';
update public.employee_employment_episodes set start_date = '2026-06-01' where employee_id = 'd0c20100-0000-4000-8000-0000000000e2';
delete from public.employees_status_audit where employee_id = 'd0c20100-0000-4000-8000-0000000000e1';
update public.employee_document_records set pending_renewal_id = null where employee_id = 'd0c20100-0000-4000-8000-0000000000e3';
update public.employee_document_records set expiry_date = '2028-01-01' where employee_id = 'd0c20100-0000-4000-8000-0000000000e5';
delete from public.employee_document_events where employee_id = 'd0c20100-0000-4000-8000-0000000000e4';

select is(pg_temp.hc('2026-04', 'drug_test'), 1::bigint, '5h. a frozen month ignores the later start change (April drug_test stays 1)');
select is(pg_temp.hc('2026-03', 'neuro_psych'), 1::bigint, '5i. ...and the lost status audit (March neuro_psych stays 1)');
select is(pg_temp.hc('2026-01', 'police_clearance'), 1::bigint, '5j. ...and deleted renewal events (January police_clearance stays 1)');
select is(pg_temp.hc('2026-03', 'nbi_clearance'), 1::bigint, '5k. ...and a cleared pending marker (March nbi_clearance stays 1)');
select is(pg_temp.hc('2026-06', 'nbi_clearance'), 1::bigint, '5l. the current month does move (cleared pending marker -> the doc is now live backlog)');

-- ---- 6. idempotent, never rewrites a frozen month ------------------------------------------------------------------------
create temp table edh_before on commit drop as
  select md5(coalesce(string_agg(month::text || '|' || coalesce(detachment_id::text, '-') || '|' || doc_key || '|' || expired_count::text,
                                 ',' order by month, doc_key, coalesce(detachment_id::text, '-')), '')) as h,
         (select string_agg(month::text || method || frozen_at::text, ',' order by month) from public.doc201_expired_history_months) as m
    from public.doc201_expired_history_snapshots;
select is(public.doc201_freeze_expired_history('2026-06-20'), 0, '6a. re-running the freeze freezes nothing new');
select is(
  (select md5(coalesce(string_agg(month::text || '|' || coalesce(detachment_id::text, '-') || '|' || doc_key || '|' || expired_count::text,
                                  ',' order by month, doc_key, coalesce(detachment_id::text, '-')), ''))
     from public.doc201_expired_history_snapshots),
  (select h from edh_before),
  '6b. ...and rewrites no snapshot row although the data changed');
select is(
  (select string_agg(month::text || method || frozen_at::text, ',' order by month) from public.doc201_expired_history_months),
  (select m from edh_before),
  '6c. ...and no marker row');
select is(public.doc201_freeze_expired_history('2026-07-02'), 1, '6d. a later run freezes only the newly closed month (June)');
select is((select method from public.doc201_expired_history_months where month = '2026-06-01'), 'month-end',
  '6e. frozen within 3 days of the month closing -> month-end');
select is(
  (select md5(coalesce(string_agg(month::text || '|' || coalesce(detachment_id::text, '-') || '|' || doc_key || '|' || expired_count::text,
                                  ',' order by month, doc_key, coalesce(detachment_id::text, '-')), ''))
     from public.doc201_expired_history_snapshots where month < '2026-06-01'),
  (select h from edh_before),
  '6f. ...and Jan..May snapshots are byte-identical after it');
select throws_ok(
  $$ insert into public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count)
     values ('2026-01-01', 'd0c20100-0000-4000-8000-000000000001', 'police_clearance', 7) $$,
  '23505', null, '6g. the unique index refuses a second row for the same (month, doc key, detachment)');
select throws_ok(
  $$ insert into public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count)
     values ('2026-01-01', null, 'lesc', 1), ('2026-01-01', null, 'lesc', 1) $$,
  '23505', null, '6h. ...also for the NULL detachment (coalesce in the index)');

-- ---- 9. who can do what ---------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_freeze_expired_history(date)', 'EXECUTE'),
  '9a. the freeze is executable by service_role only');
select ok(not has_function_privilege('anon', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE'),
  '9b. the as-of function is closed to anon, open to signed-in callers');
select ok(not has_table_privilege('authenticated', 'public.doc201_expired_history_months', 'INSERT, UPDATE, DELETE, TRUNCATE')
          and not has_table_privilege('authenticated', 'public.doc201_expired_history_snapshots', 'INSERT, UPDATE, DELETE, TRUNCATE')
          and not has_table_privilege('anon', 'public.doc201_expired_history_months', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
          and not has_table_privilege('anon', 'public.doc201_expired_history_snapshots', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'),
  '9c. neither table is writable by a session role or reachable by anon');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c20100-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.doc201_freeze_expired_history('2026-09-20') $$, '42501', null, '9d. an admin session cannot execute the freeze');
select throws_ok($$ insert into public.doc201_expired_history_months (month, method) values ('2026-12-01', 'catch-up') $$, '42501', null,
  '9e. an admin session cannot insert a marker');
select throws_ok($$ delete from public.doc201_expired_history_snapshots $$, '42501', null, '9f. ...or delete snapshots');
select cmp_ok((select count(*)::int from public.doc201_expired_history_snapshots), '>', 0, '9g. positive control: an admin reads snapshot rows');
select cmp_ok((select count(*)::int from public.doc201_expired_history_months), '>', 0, '9h. ...and marker rows');

select set_config('request.jwt.claims', '{"sub":"d0c20100-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select cmp_ok((select count(*)::int from public.doc201_expired_history_snapshots), '>', 0, '9i. a supervisor reads snapshot rows (the edr_read audience)');

select set_config('request.jwt.claims', '{"sub":"d0c20100-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is((select count(*)::int from public.doc201_expired_history_snapshots), 0, '9j. a guard reads no snapshot rows');
select is((select count(*)::int from public.doc201_expired_history_months), 0, '9k. ...and no marker rows');

set local role anon;
select throws_ok($$ select public.doc201_freeze_expired_history('2026-09-20') $$, '42501', null, '9l. anon cannot execute the freeze');
select throws_ok($$ select count(*) from public.doc201_expired_history_snapshots $$, '42501', null, '9m. anon cannot read the snapshots');
reset role;

-- ---- 10 (cont.) a closed episode with no start_date but a real exit date (xls_import never knew the start) ---------------------------
select is(pg_temp.ac('2026-03-01', 'nbi_clearance'), 1::bigint, '10i. closed, no start_date, real exit 2026-03-15: counted at the Feb month-end');
select is(pg_temp.ac('2026-04-01', 'nbi_clearance'), 0::bigint, '10j. ...and not at the Mar month-end (the exit date is before it)');
select is(pg_temp.ac('2026-03-16', 'nbi_clearance'), 1::bigint, '10k. ...but the exit day itself counts (cutoff 03-16 = last day 03-15, the stock-series convention)');

select * from finish();
rollback;
