-- Proof for 20270117120500 (#2697): document register read scope. Run by `supabase test db`; everything rolls back, synthetic fixtures only.
-- One matrix: for every reader, WHICH guards' rows each surface returns. A wrong rule shows as a wrong list, never a silent zero.
--   surfaces: records (edr_read), audit (edr_audit_read), scan history, import events, scans (storage SELECT: <emp>/<type>/f and renewals/<emp>/<key>/f)
--   deny:  supervisor of A -> guards of A2 / B (every surface); plain and inactive accounts -> everything; SA -> a guard of another client;
--          a dismissed employee's leftover assignment; an ambiguous login (primary of one employee, alias of another) -> only the primary's scope;
--          expired / revoked coverage; a malformed scan name (flat or without a document folder); a supervisor with an SA link -> deleting a same-client scan;
--          a letter audit row / letter scan -> everyone but the admin tier; a guard -> scans (no self SELECT on storage); a name that maps to no guard -> admin only
--   #2985: a 60-day grant inserts, a 61-day one is refused; the one-time sweep (re-run here) revokes a non-admin grant whose granter has no standing supervisor link (access gone); an admin-made grant and still-linked grants stay
--   HR-only types (20270306102000): in-scope supervisor / SA -> nothing on any surface; admin tier and the guard's own rows -> yes; existing types unchanged
--   HR-only scan folder (same file): a record of an HR-only type takes a scan from its own folder only, and no record takes one from another
--     HR-only type's folder, on insert, type change and file change
--   closing a type to HR only (20270311110000): refused while a scan of it, or one in its folder (record, unpurged old scan, renewal
--     submission outside its renewals/ folder), would stay readable outside HR; a clean type closes and the supervisor loses its scan;
--     opening and other edits pass. No type's key can change, open or closed: after a rename, a close would leave an uploaded, not yet
--     submitted renewal scan outside the read rule. A transaction that is not READ COMMITTED cannot close, nor write a record scan or a renewal submission
--   renewal submission writes (same file): for an HR-only type a new or repointed scan path outside renewals/<emp>/<key>/ is refused; a
--     status change of an older row and an open type are not checked
--   renewal scans of an HR-only type (same file): renewals/<emp>/<key>/f (the licence: lesc), folder or catalog key in any case -> in-scope
--     supervisor / SA nothing, admin tier yes; open types' renewal scans unchanged
--   allow: admin tier all; supervisor of A -> A; SA assigned to A1 -> A and A2 (same client); guard -> own rows; a lone alias login -> its employee's scope;
--          covering supervisor -> the covered detachment; an sa-role account with a plain link -> that detachment
begin;
create extension if not exists pgtap with schema extensions;
select plan(169);
-- deletes the matching scans as the caller (the delete section at the end runs as a supervisor)
create function pg_temp.del_scans(p_like text) returns bigint language plpgsql as $f$
declare n bigint;
begin
  delete from storage.objects where bucket_id = 'employee-documents' and name like p_like;
  get diagnostics n = row_count;
  return n;
end $f$;
-- which fixture guards' register rows / scans the caller reads: the last three digits of the employee id (renewal-path scans prefixed r:)
create function pg_temp.seen_records() returns text language sql as
  $f$ select coalesce(string_agg(right(employee_id::text, 3), ',' order by employee_id), '') from public.employee_document_records where employee_id::text like 'd0c2e000-%' $f$;
create function pg_temp.seen_scans() returns text language sql as
  $f$ select coalesce(string_agg(t, ',' order by t collate "C"), '') from (
        select case when name like 'renewals/%' then 'r:' else '' end || regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t
          from storage.objects where bucket_id = 'employee-documents' and (name like 'd0c2e000-%' or name like 'renewals/d0c2e000-%')) x $f$;

insert into auth.users (id, email, aud, role)
select ('d0c2e000-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid, 'pgtap-drs-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 17) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'],      status = 'active',   full_name = 'DRS Admin'  where id = 'd0c2e000-0000-4000-b000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'DRS SupA'   where id = 'd0c2e000-0000-4000-b000-000000000002';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'DRS SupB'   where id = 'd0c2e000-0000-4000-b000-000000000003';
update public.profiles set roles = array['sa'],         status = 'active',   full_name = 'DRS SA'     where id = 'd0c2e000-0000-4000-b000-000000000004';
update public.profiles set roles = array['guard'],      status = 'active',   full_name = 'DRS GuardA' where id = 'd0c2e000-0000-4000-b000-000000000005';
update public.profiles set roles = array['guard'],      status = 'active',   full_name = 'DRS Plain'  where id = 'd0c2e000-0000-4000-b000-000000000007';
update public.profiles set roles = array['supervisor'], status = 'inactive', full_name = 'DRS Inact'  where id = 'd0c2e000-0000-4000-b000-000000000008';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'DRS SupSA'  where id = 'd0c2e000-0000-4000-b000-000000000009';
update public.profiles set roles = array['sa'],         status = 'active',   full_name = 'DRS Ambig'  where id = 'd0c2e000-0000-4000-b000-00000000000a';
update public.profiles set roles = array['sa'],         status = 'active',   full_name = 'DRS Alias'  where id = 'd0c2e000-0000-4000-b000-00000000000b';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'DRS Gone'   where id = 'd0c2e000-0000-4000-b000-00000000000c';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'DRS Cover'  where id = 'd0c2e000-0000-4000-b000-00000000000d';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'DRS CovOld' where id = 'd0c2e000-0000-4000-b000-00000000000e';
update public.profiles set roles = array['sa'],         status = 'active',   full_name = 'DRS SaLink' where id = 'd0c2e000-0000-4000-b000-00000000000f';
update public.profiles set roles = array['sa'],         status = 'active',   full_name = 'DRS SaSelf' where id = 'd0c2e000-0000-4000-b000-000000000010';
update public.profiles set roles = array['super_admin'], status = 'active', full_name = 'DRS Super' where id = 'd0c2e000-0000-4000-b000-000000000011';

insert into public.clients (id, name) values ('d0c2e000-0000-4000-8000-0000000000c1', 'pgTAP DRS client 1'), ('d0c2e000-0000-4000-8000-0000000000c2', 'pgTAP DRS client 2');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c2e000-0000-4000-8000-000000000001', 'pgTAP DRS A1', 'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d0c2e000-0000-4000-8000-000000000002', 'pgTAP DRS A2', 'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d0c2e000-0000-4000-8000-000000000003', 'pgTAP DRS B',  'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c2', '2025-01-01'),
  -- one Security Assistant per detachment: client 1's other SAs sit on their own (guard-less) detachments
  ('d0c2e000-0000-4000-8000-000000000004', 'pgTAP DRS A3', 'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d0c2e000-0000-4000-8000-000000000005', 'pgTAP DRS A4', 'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d0c2e000-0000-4000-8000-000000000006', 'pgTAP DRS A5', 'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d0c2e000-0000-4000-8000-000000000007', 'pgTAP DRS A6', 'NCR', 'Pgtap City', 'd0c2e000-0000-4000-8000-0000000000c1', '2025-01-01');

-- employees: 1 supervisor A, 2 supervisor B, 3 SA (assigned A1), 4 inactive supervisor (A1), 5 guard A (A1, has an account), 6 guard A2, 7 guard B
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id) values
  ('d0c2e000-0000-4000-9000-000000000001', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-supa',  'd0c2e000-0000-4000-b000-000000000002'),
  ('d0c2e000-0000-4000-9000-000000000002', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000003', 'pgtap', 'drs-supb',  'd0c2e000-0000-4000-b000-000000000003'),
  ('d0c2e000-0000-4000-9000-000000000003', 'sa',    'on_duty', 'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-sa',    'd0c2e000-0000-4000-b000-000000000004'),
  ('d0c2e000-0000-4000-9000-000000000004', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-inact', 'd0c2e000-0000-4000-b000-000000000008'),
  ('d0c2e000-0000-4000-9000-000000000005', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-ga',    'd0c2e000-0000-4000-b000-000000000005'),
  ('d0c2e000-0000-4000-9000-000000000006', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000002', 'pgtap', 'drs-ga2',   null),
  ('d0c2e000-0000-4000-9000-000000000007', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000003', 'pgtap', 'drs-gb',    null);
-- 8 a supervisor whose only link is a Security Assistant one (A3, client 1); 9 + 10 an ambiguous login (u10 is the primary account of 9 AND an alias of 10, who is an SA at A4; the
-- one-holder trigger blocks NEW overlaps but keeps existing ones, so the fixture steps around it); 11 holds u11 only as an alias; 12 dismissed with a
-- leftover Supervisor link at A1; 13 + 14 covering supervisors (live / revoked + ended); 15 an sa-role account with a plain 'Supervisor' link at B
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id, linked_user_ids) values
  ('d0c2e000-0000-4000-9000-000000000008', 'guard', 'on_duty',   'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-supsa', 'd0c2e000-0000-4000-b000-000000000009', '{}'::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000009', 'sa',    'on_duty',   'd0c2e000-0000-4000-8000-000000000003', 'pgtap', 'drs-ambp',  'd0c2e000-0000-4000-b000-00000000000a', '{}'::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000010', 'sa',    'on_duty',   'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-amba',  null, array['d0c2e000-0000-4000-b000-00000000000a']::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000011', 'sa',    'on_duty',   'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-alias', null, array['d0c2e000-0000-4000-b000-00000000000b']::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000012', 'guard', 'dismissed', 'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-gone',  'd0c2e000-0000-4000-b000-00000000000c', '{}'::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000013', 'guard', 'on_duty',   'd0c2e000-0000-4000-8000-000000000003', 'pgtap', 'drs-cov',   'd0c2e000-0000-4000-b000-00000000000d', '{}'::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000014', 'guard', 'on_duty',   'd0c2e000-0000-4000-8000-000000000003', 'pgtap', 'drs-covold','d0c2e000-0000-4000-b000-00000000000e', '{}'::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000015', 'sa',    'on_duty',   'd0c2e000-0000-4000-8000-000000000003', 'pgtap', 'drs-salink','d0c2e000-0000-4000-b000-00000000000f', '{}'::uuid[]),
  -- 16: an SA (primary u16, SA link at A6) who is ALSO a legacy alias on guard 17 at A2 (same client)
  ('d0c2e000-0000-4000-9000-000000000016', 'sa',    'on_duty',   'd0c2e000-0000-4000-8000-000000000007', 'pgtap', 'drs-saself','d0c2e000-0000-4000-b000-000000000010', '{}'::uuid[]),
  ('d0c2e000-0000-4000-9000-000000000017', 'guard', 'on_duty',   'd0c2e000-0000-4000-8000-000000000002', 'pgtap', 'drs-alg',   null, array['d0c2e000-0000-4000-b000-000000000010']::uuid[]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000001', 'Supervisor'),
  ('d0c2e000-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000002', 'Supervisor'),
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000003', 'Security Assistant'),
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000004', 'Supervisor'),
  ('d0c2e000-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000008', 'Security Assistant'),
  ('d0c2e000-0000-4000-8000-000000000005', 'd0c2e000-0000-4000-9000-000000000010', 'Security Assistant'),
  ('d0c2e000-0000-4000-8000-000000000006', 'd0c2e000-0000-4000-9000-000000000011', 'Security Assistant'),
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000012', 'Supervisor'),
  ('d0c2e000-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000015', 'Supervisor'),
  ('d0c2e000-0000-4000-8000-000000000007', 'd0c2e000-0000-4000-9000-000000000016', 'Security Assistant');
-- 13: covers A2 today; 14: a revoked cover of A1 and an ended cover of A1 (both out)
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  ('d0c2e000-0000-4000-8000-000000000002', 'd0c2e000-0000-4000-9000-000000000013', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, null),
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000014', (now() at time zone 'Asia/Manila')::date - 3, (now() at time zone 'Asia/Manila')::date + 3, now()),
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000014', (now() at time zone 'Asia/Manila')::date - 3, (now() at time zone 'Asia/Manila')::date - 1, null);

-- pgtap_drs stands for an existing type (open to the in-scope supervisor): a new type is HR-only unless said otherwise
insert into public.document_types (id, key, label, requires_expiry, hr_only) values ('d0c2e000-0000-4000-8000-00000000a001', 'pgtap_drs', 'pgTAP DRS', true, false);
create temp table drs_ids as select id as letter from public.document_types where key = 'resignation_letter';
grant select on drs_ids to authenticated;

-- one record, one history row, one event, two scans per guard (A = d0c2e000-0000-4000-9000-000000000005, A2 = d0c2e000-0000-4000-9000-000000000006, B = d0c2e000-0000-4000-9000-000000000007); the record insert writes the audit row
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date, file_path, file_name, file_size, mime_type)
select e, 'd0c2e000-0000-4000-8000-00000000a001', '2027-06-01', '2026-01-01', 'drs/' || t, 'f.pdf', 10, 'application/pdf'
  from (values ('d0c2e000-0000-4000-9000-000000000005'::uuid, 'A'), ('d0c2e000-0000-4000-9000-000000000006'::uuid, 'A2'), ('d0c2e000-0000-4000-9000-000000000007'::uuid, 'B')) v(e, t);
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date, file_path, file_name, file_size, mime_type)
select e, 'd0c2e000-0000-4000-8000-00000000a001', '2027-06-01', '2026-01-01', 'drs/' || e, 'f.pdf', 10, 'application/pdf'
  from (values ('d0c2e000-0000-4000-9000-000000000009'::uuid), ('d0c2e000-0000-4000-9000-000000000010'::uuid)) v(e);
insert into public.doc201_scan_history (employee_id, file_path, reason)
select e, 'drs/h-' || t, 'replaced' from (values ('d0c2e000-0000-4000-9000-000000000005'::uuid, 'A'), ('d0c2e000-0000-4000-9000-000000000006'::uuid, 'A2'), ('d0c2e000-0000-4000-9000-000000000007'::uuid, 'B')) v(e, t);
insert into public.doc201_import_batches (id, status) values ('d0c2e000-0000-4000-8000-0000000000b1', 'committed');
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, new_expiry)
select 'd0c2e000-0000-4000-8000-0000000000b1', e, 'd0c2e000-0000-4000-8000-00000000a001', 'renewed', '2027-06-01'
  from (values ('d0c2e000-0000-4000-9000-000000000005'::uuid), ('d0c2e000-0000-4000-9000-000000000006'::uuid), ('d0c2e000-0000-4000-9000-000000000007'::uuid)) v(e);
-- a letter audit row for guard A (the letter type is seeded; a letter record itself needs the filing machinery, the audit row is what is read)
insert into public.employee_document_records_audit (document_record_id, employee_id, op, new_row)
select 'd0c2e0ff-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000005', 'insert', jsonb_build_object('document_type_id', letter) from drs_ids;
insert into storage.objects (bucket_id, name)
select 'employee-documents', n from (values
  ('d0c2e000-0000-4000-9000-000000000005/d0c2e000-0000-4000-8000-00000000a001/A.pdf'), ('d0c2e000-0000-4000-9000-000000000006/d0c2e000-0000-4000-8000-00000000a001/A2.pdf'), ('d0c2e000-0000-4000-9000-000000000007/d0c2e000-0000-4000-8000-00000000a001/B.pdf'),
  ('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/A.pdf'), ('renewals/d0c2e000-0000-4000-9000-000000000006/pgtap_drs/A2.pdf'), ('renewals/d0c2e000-0000-4000-9000-000000000007/pgtap_drs/B.pdf'),
  ('junk/not-a-guard/J.pdf'),
  -- a guard's id but no document folder (flat), and a renewal path with no doc key: neither maps to a guard, so admin tier only
  ('d0c2e000-0000-4000-9000-000000000005/flat.pdf'), ('renewals/d0c2e000-0000-4000-9000-000000000005/rflat.pdf')) v(n);
insert into storage.objects (bucket_id, name) select 'employee-documents', 'd0c2e000-0000-4000-9000-000000000005/' || letter || '/L.pdf' from drs_ids;

-- ---- S. structure: the nine register policies carry one predicate (table name aside) and none is open ------------------------------
-- (permissive only: the HR-only types add a RESTRICTIVE policy beside some of them, proven by behaviour in section H)
select is((select count(distinct replace(replace(qual, t.tbl, 'T'), 'employee_id', 'C')) from pg_policies p join (values
    ('employee_document_records'), ('doc201_scan_history'), ('doc201_hard_copy_receipts'), ('doc201_license_changes'), ('doc201_license_scan_proofs'),
    ('doc201_license_versions'), ('doc201_renewal_submissions'), ('employee_document_events')) t(tbl) on p.tablename = t.tbl
  where p.schemaname = 'public' and p.cmd = 'SELECT' and p.permissive = 'PERMISSIVE'), 1::bigint, 'S1. the eight employee-keyed policies are one predicate, so no copy drifts');
select is((select count(*) from pg_policies where schemaname = 'public' and cmd = 'SELECT' and qual = 'true'
            and tablename in ('employee_document_records', 'employee_document_records_audit', 'doc201_scan_history', 'doc201_hard_copy_receipts', 'doc201_license_changes',
                              'doc201_license_scan_proofs', 'doc201_license_versions', 'doc201_renewal_submissions', 'employee_document_events')),
  0::bigint, 'S2. no register or sibling policy is USING (true)');
select ok((select qual from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'employee_documents_obj_select') like '%detachment_supervisors%'
          and (select qual from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'employee_documents_obj_select') like '%is_active_user%',
  'S3. the scan SELECT policy follows the detachment link and keeps the active gate');
select is((select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'employee_documents_obj_select'), 1::bigint, 'S4. one scan SELECT policy');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), 'A,A2,B', 'admin: records -> [A,A2,B] (an admin-tier account reads every guard (records, audit incl. the letter row, history, events, every scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), 'A,A2,B,L', 'admin: audit -> [A,A2,B,L] (an admin-tier account reads every guard (records, audit incl. the letter row, history, events, every scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), 'A,A2,B', 'admin: scan history -> [A,A2,B] (an admin-tier account reads every guard (records, audit incl. the letter row, history, events, every scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), 'A,A2,B', 'admin: import events -> [A,A2,B] (an admin-tier account reads every guard (records, audit incl. the letter row, history, events, every scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), 'A,A2,B,flat,J,L', 'admin: scans -> [A,A2,B,flat,J,L] (an admin-tier account reads every guard (records, audit incl. the letter row, history, events, every scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), 'A,A2,B,rflat', 'admin: renewal-path scans -> [A,A2,B,rflat] (an admin-tier account reads every guard (records, audit incl. the letter row, history, events, every scan))');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), 'A', 'supervisor of A: records -> [A] (a supervisor of detachment A reads only guard A (never A2 or B, never the letter row or letter scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), 'A', 'supervisor of A: audit -> [A] (a supervisor of detachment A reads only guard A (never A2 or B, never the letter row or letter scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), 'A', 'supervisor of A: scan history -> [A] (a supervisor of detachment A reads only guard A (never A2 or B, never the letter row or letter scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), 'A', 'supervisor of A: import events -> [A] (a supervisor of detachment A reads only guard A (never A2 or B, never the letter row or letter scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), 'A', 'supervisor of A: scans -> [A] (a supervisor of detachment A reads only guard A (never A2 or B, never the letter row or letter scan))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), 'A', 'supervisor of A: renewal-path scans -> [A] (a supervisor of detachment A reads only guard A (never A2 or B, never the letter row or letter scan))');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), 'B', 'supervisor of B: records -> [B] (a supervisor of detachment B reads only guard B)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), 'B', 'supervisor of B: audit -> [B] (a supervisor of detachment B reads only guard B)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), 'B', 'supervisor of B: scan history -> [B] (a supervisor of detachment B reads only guard B)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), 'B', 'supervisor of B: import events -> [B] (a supervisor of detachment B reads only guard B)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), 'B', 'supervisor of B: scans -> [B] (a supervisor of detachment B reads only guard B)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), 'B', 'supervisor of B: renewal-path scans -> [B] (a supervisor of detachment B reads only guard B)');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), 'A,A2', 'McDo SA (assigned A1): records -> [A,A2] (a SA assigned to A1 reads every guard of the same client (A, A2) and none of another client (B))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), 'A,A2', 'McDo SA (assigned A1): audit -> [A,A2] (a SA assigned to A1 reads every guard of the same client (A, A2) and none of another client (B))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), 'A,A2', 'McDo SA (assigned A1): scan history -> [A,A2] (a SA assigned to A1 reads every guard of the same client (A, A2) and none of another client (B))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), 'A,A2', 'McDo SA (assigned A1): import events -> [A,A2] (a SA assigned to A1 reads every guard of the same client (A, A2) and none of another client (B))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), 'A,A2', 'McDo SA (assigned A1): scans -> [A,A2] (a SA assigned to A1 reads every guard of the same client (A, A2) and none of another client (B))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), 'A,A2', 'McDo SA (assigned A1): renewal-path scans -> [A,A2] (a SA assigned to A1 reads every guard of the same client (A, A2) and none of another client (B))');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000007","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), '', 'plain account: records -> [] (a signed-in account with no document role and no employee row reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), '', 'plain account: audit -> [] (a signed-in account with no document role and no employee row reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), '', 'plain account: scan history -> [] (a signed-in account with no document role and no employee row reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), '', 'plain account: import events -> [] (a signed-in account with no document role and no employee row reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), '', 'plain account: scans -> [] (a signed-in account with no document role and no employee row reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), '', 'plain account: renewal-path scans -> [] (a signed-in account with no document role and no employee row reads nothing)');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000008","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), '', 'inactive supervisor of A: records -> [] (a deactivated supervisor of A reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), '', 'inactive supervisor of A: audit -> [] (a deactivated supervisor of A reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), '', 'inactive supervisor of A: scan history -> [] (a deactivated supervisor of A reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), '', 'inactive supervisor of A: import events -> [] (a deactivated supervisor of A reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), '', 'inactive supervisor of A: scans -> [] (a deactivated supervisor of A reads nothing)');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), '', 'inactive supervisor of A: renewal-path scans -> [] (a deactivated supervisor of A reads nothing)');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_records where employee_id::text like 'd0c2e000-%') x), 'A', 'guard A: records -> [A] (a guard reads only their own register rows, audit, history and events; no scans (no self SELECT on storage))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case when new_row->>'document_type_id' = (select letter::text from drs_ids) then 'L' else case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end end as t from public.employee_document_records_audit where document_record_id::text like 'd0c2e0ff-%' or employee_id::text like 'd0c2e000-%') x), 'A', 'guard A: audit -> [A] (a guard reads only their own register rows, audit, history and events; no scans (no self SELECT on storage))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.doc201_scan_history where employee_id::text like 'd0c2e000-%') x), 'A', 'guard A: scan history -> [A] (a guard reads only their own register rows, audit, history and events; no scans (no self SELECT on storage))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select case employee_id::text when 'd0c2e000-0000-4000-9000-000000000005' then 'A' when 'd0c2e000-0000-4000-9000-000000000006' then 'A2' when 'd0c2e000-0000-4000-9000-000000000007' then 'B' end as t from public.employee_document_events where employee_id::text like 'd0c2e000-%') x), 'A', 'guard A: import events -> [A] (a guard reads only their own register rows, audit, history and events; no scans (no self SELECT on storage))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name not like 'renewals/%' and (name like 'd0c2e000-%' or name like 'junk/%')) x), '', 'guard A: scans -> [] (a guard reads only their own register rows, audit, history and events; no scans (no self SELECT on storage))');
select is((select coalesce(string_agg(t, ',' order by t), '') from (select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%') x), '', 'guard A: renewal-path scans -> [] (a guard reads only their own register rows, audit, history and events; no scans (no self SELECT on storage))');
-- ---- the accounts the review found the rule too wide or too narrow for --------------------------------------------------------------
-- supervisor whose only link is a Security Assistant one at A1 (u9): reads the whole client (A, A2) but no other client
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000009","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '005,006,010', 'supervisor with an SA link (client 1): records -> [A,A2] (+ 010, an A1 SA)');
select is(pg_temp.seen_scans(), 'A,A2,r:A,r:A2', 'supervisor with an SA link (client 1): scans -> [A,A2] (no flat or folderless name, no letter)');
-- ambiguous login (u10: primary of employee 9 at B, alias of employee 10 who is an SA at A1): the primary employee wins, so nothing of A/A2, and
-- employee 10's own record is not "own" either; employee 9 has no assignment, so only their own row remains
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000a","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '009', 'ambiguous login: records -> only the primary employee''s own row (never the alias holder''s scope or row)');
select is(pg_temp.seen_scans(), '', 'ambiguous login: scans -> none');
-- lone alias (u11 is only in employee 11''s linked_user_ids): the alias is that employee, so the SA link counts
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000b","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '005,006,010', 'lone alias login: records -> the alias employee''s scope [A,A2] (+ 010)');
select is(pg_temp.seen_scans(), 'A,A2,r:A,r:A2', 'lone alias login: scans -> [A,A2]');
-- dismissed employee with a leftover Supervisor link at A1 (active profile): nothing
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000c","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '', 'dismissed employee''s leftover assignment: records -> []');
select is(pg_temp.seen_scans(), '', 'dismissed employee''s leftover assignment: scans -> []');
-- covering supervisor of A2 today: the covered detachment only
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000d","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '006', 'covering supervisor of A2: records -> [A2]');
select is(pg_temp.seen_scans(), 'A2,r:A2', 'covering supervisor of A2: scans -> [A2]');
-- a revoked cover and an ended cover of A1: nothing
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000e","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '', 'revoked / ended coverage: records -> []');
select is(pg_temp.seen_scans(), '', 'revoked / ended coverage: scans -> []');
-- sa-role account whose link is a plain Supervisor one at B (the lib/dtr-scope.ts rule: any link position): that detachment only, not the client of A
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000f","role":"authenticated"}', true);
select is(pg_temp.seen_records(), '007,009', 'sa-role account with a Supervisor-position link at B: records -> [B] (+ 009, the other guard at B)');
select is(pg_temp.seen_scans(), 'B,r:B', 'sa-role account with a Supervisor-position link at B: scans -> [B]');
-- deleting a renewal scan (policy employee_documents_renewals_delete: any active supervisor) also needs the scan to be VISIBLE to the caller, so the
-- narrowed SELECT scope narrows the delete: a supervisor deletes the renewal scans of their own detachment's guards only. (DELETE on storage.objects
-- needs storage.allow_delete_query, which only lifts Supabase's own guard trigger; the RLS policies still decide.)
select set_config('storage.allow_delete_query', 'true', true);
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000006/%') + pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000007/%'),
  0::bigint, 'supervisor A cannot delete the renewal scans of guards of another detachment (A2, B)');
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/%'),
  1::bigint, 'supervisor A deletes the renewal scan of a guard of their own detachment (A1)');
-- the supervisor whose only link is the SA one (A3) READS A2's scan (client-wide) but may not delete it: delete follows the link, not the read scope
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000009","role":"authenticated"}', true);
select is(pg_temp.seen_scans() like '%r:A2%', true, 'precondition: the SA-linked supervisor can read the A2 renewal scan') ;
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000006/%'),
  0::bigint, 'a supervisor with an SA link (client 1) cannot delete the renewal scan of an A2 guard they can read');
-- ---- the expiry report: a guard outside the caller's scope is not counted on the strength of a pending marker the caller cannot see ----
-- guard A (in scope, expired licence, no pending renewal) and guard B (other detachment, expired licence WITH a pending renewal record). Before the
-- fix the report for supervisor A counted B's licence: the employee row is open to every active user, the pending marker is not.
reset role;
update public.employees set license_expiry_date = (now() at time zone 'Asia/Manila')::date - 30 where id in ('d0c2e000-0000-4000-9000-000000000005', 'd0c2e000-0000-4000-9000-000000000007');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
select 'd0c2e0ee-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000007', id, 'd0c2e000-0000-4000-8000-000000000003', 'pending', '2031-01-01', 'renewals/pgtap-drs-b7', 'd0c2e000-0000-4000-b000-000000000001' from public.document_types where key = 'security_license';
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date, pending_renewal_id)
select 'd0c2e000-0000-4000-9000-000000000007', id, '2026-01-01', '2026-02-01', 'd0c2e0ee-0000-4000-8000-000000000001' from public.document_types where key = 'security_license';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is((select count(*) from public.doc201_expired_by_detachment((now() at time zone 'Asia/Manila')::date) where detachment_id = 'd0c2e000-0000-4000-8000-000000000003'),
  0::bigint, 'supervisor A: the expiry report does not count guard B''s licence (B is outside the scope, its pending renewal marker is hidden)');
select is((select (per_type ->> 'lesc')::int from public.doc201_expired_by_detachment((now() at time zone 'Asia/Manila')::date) where detachment_id = 'd0c2e000-0000-4000-8000-000000000001'),
  1, 'supervisor A: the expiry report still counts guard A''s overdue licence (in scope)');
-- ---- coverage writes are admin tier only (a coverage row grants read scope; the app's coverage actions are admin-only) -------------------------
-- deny: the ambiguous login naming employee 9 on A4; the dismissed employee's leftover link; a resolved primary supervisor linked to A3 and a lone alias
-- linked to A5 (a linked supervisor must not name any covering employee). allow: the admin tier.
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000a","role":"authenticated"}', true);
select throws_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000005', 'd0c2e000-0000-4000-9000-000000000009', current_date, current_date + 1) $$, '42501', null,
  'ambiguous login: cannot insert coverage of a detachment only its alias employee is linked to');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000c","role":"authenticated"}', true);
select throws_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000012', current_date, current_date + 1) $$, '42501', null,
  'dismissed employee''s leftover link: cannot insert coverage');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000009","role":"authenticated"}', true);
select throws_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000008', current_date, current_date + 1) $$, '42501', null,
  'resolved primary supervisor linked to A3: cannot insert coverage (not admin tier)');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000b","role":"authenticated"}', true);
select throws_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000006', 'd0c2e000-0000-4000-9000-000000000011', current_date, current_date + 1) $$, '42501', null,
  'lone alias linked to A5: cannot insert coverage (not admin tier)');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select throws_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000008', current_date, current_date + 1) $$, '42501', null,
  'admin tier without the Clients edit permission (a plain admin, no classification): cannot insert coverage');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000011","role":"authenticated"}', true);
select lives_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000008', current_date, current_date + 1) $$,
  'admin tier with the Clients edit permission (super_admin): inserts coverage');

-- ---- guard-side delete of a renewal scan: the folder employee must be THE caller employee --------------------------------------------------
-- u16: primary employee 16 (SA, link A6: client-wide read) and a legacy alias on guard 17 at A2. Deny: guard 17's scan (readable via the client arm, so only
-- the alias match of the self-delete policy could delete it); allow: employee 16's own scan; deny: their own scan once a renewal submission references it.
-- ---- exact scan shapes: extra folders never map to a guard -------------------------------------------------------------------------------
reset role;
insert into storage.objects (bucket_id, name) values
  ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000017/pgtap_drs/g17.pdf'),
  ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000016/pgtap_drs/own.pdf'),
  ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000016/pgtap_drs/ref.pdf'),
  ('employee-documents', 'd0c2e000-0000-4000-9000-000000000005/legacy-import/x.pdf'),
  ('employee-documents', 'd0c2e000-0000-4000-9000-000000000005/d0c2e000-0000-4000-8000-00000000a001/extra/x.pdf'),
  ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/extra/x.pdf');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
values ('d0c2e0ee-0000-4000-8000-000000000002', 'd0c2e000-0000-4000-9000-000000000016', 'd0c2e000-0000-4000-8000-00000000a001', 'd0c2e000-0000-4000-8000-000000000007', 'pending', '2031-01-01',
  'renewals/d0c2e000-0000-4000-9000-000000000016/pgtap_drs/ref.pdf', 'd0c2e000-0000-4000-b000-000000000001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000010","role":"authenticated"}', true);
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000017/%'), 0::bigint, 'an alias login cannot delete the renewal scan of the guard it is only linked to');
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000016/pgtap_drs/ref.pdf'), 0::bigint, 'the resolved employee cannot delete their own renewal scan once a submission references it');
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000016/pgtap_drs/own.pdf'), 1::bigint, 'the resolved employee deletes their own unreferenced renewal scan');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like '%/extra/x.pdf'), 0::bigint,
  'supervisor A reads neither a direct nor a renewal name with extra folders, though the guard is theirs');
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/extra/%'), 0::bigint, 'supervisor A cannot delete a renewal name with extra folders');
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like '%/legacy-import/x.pdf'), 0::bigint, 'supervisor A does not read a direct name whose second folder is not a document type id');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like '%/extra/x.pdf'), 2::bigint, 'the admin tier still reads both');
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like '%/legacy-import/x.pdf'), 1::bigint, 'the admin tier reads a direct name whose second folder is not a document type id');
-- ---- review round 4 ------------------------------------------------------------------------------------------------------------------
reset role;
-- B1: a scan a committed submission points to (guard A, A1) / B5: the letter's type id spelled in upper case
insert into storage.objects (bucket_id, name) values ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/refS.pdf');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
values ('d0c2e0ee-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000005', 'd0c2e000-0000-4000-8000-00000000a001', 'd0c2e000-0000-4000-8000-000000000001', 'pending', '2031-01-01',
  'renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/refS.pdf', 'd0c2e000-0000-4000-b000-000000000001');
insert into storage.objects (bucket_id, name) select 'employee-documents', 'd0c2e000-0000-4000-9000-000000000005/' || upper(letter::text) || '/U.pdf' from drs_ids;
-- B2: the submission insert re-verifies the object (no object -> refused; object present -> ok)
select throws_ok($$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
    values ('d0c2e0ee-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000006', 'd0c2e000-0000-4000-8000-00000000a001', 'd0c2e000-0000-4000-8000-000000000002', 'pending', '2031-01-01',
            'renewals/d0c2e000-0000-4000-9000-000000000006/pgtap_drs/gone.pdf', 'd0c2e000-0000-4000-b000-000000000001') $$, 'P0001', 'renewal scan object is gone',
  'a submission naming a renewal scan that no longer exists is refused');
select lives_ok($$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
    values ('d0c2e0ee-0000-4000-8000-000000000005', 'd0c2e000-0000-4000-9000-000000000017', 'd0c2e000-0000-4000-8000-00000000a001', 'd0c2e000-0000-4000-8000-000000000002', 'pending', '2031-01-01',
            'renewals/d0c2e000-0000-4000-9000-000000000017/pgtap_drs/g17.pdf', 'd0c2e000-0000-4000-b000-000000000001') $$,
  'a submission naming an existing renewal scan is accepted');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.del_scans('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/refS.pdf'), 0::bigint, 'a supervisor cannot delete a scan a submission references');
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like '%/U.pdf'), 0::bigint, 'supervisor A does not read the letter type id spelled in upper case');
-- round 6 B1: the claim function answers only inside the caller's delete scope (guard A's scans: supervisor A in, supervisor B out)
select is(public.renewal_scan_claim_free('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/free.pdf'), true, 'the claim function answers an in-scope supervisor: unreferenced scan path is free');
select is(public.renewal_scan_claim_free('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/refS.pdf'), false, 'the claim function answers an in-scope supervisor: referenced scan path is not free');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is(public.renewal_scan_claim_free('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/refS.pdf'), false, 'an out-of-scope supervisor calling the claim function on a referenced path gets false');
select is(public.renewal_scan_claim_free('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/free.pdf'), false, 'and the same false on an unreferenced path: a direct call reveals nothing');
-- round 7 B1: a NULL scope (no employee link, or a path without an employee folder) is out of scope too, not a pass
select is(public.renewal_scan_claim_free('renewals/x'), false, 'a supervisor gets false on a malformed renewals/x path (no employee folder)');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000007","role":"authenticated"}', true);
select is(public.renewal_scan_claim_free('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/refS.pdf'), false, 'an account with no employee link gets false on a referenced path');
select is(public.renewal_scan_claim_free('renewals/d0c2e000-0000-4000-9000-000000000005/pgtap_drs/free.pdf'), false, 'and the same false on an unreferenced path');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like '%/U.pdf'), 1::bigint, 'the admin tier reads it');

-- ---- H. HR-only document types (20270306102000) --------------------------------------------------------------------------------------
-- Guard A (A1) gets one row per surface for a catalog type (diploma, HR-only) and for an existing type (nbi_clearance). Catches: an
-- in-scope supervisor / SA reading a new HR paper, or the narrowing taking an existing paper (or the guard's / HR's own access) away.
reset role;
select is((select string_agg(key || '=' || hr_only, ',' order by key) from public.document_types
            where key in ('diploma', 'nbi_clearance', 'resignation_letter', 'security_license')),
  'diploma=true,nbi_clearance=false,resignation_letter=false,security_license=false',
  'H1. a catalog type is HR-only, the existing types are not');
select is((select string_agg(key || '=' || chase_hard_copy, ',' order by key) from public.document_types where key in ('diploma', 'nbi_clearance')),
  'diploma=false,nbi_clearance=true', 'H1b. originals of a catalog type are not chased, of an existing type still are');
-- Catches: a catalog type left open to supervisors or chased.
select is((select count(*) filter (where hr_only and not chase_hard_copy) || ' of ' || count(*) from public.document_types
            where created_at = (select created_at from public.document_types where key = 'diploma')),
  '47 of 47', 'H1c. every catalog type is HR-only and not chased');
insert into public.document_types (key, label) values ('pgtap_drs_new', 'pgTAP DRS new');
select is((select hr_only from public.document_types where key = 'pgtap_drs_new'), true, 'H2. a type created without saying so is HR-only');
create temp table drs_h as select key, id from public.document_types where key in ('diploma', 'nbi_clearance');
insert into drs_h values ('unknown', 'd0c2e000-0000-4000-8000-00000000dead');
grant select on drs_h to authenticated;
insert into public.employee_document_records (employee_id, document_type_id, issue_date, file_path, file_name, file_size, mime_type)
select 'd0c2e000-0000-4000-9000-000000000005', id, '2026-01-01', 'd0c2e000-0000-4000-9000-000000000005/' || id || '/R.pdf', 'f.pdf', 10, 'application/pdf' from drs_h where key <> 'unknown';
-- the history table has no FK to the types, so it also carries the "unknown type" row
insert into public.doc201_scan_history (employee_id, document_type_id, file_path, reason)
select 'd0c2e000-0000-4000-9000-000000000005', id, 'drs/hrh-' || key, 'replaced' from drs_h;
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, received_on, recorded_by)
select 'd0c2e000-0000-4000-9000-000000000005', id, key, gen_random_uuid(), 'received', '2026-06-01', 'd0c2e000-0000-4000-b000-000000000001' from drs_h where key <> 'unknown'
union all select 'd0c2e000-0000-4000-9000-000000000005'::uuid, null::uuid, 'lesc', gen_random_uuid(), 'received', '2026-06-01'::date, 'd0c2e000-0000-4000-b000-000000000001'::uuid;
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, new_expiry)
select 'd0c2e000-0000-4000-8000-0000000000b1', 'd0c2e000-0000-4000-9000-000000000005', id, 'renewed', '2028-06-01' from drs_h where key <> 'unknown';
-- in the type's own renewals folder: an HR-only type's submission takes no other path (20270311110000), and its object must exist
insert into storage.objects (bucket_id, name)
select 'employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000005/' || key || '/R.pdf' from drs_h where key <> 'unknown';
insert into public.doc201_renewal_submissions (employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
select 'd0c2e000-0000-4000-9000-000000000005', id, 'd0c2e000-0000-4000-8000-000000000001', 'rejected', '2031-01-01', 'renewals/d0c2e000-0000-4000-9000-000000000005/' || key || '/R.pdf', 'd0c2e000-0000-4000-b000-000000000001'
  from drs_h where key <> 'unknown';
insert into storage.objects (bucket_id, name)
select 'employee-documents', 'd0c2e000-0000-4000-9000-000000000005/' || id || '/H.pdf' from drs_h where key <> 'unknown';
-- the surfaces on which the caller reads guard A's rows of one type
create function pg_temp.hr_seen(p_key text) returns text language sql as $f$
  with t as (select id from drs_h where key = p_key),
       g as (select 'd0c2e000-0000-4000-9000-000000000005'::uuid as e)
  select concat_ws(',',
    case when exists (select 1 from public.employee_document_records x, t, g where x.employee_id = g.e and x.document_type_id = t.id) then 'record' end,
    case when exists (select 1 from public.employee_document_records_audit x, t, g where x.employee_id = g.e and x.new_row->>'document_type_id' = t.id::text) then 'audit' end,
    case when exists (select 1 from public.doc201_scan_history x, t, g where x.employee_id = g.e and x.document_type_id = t.id) then 'history' end,
    case when exists (select 1 from public.doc201_hard_copy_receipts x, t, g where x.employee_id = g.e and x.document_type_id = t.id) then 'receipt' end,
    case when exists (select 1 from public.employee_document_events x, t, g where x.employee_id = g.e and x.document_type_id = t.id) then 'event' end,
    case when exists (select 1 from public.doc201_renewal_submissions x, t, g where x.employee_id = g.e and x.document_type_id = t.id) then 'submission' end,
    case when exists (select 1 from storage.objects x, t, g where x.bucket_id = 'employee-documents' and x.name = g.e || '/' || t.id || '/H.pdf') then 'scan' end)
$f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.hr_seen('diploma'), '', 'H3. in-scope supervisor: nothing of an HR-only type');
select is(pg_temp.hr_seen('nbi_clearance'), 'record,audit,history,receipt,event,submission,scan', 'H4. in-scope supervisor: an existing type as before');
select is(pg_temp.hr_seen('unknown'), '', 'H5. in-scope supervisor: a row whose type is not in the table is denied');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c2e000-0000-4000-9000-000000000005' and doc_key = 'lesc'),
  1::bigint, 'H6. in-scope supervisor: a row with no type (the licence receipt) as before');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is(pg_temp.hr_seen('diploma'), '', 'H7. in-scope Security Assistant: nothing of an HR-only type');
select is(pg_temp.hr_seen('nbi_clearance'), 'record,audit,history,receipt,event,submission,scan', 'H8. in-scope Security Assistant: an existing type as before');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is(pg_temp.hr_seen('diploma'), 'record,audit,history,receipt,event,submission,scan', 'H9. admin tier: every surface of an HR-only type');
select is(pg_temp.hr_seen('unknown'), 'history', 'H10. admin tier: the unknown-type row');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is(pg_temp.hr_seen('diploma'), 'record,audit,history,receipt,event,submission', 'H11. the guard still reads their own rows of an HR-only type (no self SELECT on scans, as before)');
reset role;

-- ---- I. an HR-only record's scan stays in its own type's folder (20270306102000) ----------------------------------------------------
-- As the service role, the app's writer. Catches: a type change and a file attach that race each other leaving an HR paper in a folder
-- the in-scope supervisor reads, or under an open type (whose old-scan history the supervisor is served); and the rule blocking a
-- legitimate save. Guard A2 (006) holds none of these types yet.
create temp table drs_i as select key, id, 'd0c2e000-0000-4000-9000-000000000006/' || id || '/f.pdf' as own
  from public.document_types where key in ('diploma', 'transcript_of_records', 'vaccine_card', 'bio_data', 'nbi_clearance', 'police_clearance', 'medical_cert');
grant select on drs_i to service_role;
-- writes guard 006's record of one type with a scan in the named type's folder (null = no scan)
create function pg_temp.hr_put(p_type text, p_folder text) returns void language sql as $f$
  insert into public.employee_document_records (employee_id, document_type_id, issue_date, file_path)
  select 'd0c2e000-0000-4000-9000-000000000006', t.id, '2026-01-01', (select own from drs_i where key = p_folder) from drs_i t where t.key = p_type
$f$;
-- moves guard 006's record of one type: to another type, and / or to a scan in the named type's folder
create function pg_temp.hr_move(p_type text, p_to_type text, p_folder text) returns void language sql as $f$
  update public.employee_document_records r
     set document_type_id = coalesce((select id from drs_i where key = p_to_type), r.document_type_id),
         file_path = coalesce((select own from drs_i where key = p_folder), r.file_path)
   where r.employee_id = 'd0c2e000-0000-4000-9000-000000000006' and r.document_type_id = (select id from drs_i where key = p_type)
$f$;
set local role service_role;
select throws_ok($$ select pg_temp.hr_put('diploma', 'nbi_clearance') $$, '22023', 'hr_only_scan_folder',
  'I1. insert: an HR-only record with a scan in another type''s folder is refused');
select lives_ok($$ select pg_temp.hr_put('diploma', 'diploma') $$, 'I2. insert: the type''s own folder');
select lives_ok($$ select pg_temp.hr_put('transcript_of_records', null) $$, 'I3. insert: an HR-only record with no scan');
select throws_ok($$ select pg_temp.hr_put('nbi_clearance', 'diploma') $$, '22023', 'hr_only_scan_folder',
  'I4. insert: an open record cannot take a scan from an HR-only type''s folder');
select lives_ok($$ select pg_temp.hr_put('nbi_clearance', 'nbi_clearance') $$, 'I4b. insert: an open type, its own folder');
select lives_ok($$ select pg_temp.hr_put('medical_cert', 'police_clearance') $$, 'I4c. insert: an open type takes another open type''s folder, as today');
select throws_ok($$ select pg_temp.hr_move('diploma', 'police_clearance', null) $$, '22023', 'hr_only_scan_folder',
  'I4d. type change: an HR-only record cannot become open and keep the scan (the attach that won the race)');
select throws_ok($$ select pg_temp.hr_move('diploma', null, 'nbi_clearance') $$, '22023', 'hr_only_scan_folder',
  'I5. file change: an HR-only record cannot take a scan from an open type''s folder (the attach that lost the race)');
select throws_ok($$ select pg_temp.hr_move('nbi_clearance', 'bio_data', null) $$, '22023', 'hr_only_scan_folder',
  'I6. type change: a scanned open record cannot become HR-only and keep the scan (the edit that lost the race)');
select lives_ok($$ select pg_temp.hr_move('transcript_of_records', 'vaccine_card', null) $$, 'I7. type change: a record with no scan');
select lives_ok($$ select pg_temp.hr_move('diploma', 'bio_data', 'bio_data') $$, 'I8. type change that brings a scan in the new type''s folder');
select lives_ok($$ select pg_temp.hr_move('nbi_clearance', 'police_clearance', null) $$, 'I9. type change between open types keeps the scan');
reset role;
-- a row that already breaks the rule (its type was closed after the scan was filed) is not blocked on an unrelated edit
-- the close itself is now refused (I11), so this stands for a row whose type was closed before that check existed
alter table public.document_types disable trigger zz_dt_close_scan_check;
update public.document_types set hr_only = true where key = 'police_clearance';
alter table public.document_types enable trigger zz_dt_close_scan_check;
create function pg_temp.hr_touch() returns bigint language plpgsql as $f$
declare n bigint;
begin
  update public.employee_document_records set remarks = 'x'
   where employee_id = 'd0c2e000-0000-4000-9000-000000000006' and document_type_id = (select id from drs_i where key = 'police_clearance');
  get diagnostics n = row_count;
  return n;
end $f$;
set local role service_role;
select is(pg_temp.hr_touch(), 1::bigint, 'I10. an unrelated edit of an older row is not blocked');
reset role;
update public.document_types set hr_only = false where key = 'police_clearance';

-- ---- I (closing). a type cannot turn HR-only while a scan would stay readable (20270311110000) ---------------------------------
-- Catches: an open type is closed to HR only and a scan of it, or one filed in its folder, stays readable by the in-scope
-- supervisor (storage hides a scan by its folder only). One type per count, so each refusal has exactly one nonzero count.
insert into public.document_types (id, key, label, requires_expiry, hr_only)
select ('d0c2e000-0000-4000-8000-00000000c1' || lpad(n::text, 2, '0'))::uuid, 'pgtap_cl_' || k, 'pgTAP close ' || k, false, false
  from unnest(array['from', 'a', 'b', 'c', 'd', 'e', 'ok']) with ordinality u(k, n);
create function pg_temp.cl_type(p_key text) returns uuid language sql as
  $f$ select id from public.document_types where key = 'pgtap_cl_' || p_key $f$;
-- guard 00N's scan name in one of these types' folders
create function pg_temp.cl_path(p_guard int, p_key text, p_file text) returns text language sql as
  $f$ select 'd0c2e000-0000-4000-9000-00000000000' || p_guard || '/' || pg_temp.cl_type(p_key) || '/' || p_file $f$;
-- a record moved between two open types keeps its scan in the first type's folder (allowed, as I9)
insert into public.employee_document_records (employee_id, document_type_id, issue_date, file_path)
values ('d0c2e000-0000-4000-9000-000000000006', pg_temp.cl_type('from'), '2026-01-01', pg_temp.cl_path(6, 'from', 'a.pdf'));
update public.employee_document_records set document_type_id = pg_temp.cl_type('a')
 where employee_id = 'd0c2e000-0000-4000-9000-000000000006' and document_type_id = pg_temp.cl_type('from');
select throws_ok($$ update public.document_types set hr_only = true where key = 'pgtap_cl_a' $$, '22023', 'hr_only_type_open_scans',
  'I11. close: refused while a record of the type has its scan in another open type''s folder');
-- closes the type: 'closed', or the refusal as SQLSTATE, message and DETAIL
create function pg_temp.cl_close(p_key text) returns text language plpgsql as $f$
declare s text; m text; d text;
begin
  update public.document_types set hr_only = true where id = pg_temp.cl_type(p_key);
  return 'closed';
exception when others then
  get stacked diagnostics s = returned_sqlstate, m = message_text, d = pg_exception_detail;
  return concat_ws(' ', s, m, d);
end $f$;
-- the expected refusal: the five counts of the DETAIL, in its order
create function pg_temp.cl_refused(p_rec int, p_other_rec int, p_hist int, p_renew int, p_other_hist int) returns text language sql as
  $f$ select format('22023 hr_only_type_open_scans records_outside_folder=%s other_records_in_folder=%s history_outside_folder=%s renewals_outside_folder=%s other_history_in_folder=%s',
                    p_rec, p_other_rec, p_hist, p_renew, p_other_hist) $f$;
select is(pg_temp.cl_close('a'), pg_temp.cl_refused(1, 0, 0, 0, 0), 'I12. close: that refusal counts the type''s own record only');
-- another type's record holds a scan in this type's folder (folder spelled in upper case)
insert into public.employee_document_records (employee_id, document_type_id, issue_date, file_path)
values ('d0c2e000-0000-4000-9000-000000000006', pg_temp.cl_type('from'), '2026-01-01',
        'd0c2e000-0000-4000-9000-000000000006/' || upper(pg_temp.cl_type('b')::text) || '/b.pdf');
select is(pg_temp.cl_close('b'), pg_temp.cl_refused(0, 1, 0, 0, 0), 'I13. close: refused while another type''s record holds a scan in this type''s folder');
-- an old scan of the type outside its folder: blocks until the object is gone
insert into public.doc201_scan_history (employee_id, document_type_id, file_path, reason)
values ('d0c2e000-0000-4000-9000-000000000006', pg_temp.cl_type('c'), pg_temp.cl_path(6, 'from', 'c-old.pdf'), 'replaced');
select is(pg_temp.cl_close('c'), pg_temp.cl_refused(0, 0, 1, 0, 0), 'I14. close: refused while an old scan of the type sits outside its folder');
update public.doc201_scan_history set purge_state = 'pending', purge_reason = 'manual', purge_requested_at = now() where document_type_id = pg_temp.cl_type('c');
select is(pg_temp.cl_close('c'), pg_temp.cl_refused(0, 0, 1, 0, 0), 'I15. close: a purge requested but not finished still blocks (the object may still exist)');
update public.doc201_scan_history set purge_state = 'purged', purged_at = now() where document_type_id = pg_temp.cl_type('c');
select is(pg_temp.cl_close('c'), 'closed', 'I16. close: allowed once that old scan is purged');
-- guard A2's renewal scan under another type's key, then in its own (a submission needs its object)
insert into storage.objects (bucket_id, name) values
  ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000006/pgtap_cl_from/d.pdf'),
  ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000006/pgtap_cl_d/d.pdf');
insert into public.doc201_renewal_submissions (employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
values ('d0c2e000-0000-4000-9000-000000000006', pg_temp.cl_type('d'), 'd0c2e000-0000-4000-8000-000000000002', 'rejected', '2031-01-01',
        'renewals/d0c2e000-0000-4000-9000-000000000006/pgtap_cl_from/d.pdf', 'd0c2e000-0000-4000-b000-000000000001');
select is(pg_temp.cl_close('d'), pg_temp.cl_refused(0, 0, 0, 1, 0), 'I17. close: refused while a renewal scan of the type sits outside its renewals folder');
update public.doc201_renewal_submissions set file_path = 'renewals/d0c2e000-0000-4000-9000-000000000006/pgtap_cl_d/d.pdf' where document_type_id = pg_temp.cl_type('d');
select is(pg_temp.cl_close('d'), 'closed', 'I17b. close: allowed when the renewal scan is in the type''s own renewals folder (the read rule hides it)');
-- another type's old scan in this type's folder: the old-scan link checks only the row's own (open) type
insert into public.doc201_scan_history (employee_id, document_type_id, file_path, reason)
values ('d0c2e000-0000-4000-9000-000000000006', pg_temp.cl_type('from'), pg_temp.cl_path(6, 'e', 'e-old.pdf'), 'replaced');
select is(pg_temp.cl_close('e'), pg_temp.cl_refused(0, 0, 0, 0, 1), 'I18. close: refused while another type''s old scan sits in this type''s folder');
-- a clean type: guard A's scan in its own folder, guard A2's record with no scan, an old scan in the own folder
insert into public.employee_document_records (employee_id, document_type_id, issue_date, file_path)
values ('d0c2e000-0000-4000-9000-000000000005', pg_temp.cl_type('ok'), '2026-01-01', pg_temp.cl_path(5, 'ok', 'k.pdf')),
       ('d0c2e000-0000-4000-9000-000000000006', pg_temp.cl_type('ok'), '2026-01-01', null);
insert into public.doc201_scan_history (employee_id, document_type_id, file_path, reason)
values ('d0c2e000-0000-4000-9000-000000000005', pg_temp.cl_type('ok'), pg_temp.cl_path(5, 'ok', 'k-old.pdf'), 'replaced');
insert into storage.objects (bucket_id, name) values ('employee-documents', pg_temp.cl_path(5, 'ok', 'k.pdf'));
create temp table drs_cl_scan as select pg_temp.cl_path(5, 'ok', 'k.pdf') as name;
grant select on drs_cl_scan to authenticated;
create function pg_temp.cl_scan_seen() returns bigint language sql as
  $f$ select count(*) from storage.objects o where o.bucket_id = 'employee-documents' and o.name = (select name from drs_cl_scan) $f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.cl_scan_seen(), 1::bigint, 'I19. before the close: the in-scope supervisor reads the scan');
reset role;
select is(pg_temp.cl_close('ok'), 'closed', 'I20. close: allowed when every scan of the type is in its own folder, or there is none');
set local role authenticated;
select is(pg_temp.cl_scan_seen(), 0::bigint, 'I21. after the close: the in-scope supervisor no longer reads the scan');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is(pg_temp.cl_scan_seen(), 1::bigint, 'I22. after the close: the admin tier still reads it');
reset role;
-- only the close is checked: a closed type with a row out of place (written directly, as the owner) is still editable and can be opened.
-- Catches: the trigger firing on every update of an HR-only type, or on opening one.
insert into public.doc201_scan_history (employee_id, document_type_id, file_path, reason)
values ('d0c2e000-0000-4000-9000-000000000005', pg_temp.cl_type('ok'), pg_temp.cl_path(5, 'from', 'k-stray.pdf'), 'replaced');
select lives_ok($$ update public.document_types set label = 'pgTAP close ok, renamed' where key = 'pgtap_cl_ok' $$,
  'I23. an unrelated update of a closed type is not blocked');
select lives_ok($$ update public.document_types set hr_only = false where key = 'pgtap_cl_ok' $$, 'I24. opening a type is not blocked');

-- ---- I (renewal scans). a renewal filed AFTER a type is closed still lands in renewals/<employee_id>/<doc key>/ (20270311110000) -----
-- Catches: the in-scope supervisor / SA reading a new paper of an HR-only type there (or under the key in upper case), the licence's
-- 'lesc' folder left out, or an open type's renewal scans taken away.
insert into public.document_types (id, key, label, requires_expiry, hr_only)
values ('d0c2e000-0000-4000-8000-00000000c201', 'pgtap_cl_rn', 'pgTAP close rn', false, false);
update public.document_types set hr_only = true where key = 'pgtap_cl_rn';
insert into storage.objects (bucket_id, name)
select 'employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000005/' || n from (values
  ('pgtap_cl_rn/rn-closed.pdf'), ('PGTAP_CL_RN/rn-upper.pdf'), ('pgtap_cl_from/rn-open.pdf'), ('lesc/rn-lic.pdf')) v(n);
create function pg_temp.rn_seen() returns text language sql as
  $f$ select coalesce(string_agg(t, ',' order by t collate "C"), '') from (
        select regexp_replace(name, '^.*/([^/]+)\.pdf$', '\1') as t
          from storage.objects where bucket_id = 'employee-documents' and name like 'renewals/d0c2e000-%/rn-%') x $f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.rn_seen(), 'rn-lic,rn-open', 'I25. in-scope supervisor: no renewal scan of an HR-only type (either case), open types and the licence as before');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is(pg_temp.rn_seen(), 'rn-lic,rn-open', 'I26. in-scope Security Assistant: the same');
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is(pg_temp.rn_seen(), 'rn-closed,rn-lic,rn-open,rn-upper', 'I27. admin tier: every renewal scan');
reset role;
-- guard B's pending licence renewal (above) moved into its proper folder, so the licence type can close
insert into storage.objects (bucket_id, name) values ('employee-documents', 'renewals/d0c2e000-0000-4000-9000-000000000007/lesc/b7.pdf');
update public.doc201_renewal_submissions set file_path = 'renewals/d0c2e000-0000-4000-9000-000000000007/lesc/b7.pdf' where id = 'd0c2e0ee-0000-4000-8000-000000000001';
select lives_ok($$ update public.document_types set hr_only = true where key = 'security_license' $$,
  'I28. close: a licence renewal in its lesc folder does not block closing the licence type');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.rn_seen(), 'rn-open', 'I29. licence type closed: the in-scope supervisor no longer reads its lesc renewal scan');
reset role;
update public.document_types set hr_only = false where key = 'security_license';

-- ---- I (after the close). a key change, a later submission and a mixed-case key (20270311110000) ------------------------------
-- Catches: renaming a type, before or after its close (an uploaded, not yet submitted scan has no row) or writing a submission after the close, leaving a
-- renewal scan of an HR-only type in a folder the read rule does not hide; a catalog key with capitals passing the close while its own folder stays readable.
-- guard A's renewal scan name in a key folder
create function pg_temp.rn_path(p_folder text, p_file text) returns text language sql as
  $f$ select 'renewals/d0c2e000-0000-4000-9000-000000000005/' || p_folder || '/' || p_file $f$;
-- guard A's renewal submission of one type (its object must already exist)
create function pg_temp.rn_submit(p_type uuid, p_path text) returns void language sql as $f$
  insert into public.doc201_renewal_submissions (employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
  values ('d0c2e000-0000-4000-9000-000000000005', p_type, 'd0c2e000-0000-4000-8000-000000000001', 'rejected', '2031-01-01', p_path, 'd0c2e000-0000-4000-b000-000000000001')
$f$;
create function pg_temp.sees(p_name text) returns bigint language sql as
  $f$ select count(*) from storage.objects o where o.bucket_id = 'employee-documents' and o.name = p_name $f$;
insert into public.document_types (id, key, label, requires_expiry, hr_only) values
  ('d0c2e000-0000-4000-8000-00000000c301', 'pgtap_cl_key',       'pgTAP key change',             false, false),
  ('d0c2e000-0000-4000-8000-00000000c302', 'pgtap_cl_empty',     'pgTAP key change, no renewal', false, true),
  ('d0c2e000-0000-4000-8000-00000000c303', 'pgtap_cl_w',         'pgTAP write after close',      false, true),
  ('d0c2e000-0000-4000-8000-00000000c304', 'pgtap_cl_MixedCase', 'pgTAP mixed-case key',         false, false),
  ('d0c2e000-0000-4000-8000-00000000c305', 'pgtap_cl_old',       'pgTAP older row',              false, false),
  ('d0c2e000-0000-4000-8000-00000000c306', 'pgtap_cl_mv',        'pgTAP rename open',            false, false);
insert into storage.objects (bucket_id, name)
select 'employee-documents', pg_temp.rn_path(k, f) from (values ('pgtap_cl_key', 'key.pdf'), ('pgtap_cl_from', 'w-other.pdf'),
  ('pgtap_cl_w', 'w-own.pdf'), ('pgtap_cl_from', 'w-moved.pdf'), ('pgtap_cl_from', 'w-old.pdf'), ('pgtap_cl_zz', 'w-open.pdf'),
  ('pgtap_cl_MixedCase', 'mx.pdf'), ('pgtap_cl_mv', 'mv.pdf')) v(k, f);
select pg_temp.rn_submit('d0c2e000-0000-4000-8000-00000000c301', pg_temp.rn_path('pgtap_cl_key', 'key.pdf'));
update public.document_types set hr_only = true where id = 'd0c2e000-0000-4000-8000-00000000c301';
select throws_ok($$ update public.document_types set key = 'pgtap_cl_key_old' where id = 'd0c2e000-0000-4000-8000-00000000c301' $$,
  '22023', 'document_type_key_locked', 'I30. key change: refused for a closed type with a renewal scan');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.sees(pg_temp.rn_path('pgtap_cl_key', 'key.pdf')), 0::bigint, 'I31. key change: the in-scope supervisor still cannot read that scan');
reset role;
select throws_ok($$ update public.document_types set key = 'pgtap_cl_empty_2' where id = 'd0c2e000-0000-4000-8000-00000000c302' $$,
  '22023', 'document_type_key_locked', 'I32. key change: refused for a closed type with no renewal row (an upload may not be submitted yet)');
select throws_ok($$ update public.document_types set key = 'pgtap_cl_mv_2' where id = 'd0c2e000-0000-4000-8000-00000000c306' $$,
  '22023', 'document_type_key_locked', 'I32b. key change: refused for an open type too');
select throws_ok($$ update public.document_types set key = 'pgtap_cl_mv_3', hr_only = true where id = 'd0c2e000-0000-4000-8000-00000000c306' $$,
  '22023', 'document_type_key_locked', 'I32c. key change: refused in the same update that closes the type');
-- mv.pdf is uploaded and never submitted
update public.document_types set hr_only = true where id = 'd0c2e000-0000-4000-8000-00000000c306';
set local role authenticated;
select is(pg_temp.sees(pg_temp.rn_path('pgtap_cl_mv', 'mv.pdf')), 0::bigint,
  'I32d. rename then close in two updates: stopped at the rename, so the close hides the unsubmitted scan');
reset role;
-- a text check: pgTAP is one transaction, and the isolation level cannot change after its first query
select ok(pg_get_functiondef('public.document_types_close_scan_check()'::regprocedure)
            ~ $re$current_setting\('transaction_isolation'\) <> 'read committed' THEN\s+RAISE EXCEPTION 'hr_only_close_needs_read_committed'.*LOCK TABLE$re$,
  'I33. close: a transaction that is not READ COMMITTED is refused before anything is counted');
-- the two folder triggers: refused after the no-change short-circuit, so a status-only update is never blocked
select ok(pg_get_functiondef('public.doc201_renewal_hr_only_scan_folder()'::regprocedure)
            ~ $re$RETURN NEW;\s+END IF;\s+END IF;.*current_setting\('transaction_isolation'\) <> 'read committed' THEN\s+RAISE EXCEPTION 'hr_only_scan_folder_needs_read_committed'.*IF EXISTS$re$,
  'I33b. submission: a transaction that is not READ COMMITTED is refused before the type is read');
select ok(pg_get_functiondef('public.edr_hr_only_scan_folder()'::regprocedure)
            ~ $re$RETURN NEW;\s+END IF;\s+END IF;.*IF NEW\.file_path IS NOT NULL AND current_setting\('transaction_isolation'\) <> 'read committed' THEN\s+RAISE EXCEPTION 'hr_only_scan_folder_needs_read_committed'.*EXISTS$re$,
  'I33c. record with a scan: a transaction that is not READ COMMITTED is refused before the type is read');
set local role service_role;
select throws_ok($$ select pg_temp.rn_submit('d0c2e000-0000-4000-8000-00000000c303', pg_temp.rn_path('pgtap_cl_from', 'w-other.pdf')) $$,
  '22023', 'hr_only_scan_folder', 'I34. submission after the close: a scan in another type''s renewals folder is refused');
select lives_ok($$ select pg_temp.rn_submit('d0c2e000-0000-4000-8000-00000000c303', pg_temp.rn_path('pgtap_cl_w', 'w-own.pdf')) $$,
  'I35. submission after the close: the type''s own renewals folder is allowed');
select throws_ok($$ update public.doc201_renewal_submissions set file_path = pg_temp.rn_path('pgtap_cl_from', 'w-moved.pdf')
                     where file_path = pg_temp.rn_path('pgtap_cl_w', 'w-own.pdf') $$,
  '22023', 'hr_only_scan_folder', 'I36. file change after the close: a path outside the type''s renewals folder is refused');
reset role;
-- an older row out of place: filed while the type was open, the type closed without the close check (as I10)
select pg_temp.rn_submit('d0c2e000-0000-4000-8000-00000000c305', pg_temp.rn_path('pgtap_cl_from', 'w-old.pdf'));
alter table public.document_types disable trigger zz_dt_close_scan_check;
update public.document_types set hr_only = true where id = 'd0c2e000-0000-4000-8000-00000000c305';
alter table public.document_types enable trigger zz_dt_close_scan_check;
create function pg_temp.rn_touch() returns bigint language plpgsql as $f$
declare n bigint;
begin
  update public.doc201_renewal_submissions set status = 'withdrawn' where file_path = pg_temp.rn_path('pgtap_cl_from', 'w-old.pdf');
  get diagnostics n = row_count;
  return n;
end $f$;
set local role service_role;
select is(pg_temp.rn_touch(), 1::bigint, 'I37. a status change of an older out-of-place row is not blocked');
select lives_ok($$ select pg_temp.rn_submit(pg_temp.cl_type('from'), pg_temp.rn_path('pgtap_cl_zz', 'w-open.pdf')) $$,
  'I38. an open type''s submission path is not checked');
reset role;
select pg_temp.rn_submit('d0c2e000-0000-4000-8000-00000000c304', pg_temp.rn_path('pgtap_cl_MixedCase', 'mx.pdf'));
set local role authenticated;
select is(pg_temp.sees(pg_temp.rn_path('pgtap_cl_MixedCase', 'mx.pdf')), 1::bigint, 'I39. mixed-case key, before the close: the in-scope supervisor reads the scan');
reset role;
select is(pg_temp.cl_close('MixedCase'), 'closed', 'I40. mixed-case key: closing is allowed with the renewal scan in its own folder');
set local role authenticated;
select is(pg_temp.sees(pg_temp.rn_path('pgtap_cl_MixedCase', 'mx.pdf')), 0::bigint, 'I41. mixed-case key, closed: the in-scope supervisor no longer reads it');
reset role;
set local role authenticated;

-- ---- #2985 (20270120100300): a grant spans at most 60 days; the one-time sweep revokes non-admin grants whose granter no longer supervises the site ----
-- Cap. Catches: a 61+ day grant (a standing window over a site's UIRs, alerts and guard documents) inserting through the admin path.
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-000000000011","role":"authenticated"}', true);
select lives_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000008', current_date, current_date + 59) $$,
  'cap allow: a grant of exactly 60 days (from and until both counted) inserts');
select throws_ok($$ insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
    values ('d0c2e000-0000-4000-8000-000000000004', 'd0c2e000-0000-4000-9000-000000000008', current_date, current_date + 60) $$,
  '23514', null, 'cap deny: a grant of 61 days is refused by the length check');

-- Sweep. The migration ran before this file, so its UPDATE is copied into pg_temp.run_coverage_sweep() below (scripts/__tests__/dar-coverage-sweep-parity.test.ts fails the
-- build when this copy and the migration's statement differ) and re-run against seeded rows. Catches: a legacy supervisor-made grant surviving after its granter lost the link, or the sweep
-- revoking an admin-made grant / a grant whose granter still supervises the site. There is no trigger: nothing revokes on its own after the migration.
-- Fixtures (written as the owner: the pre-20270117120400 write policy let a linked supervisor grant, so a non-admin grant can exist in prod):
--   g1 / g2: supervisor employee 1 (login u2, linked at A1 and, here, A2) grants employee 14 cover of A1 and of A2
--   g3: a super-admin employee (18, login u11, linked at A1) grants employee 13 cover of A1 (an admin-made grant)
--   g4: supervisor employee 2 (login u3, linked at B) grants employee 14 cover of B
reset role;
create function pg_temp.run_coverage_sweep() returns void language sql as $f$
  UPDATE public.dar_supervisor_coverage c
     SET revoked_at = now(), revoked_by_user_id = NULL
   WHERE c.revoked_at IS NULL
     AND c.created_at < '2026-12-04 09:57:22+00'
     AND NOT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = c.granted_by_user_id), false)
     AND NOT EXISTS (
       SELECT 1
         FROM public.detachment_supervisors ds
         JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = c.detachment_id
          AND (e.user_id = c.granted_by_user_id OR c.granted_by_user_id = ANY (e.linked_user_ids))
          AND NOT public.is_permanent_out_status(e.status));
$f$;
create function pg_temp.run_coverage_guard() returns void language plpgsql as $f$
DECLARE
  v_n   integer;
  v_ids text;
BEGIN
  SELECT count(*), string_agg(c.id::text, ', ' ORDER BY c.id) INTO v_n, v_ids
    FROM public.dar_supervisor_coverage c
   WHERE c.revoked_at IS NULL
     AND c.created_at >= '2026-12-04 09:57:22+00'
     AND c.covering_until < (now() AT TIME ZONE 'Asia/Manila')::date
     AND NOT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = c.granted_by_user_id), false)
     AND NOT EXISTS (
       SELECT 1
         FROM public.detachment_supervisors ds
         JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = c.detachment_id
          AND (e.user_id = c.granted_by_user_id OR c.granted_by_user_id = ANY (e.linked_user_ids))
          AND NOT public.is_permanent_out_status(e.status));
  IF v_n > 0 THEN
    RAISE EXCEPTION 'DAR coverage sweep (#2985): % ended, unrevoked coverage row(s) with a creation time after the admin-only rollout have a non-admin granter with no supervisor link; an owner must revoke each flagged row (and, if still wanted, have a current admin re-issue it) before this migration is applied', v_n
      USING ERRCODE = '55006', HINT = v_ids;
  END IF;
END
$f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id, linked_user_ids) values
  ('d0c2e000-0000-4000-9000-000000000018', 'guard', 'on_duty', 'd0c2e000-0000-4000-8000-000000000001', 'pgtap', 'drs-adm', 'd0c2e000-0000-4000-b000-000000000011', '{}'::uuid[]);
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d0c2e000-0000-4000-8000-000000000002', 'd0c2e000-0000-4000-9000-000000000001', 'Supervisor'),
  ('d0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000018', 'Supervisor');
insert into public.dar_supervisor_coverage (id, detachment_id, covering_employee_id, covering_from, covering_until, granted_by_user_id, created_at) values
  ('d0c2e000-0000-4000-8000-0000000000e1', 'd0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000014', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, 'd0c2e000-0000-4000-b000-000000000002', '2026-11-01 00:00:00+00'),
  ('d0c2e000-0000-4000-8000-0000000000e2', 'd0c2e000-0000-4000-8000-000000000002', 'd0c2e000-0000-4000-9000-000000000014', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, 'd0c2e000-0000-4000-b000-000000000002', '2026-11-01 00:00:00+00'),
  ('d0c2e000-0000-4000-8000-0000000000e3', 'd0c2e000-0000-4000-8000-000000000001', 'd0c2e000-0000-4000-9000-000000000013', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, 'd0c2e000-0000-4000-b000-000000000011', '2026-11-01 00:00:00+00'),
  ('d0c2e000-0000-4000-8000-0000000000e4', 'd0c2e000-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000014', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, 'd0c2e000-0000-4000-b000-000000000003', '2026-11-01 00:00:00+00');
-- g5: a non-admin granter (u2, no link at B) on a row created NOW, i.e. after the cutoff (every row made after the admin-only policy was an admin's): never swept
-- g7: a non-admin granter row that CLAIMS created_at after the cutoff (the old policy let a supervisor set it) but whose window ended 2026-11-30: ambiguous, so the sweep leaves it and the guard refuses
-- g6: a legacy row with NO granter (the old policy never bound granted_by_user_id to the writer): swept
insert into public.dar_supervisor_coverage (id, detachment_id, covering_employee_id, covering_from, covering_until, granted_by_user_id, created_at) values
  ('d0c2e000-0000-4000-8000-0000000000e5', 'd0c2e000-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000013', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, 'd0c2e000-0000-4000-b000-000000000002', now()),
  ('d0c2e000-0000-4000-8000-0000000000e6', 'd0c2e000-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000013', (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date + 1, null, '2026-11-01 00:00:00+00'),
  ('d0c2e000-0000-4000-8000-0000000000e7', 'd0c2e000-0000-4000-8000-000000000003', 'd0c2e000-0000-4000-9000-000000000013', date '2026-11-01', date '2026-11-30', 'd0c2e000-0000-4000-b000-000000000002', now());
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000e","role":"authenticated"}', true);
select ok(pg_temp.seen_records() ~ '005' and pg_temp.seen_records() ~ '010' and pg_temp.seen_records() ~ '006', 'before: employee 14 reads A1''s guards (5, 10) and A2''s guard (6) through the grants');

-- the supervisor's A1 link goes, then the sweep runs: g1 (non-admin, A1) is revoked by the system; g2 (same granter, A2, still linked there), g3 (admin-made) and g4 (other site) stay
reset role;
delete from public.detachment_supervisors where detachment_id = 'd0c2e000-0000-4000-8000-000000000001' and employee_id = 'd0c2e000-0000-4000-9000-000000000001';
select pg_temp.run_coverage_sweep();
select ok((select revoked_at is not null and revoked_by_user_id is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e1'),
  'sweep: a grant whose non-admin granter lost the supervisor link of that detachment is revoked (revoked_by stays NULL: the system did it)');
select ok((select revoked_at is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e2'),
  'untouched: the same granter''s grant for a detachment they are still linked to stays open');
select ok((select revoked_at is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e4'),
  'untouched: a grant for an unrelated detachment (another granter) stays open');
select ok((select revoked_at is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e5'),
  'untouched: a non-admin-granter row created after the admin-only cutoff is not swept (an admin made it, then lost the tier or the link)');
select ok((select revoked_at is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e7'),
  'untouched: a row that claims a creation time after the cutoff is never swept, whatever its window (created_at is not trusted either way)');
select throws_ok($$ select pg_temp.run_coverage_guard() $$, '55006', null,
  'guard: an ended, unrevoked, post-cutoff row with a non-admin unlinked granter refuses the migration (no silent revoke, no silent keep)');
-- the owner decides by hand (here: revokes the ambiguous rows); the guard then lets the migration commit
update public.dar_supervisor_coverage set revoked_at = now()
 where revoked_at is null and created_at >= '2026-12-04 09:57:22+00' and covering_until < (now() at time zone 'Asia/Manila')::date;
select lives_ok($$ select pg_temp.run_coverage_guard() $$, 'guard: once the ambiguous rows are decided it passes (an open grant and an admin grant never trip it)');
select ok((select revoked_at is not null and revoked_by_user_id is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e6'),
  'sweep: a legacy row with no granter is revoked (admin actions always stamp the granter)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c2e000-0000-4000-b000-00000000000e","role":"authenticated"}', true);
select ok(pg_temp.seen_records() !~ '005|010' and pg_temp.seen_records() ~ '006', 'access: employee 14 no longer reads A1''s guard documents, and still reads A2''s');

-- an admin-tier granter loses the same link: the admin-made grant survives the sweep
reset role;
delete from public.detachment_supervisors where detachment_id = 'd0c2e000-0000-4000-8000-000000000001' and employee_id = 'd0c2e000-0000-4000-9000-000000000018';
select pg_temp.run_coverage_sweep();
select ok((select revoked_at is null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e3'),
  'admin grant survives: the sweep does not revoke a grant made by an admin-tier granter without a link');

-- the granter's login leaves their employee record (user_id cleared): the sweep revokes their non-admin grant too
update public.employees set user_id = null where id = 'd0c2e000-0000-4000-9000-000000000002';
select pg_temp.run_coverage_sweep();
select ok((select revoked_at is not null from public.dar_supervisor_coverage where id = 'd0c2e000-0000-4000-8000-0000000000e4'),
  'sweep: a grant whose granting login no longer belongs to any linked supervisor is revoked');
select * from finish();
rollback;
