-- Proof for the signed-copy history and its one write function (migration 20270120150000_dmc_signed_scans.sql, issue #2508).
-- Run by `supabase test db`: the function is called as its real caller (service_role only, explicit actor), the table is read and written as the REAL
-- session roles (`set local role` + request.jwt.claims). Everything rolls back; synthetic fixtures only.
--
-- Failures this catches in production:
--   * an SA attaching a signed copy to ANOTHER store's sheet, to a voided sheet, to a supplement, or over the client's own digital signature;
--   * an admin who is view-only on 'manhour-dmc' attaching through the function (the database must refuse, not only the server action);
--   * a replaced scan disappearing from the record (the history must keep every copy, including a replaced digital signature);
--   * a file that was never uploaded, another sheet's folder, a loose file name, a future or pre-period signed date landing on a sheet;
--   * a refused call leaving a half write (history row without the sheet update, or the other way round);
--   * a signed-in session reading another store's history, or writing / deleting history rows directly;
--   * anon / authenticated reaching the SECURITY DEFINER writer; deleting a sheet silently erasing its history;
--   * the backfill statement failing on a real paper-signed row;
--   * an admin barred from the DMC section ('all' restriction) still reading the history or the stored files; a session deleting or re-creating a stored copy;
--   * a browser on the previous build writing the signed_* columns of dmc_documents straight through the session (the guard trigger);
--   * a retried upload (same client_submission_id) recording the copy twice, or one actor / sheet reusing another's id;
--   * service_role truncating the history; tomorrow's Manila date passing as "not in the future".
-- Actors (u): 1 SA_A (owns S1) · 2 SA_B (owns S2) · 3 admin, unrestricted classification · 4 admin write-restricted on manhour-dmc · 5 super_admin ·
-- 6 supervisor-role login that owns nothing · 7 admin whose classification is read-barred from manhour-dmc ('all').
begin;
create extension if not exists pgtap with schema extensions;
select plan(91);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('28400000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('28400000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.doc(k text) returns uuid language sql immutable as $$
  select ('28400000-0000-4000-8000-00000000' || case k when 'S1pay' then '0001' when 'S1bill' then '0002' when 'S1bey' then '0003' when 'S1void' then '0004'
                                                       when 'S1dig' then '0005' when 'S2pay' then '0006' when 'S1other' then '0007' when 'S1old' then '0008' end)::uuid $$;
-- a signed-copy path under S<det>/<code>/<type>/ with a strict name; n makes it unique
create function pg_temp.sp(p_det int, p_code text, p_type text, n int) returns text language sql immutable as $$
  select pg_temp.d(p_det)::text || '/' || p_code || '/' || p_type || '/signed-170000000000' || n || '-' || ('28400000-0000-4000-8000-00000000' || lpad(n::text, 4, '0')) || '.pdf' $$;
-- one call of the function as SQL text (the sha is 64 hex chars)
create function pg_temp.att(p_actor int, p_doc text, p_source text, p_path text, p_name text default 'Pat Signer', p_at text default '2025-11-20T04:00:00Z', p_sha text default null, p_ip text default null, p_ua text default null, p_sub text default null) returns text language sql stable as $$
  select format('select public.dmc_attach_signed_scan(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L)', pg_temp.u(p_actor), pg_temp.doc(p_doc), p_source, p_path,
                coalesce(p_sha, repeat('a', 64)), p_name, p_at, p_ip, p_ua, p_sub) $$;
-- the same call, run, returning the function's jsonb (the repeat / scan_id fields)
create function pg_temp.attj(p_actor int, p_doc text, p_path text, p_sub text) returns jsonb language plpgsql as $$
begin
  return public.dmc_attach_signed_scan(pg_temp.u(p_actor), pg_temp.doc(p_doc), 'sa', p_path, repeat('a', 64), 'Pat Signer', '2025-11-20T04:00:00Z', null, null, p_sub::uuid);
end $$;
-- history rows of this file's fixtures only (the local database may hold others)
create function pg_temp.mine() returns int language sql stable as $$ select count(*)::int from public.dmc_signed_scans where path like '28400000-%' $$;
create function pg_temp.nscans(p_doc text) returns int language sql stable as $$ select count(*)::int from public.dmc_signed_scans where document_id = pg_temp.doc(p_doc) $$;
create function pg_temp.docpath(p_doc text) returns text language sql stable as $$ select signed_pdf_path from public.dmc_documents where id = pg_temp.doc(p_doc) $$;
create function pg_temp.n(q text) returns int language plpgsql as $f$ declare c int; begin execute q; get diagnostics c = row_count; return c; end $f$;
create function pg_temp.errc(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
grant execute on function pg_temp.u(int), pg_temp.d(int), pg_temp.doc(text), pg_temp.sp(int, text, text, int), pg_temp.att(int, text, text, text, text, text, text, text, text, text), pg_temp.attj(int, text, text, text),
  pg_temp.mine(), pg_temp.nscans(text), pg_temp.docpath(text), pg_temp.n(text), pg_temp.errc(text) to public;

-- ---- fixtures ------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-dss-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 9) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(2));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(3);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = pg_temp.u(4);
update public.profiles set roles = array['super_admin'], status = 'active', admin_classifications = '{}' where id = pg_temp.u(5);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(6);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = pg_temp.u(7);
-- 8 / 9: admins with NO restriction on manhour-dmc but restricted on the PARENT 'manhour' section ('read' / 'all'): the Manhour layout refuses them (#3175 R2-F2)
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['discipline'] where id = pg_temp.u(8);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations'] where id = pg_temp.u(9);
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('discipline', 'manhour', 'read'), ('operations', 'manhour', 'all') on conflict do nothing;
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'manhour-dmc', 'write') on conflict do nothing;
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('materials', 'manhour-dmc', 'all') on conflict do nothing;

insert into public.clients (id, name) values ('28400000-0000-4000-8000-0000000c0001', 'pgTAP DSS C1'), ('28400000-0000-4000-8000-0000000c0002', 'pgTAP DSS C2');
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('28400000-0000-4000-8000-0000000ba001', 9201, 1, 15, 16, 20, true);
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status)
values ('28400000-0000-4000-8000-0000000f0001', 'PC1', '2025-11-01', '2025-11-15', '28400000-0000-4000-8000-0000000ba001', 'closed');
-- PC9: the period of the direct session inserts below (both refused: a session never inserts a sheet, Generate saves through dmc_insert_generated_sheet, #3314)
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status)
values ('PC9', '2025-11-01', '2025-11-15', '28400000-0000-4000-8000-0000000ba001', 'closed');
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group) values
  (pg_temp.d(1), 'pgTAP DSS S1', 'NCR', 'Pgtap City', '28400000-0000-4000-8000-0000000c0001', '2024-01-01', '28400000-0000-4000-8000-0000000ba001', 7),
  (pg_temp.d(2), 'pgTAP DSS S2', 'NCR', 'Pgtap City', '28400000-0000-4000-8000-0000000c0001', '2024-01-01', '28400000-0000-4000-8000-0000000ba001', 7);
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  ('28400000-0000-4000-8000-0000000b0001', 'sa', 'on_duty', pg_temp.u(1), '{}'),
  ('28400000-0000-4000-8000-0000000b0002', 'sa', 'on_duty', pg_temp.u(2), '{}');
set local session_replication_role = replica;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), '28400000-0000-4000-8000-0000000b0001', 'Security Assistant'), (pg_temp.d(2), '28400000-0000-4000-8000-0000000b0002', 'Security Assistant');
set local session_replication_role = origin;

-- the sheets: S1 payroll / billing / over-12h supplement / a voided payroll / a digitally signed payroll of another period / a payroll of the other client; S2 payroll
insert into public.dmc_documents (id, detachment_id, client_id, period_code, period_type, period_start, period_end, voided_at) values
  (pg_temp.doc('S1pay'),   pg_temp.d(1), '28400000-0000-4000-8000-0000000c0001', 'PC1', 'payroll',    '2025-11-01', '2025-11-15', null),
  (pg_temp.doc('S1bill'),  pg_temp.d(1), '28400000-0000-4000-8000-0000000c0001', 'PC1', 'billing',    '2025-11-01', '2025-11-15', null),
  (pg_temp.doc('S1bey'),   pg_temp.d(1), '28400000-0000-4000-8000-0000000c0001', 'PC1', 'beyond_12h', '2025-11-01', '2025-11-15', null),
  (pg_temp.doc('S1void'),  pg_temp.d(1), '28400000-0000-4000-8000-0000000c0001', 'PC1', 'payroll',    '2025-11-01', '2025-11-15', now()),
  (pg_temp.doc('S2pay'),   pg_temp.d(2), '28400000-0000-4000-8000-0000000c0001', 'PC1', 'payroll',    '2025-11-01', '2025-11-15', null),
  (pg_temp.doc('S1other'), pg_temp.d(1), '28400000-0000-4000-8000-0000000c0002', 'PC3', 'payroll',    '2025-12-01', '2025-12-15', null);
insert into public.dmc_documents (id, detachment_id, client_id, period_code, period_type, period_start, period_end, signed_pdf_path, signed_pdf_sha256, sign_method, signed_at, signed_by_name)
values (pg_temp.doc('S1dig'), pg_temp.d(1), '28400000-0000-4000-8000-0000000c0001', 'PC2', 'payroll', '2025-11-16', '2025-11-30',
        pg_temp.d(1)::text || '/PC2/payroll/signed-digital.pdf', repeat('d', 64), 'digital', '2025-11-25T04:00:00Z', 'Client Signer');

-- the files the "upload" left in the bucket (a path without an object is the refusal case)
insert into storage.objects (bucket_id, name)
select 'dmc-documents', x from unnest(array[
  pg_temp.sp(1, 'PC1', 'payroll', 1), pg_temp.sp(1, 'PC1', 'payroll', 2), pg_temp.sp(1, 'PC1', 'payroll', 3), pg_temp.sp(1, 'PC1', 'payroll', 4),
  pg_temp.sp(1, 'PC1', 'billing', 5), pg_temp.sp(1, 'PC1', 'beyond_12h', 6), pg_temp.sp(1, 'PC1', 'payroll', 7), pg_temp.sp(2, 'PC1', 'payroll', 8),
  pg_temp.sp(1, 'PC3', 'payroll', 9), pg_temp.sp(1, 'PC2', 'payroll', 10), pg_temp.sp(1, 'PC1', 'payroll', 11), pg_temp.sp(1, 'PC1', 'payroll', 12),
  pg_temp.sp(1, 'PC1', 'payroll', 13), pg_temp.sp(1, 'PC1', 'payroll', 14), pg_temp.sp(1, 'PC1', 'billing', 15), pg_temp.sp(1, 'PC1', 'payroll', 16),
  pg_temp.sp(1, 'PC1', 'billing', 17), pg_temp.sp(1, 'PC1', 'billing', 18), pg_temp.sp(1, 'PC1', 'billing', 19),
  pg_temp.d(1)::text || '/PC1/payroll/unsigned-1700000000001-28400000-0000-4000-8000-000000000001.pdf'
]) x;

-- ---- grants ---------------------------------------------------------------------------------------------------------------------
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_attach_signed_scan(uuid,uuid,text,text,text,text,timestamptz,text,text,uuid)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=false service_role=true', 'EXECUTE: service_role only (a session cannot call the writer with an actor of its choice)');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
            where p.oid = 'public.dmc_attach_signed_scan(uuid,uuid,text,text,text,text,timestamptz,text,text,uuid)'::regprocedure and a.grantee = 0), 0, 'EXECUTE: nothing left for PUBLIC');
select is((select string_agg(r || '=' || (select string_agg(has_table_privilege(r, 'public.dmc_signed_scans', t.k)::text, '' order by t.o) from unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) with ordinality as t(k, o)), ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=falsefalsefalsefalsefalsefalsefalse authenticated=truefalsefalsefalsefalsefalsefalse service_role=truefalsefalsefalsefalsefalsefalse',
          'table: authenticated and service_role hold SELECT only (no INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER), anon nothing, nobody writes it directly');

-- ---- allow: an SA attaches to their own store's sheet ---------------------------------------------------------------------------
select lives_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 1)), 'SA_A attaches a signed copy to their own payroll sheet');
select is(pg_temp.docpath('S1pay') || '|' || (select sign_method || '|' || signed_by_name from public.dmc_documents where id = pg_temp.doc('S1pay')),
          pg_temp.sp(1, 'PC1', 'payroll', 1) || '|paper|Pat Signer', 'the sheet now points at the new file as a paper-signed copy');
select is((select source || '|' || (uploaded_by = pg_temp.u(1))::text || '|' || (sha256 = repeat('a', 64))::text from public.dmc_signed_scans where document_id = pg_temp.doc('S1pay')),
          'sa|true|true', 'one history row: uploaded by SA_A, source sa, sha kept');
select is((select count(*)::int from public.audit_log where action = 'dmc.signed' and resource_id = pg_temp.doc('S1pay')::text and actor_role = 'sa' and metadata->>'source' = 'sa'), 1,
          'the same transaction wrote one dmc.signed audit row for the SA');
-- replace: the earlier copy stays
select lives_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 2), 'Second Signer', p_ip => '203.0.113.7', p_ua => 'Test-UA/1.0'), 'SA_A replaces the signed copy');
select is(pg_temp.nscans('S1pay'), 2, 'replace: the history keeps BOTH copies');
select is((select count(*)::int from public.dmc_signed_scans where document_id = pg_temp.doc('S1pay') and path = pg_temp.sp(1, 'PC1', 'payroll', 1) and signed_by_name = 'Pat Signer'), 1,
          'replace: the first copy row is untouched');
select is(pg_temp.docpath('S1pay'), pg_temp.sp(1, 'PC1', 'payroll', 2), 'replace: the sheet points at the newest copy');
select is((select metadata->>'replaced' from public.audit_log where action = 'dmc.signed' and metadata->>'scan_id' = (select id::text from public.dmc_signed_scans where path = pg_temp.sp(1, 'PC1', 'payroll', 2))), 'true', 'replace: the audit row says it replaced a copy');
select is((select ip || '|' || user_agent from public.audit_log where action = 'dmc.signed' and metadata->>'scan_id' = (select id::text from public.dmc_signed_scans where path = pg_temp.sp(1, 'PC1', 'payroll', 2))), '203.0.113.7|Test-UA/1.0',
          'the audit row carries the request ip and user agent (as logAuditEvent stamps them)');
select lives_ok(pg_temp.att(1, 'S1bill', 'sa', pg_temp.sp(1, 'PC1', 'billing', 5), p_ip => 'not-an-ip'), 'SA_A attaches to their billing sheet too (a malformed ip does not abort it)');
select is((select ip from public.audit_log where action = 'dmc.signed' and resource_id = pg_temp.doc('S1bill')::text), null, 'a malformed ip is stored as NULL');
select lives_ok(pg_temp.att(2, 'S2pay', 'sa', pg_temp.sp(2, 'PC1', 'payroll', 8)), 'SA_B attaches to their own store (S2)');

-- ---- deny: the SA's refusals ----------------------------------------------------------------------------------------------------
select throws_ok(pg_temp.att(2, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 3)), '42501', null, 'SA_B cannot attach to another store''s sheet');
select throws_ok(pg_temp.att(1, 'S2pay', 'sa', pg_temp.sp(2, 'PC1', 'payroll', 8)), '42501', null, 'SA_A cannot attach to another store''s sheet (S2)');
select throws_ok(pg_temp.att(1, 'S1void', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 3)), '42501', null, 'a voided sheet takes no signed copy');
select throws_ok(pg_temp.att(1, 'S1dig', 'sa', pg_temp.sp(1, 'PC2', 'payroll', 10)), '42501', null, 'an SA cannot overwrite the client''s digital signature');
select throws_ok(pg_temp.att(1, 'S1bey', 'sa', pg_temp.sp(1, 'PC1', 'beyond_12h', 6)), '42501', null, 'an SA cannot attach to the over-12h supplement');
select throws_ok(pg_temp.att(1, 'S1other', 'sa', pg_temp.sp(1, 'PC3', 'payroll', 9)), '42501', null, 'a sheet of another client than the store''s client is refused');
select throws_ok(pg_temp.att(3, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 3)), '42501', null, 'an admin account cannot use the SA source');
select throws_ok(pg_temp.att(6, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 3)), '42501', null, 'an account that owns no store (no SA role) is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'admin', pg_temp.sp(1, 'PC1', 'payroll', 3)), '42501', null, 'an SA cannot use the admin source');
select is(pg_temp.nscans('S1pay') || '/' || coalesce(pg_temp.docpath('S1void'), 'none') || '/' || pg_temp.nscans('S1dig'), '2/none/0', 'the refused calls left no history row and no signed path (nothing half written)');

-- ---- deny: bad input -------------------------------------------------------------------------------------------------------------
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 99)), '22023', null, 'a path with no object in the bucket is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'billing', 15)), '22023', null, 'another sheet type''s folder is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(2, 'PC1', 'payroll', 8)), '22023', null, 'another store''s file is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.d(1)::text || '/PC1/payroll/unsigned-1700000000001-28400000-0000-4000-8000-000000000001.pdf'), '22023', null,
                 'an unsigned-* file (the printed sheet) cannot be registered as the signed copy');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 11), 'Pat Signer', (now() + interval '3 days')::text), '22023', null, 'a signed date in the future is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 11), 'Pat Signer', ((now() at time zone 'Asia/Manila')::date + 1)::text || 'T12:00:00+08:00'), '22023', null,
                 'tomorrow''s Manila date (noon PHT, which is under 24 hours ahead after noon) is refused: the rule is calendar days, not instants');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 12), 'Pat Signer', '2025-10-20T04:00:00Z'), '22023', null, 'a signed date before the period began is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 13), '   '), '22023', null, 'a blank signer name is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 14), 'Pat Signer', '2025-11-20T04:00:00Z', 'not-a-sha'), '22023', null, 'a malformed sha256 is refused');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 2)), '23505', null, 'the same file cannot be registered twice');
select is(pg_temp.nscans('S1pay') || '/' || pg_temp.docpath('S1pay'), '2/' || pg_temp.sp(1, 'PC1', 'payroll', 2), 'the refused input left the record as it was');

-- ---- admins ----------------------------------------------------------------------------------------------------------------------
select throws_ok(pg_temp.att(4, 'S1pay', 'admin', pg_temp.sp(1, 'PC1', 'payroll', 14)), '42501', null, 'an admin write-restricted on manhour-dmc is refused by the database itself');
select lives_ok(pg_temp.att(3, 'S1dig', 'admin', pg_temp.sp(1, 'PC2', 'payroll', 10), 'Admin Entered'), 'an editor admin may still replace a digital signature (as before)');
select is((select string_agg(source || ':' || sign_method, ',' order by source) from public.dmc_signed_scans where document_id = pg_temp.doc('S1dig')), 'admin:paper,client:digital',
          'the replaced digital signature is kept in the history');
select is((select count(*)::int from public.audit_log where action = 'dmc.signed' and resource_id = pg_temp.doc('S1dig')::text and actor_role = 'admin'), 1, 'the admin''s upload is audited with their role');
select lives_ok(pg_temp.att(5, 'S1bey', 'admin', pg_temp.sp(1, 'PC1', 'beyond_12h', 6)), 'a super admin may attach to the supplement (admin flow unchanged)');

-- ---- inactive actors (a deactivated account that still holds its role must not write) ----------------------------------------------
update public.profiles set status = 'pending' where id in (pg_temp.u(1), pg_temp.u(3));
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 20)), '42501', null, 'a deactivated SA that still owns the store is refused');
select throws_ok(pg_temp.att(3, 'S1pay', 'admin', pg_temp.sp(1, 'PC1', 'payroll', 21)), '42501', null, 'a deactivated unrestricted admin is refused');
update public.profiles set status = 'active' where id in (pg_temp.u(1), pg_temp.u(3));

-- ---- reading: the policy follows the sheet ---------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.mine(), 6, 'SA_A reads the history of S1 only (payroll 2, billing 1, supplement 1, the digital sheet 2), not S2''s');
select is((select count(*)::int from public.dmc_signed_scans where document_id = pg_temp.doc('S2pay')), 0, 'SA_A reads nothing of another store''s sheet');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.mine(), 1, 'SA_B reads only the S2 history');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.mine(), 0, 'an account that owns no store reads no history');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.mine(), 7, 'an admin reads the history of every store');
-- no session writes at all
select throws_ok($$insert into public.dmc_signed_scans (document_id, path, signed_at, source) values ('28400000-0000-4000-8000-000000000001', 'x/y', now(), 'sa')$$, '42501', null, 'a session cannot insert a history row');
select throws_ok($$update public.dmc_signed_scans set signed_by_name = 'x'$$, '42501', null, 'a session cannot edit a history row');
select throws_ok($$delete from public.dmc_signed_scans$$, '42501', null, 'a session cannot delete a history row');
-- an admin whose classification is read-barred from manhour-dmc sees neither the history nor the stored files; a view-only one (write barred) still sees all
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.mine(), 0, 'an admin barred from manhour-dmc reads no history');
select is((select count(*)::int from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%'), 0, 'an admin barred from manhour-dmc reads no stored file');
select is((select count(*)::int from public.dmc_documents where id = pg_temp.doc('S1pay')), 0, 'and no sheet either (dmc_documents follows the same view predicate, #3175)');
-- #3175 R2-F2: restricted on the PARENT 'manhour' section only (actor 8 'read', actor 9 'all'; manhour-dmc open): the Manhour layout refuses them, so the
-- history and the bucket policies must too. Catches a child-key-only predicate that lets them list and download every generated sheet and signed scan.
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.mine(), 0, 'an admin read-restricted on the parent manhour section reads no history');
select is((select count(*)::int from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%'), 0, 'an admin read-restricted on the parent manhour section reads no stored file');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select is(pg_temp.mine(), 0, 'an admin all-restricted on the parent manhour section reads no history');
select is((select count(*)::int from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%'), 0, 'an admin all-restricted on the parent manhour section reads no stored file');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.mine(), 7, 'an admin who may only VIEW manhour-dmc (write barred) reads the whole history');
select is((select count(*)::int from public.dmc_documents where id = pg_temp.doc('S1pay')), 1, 'and the sheet (#3175)');
select ok((select count(*) from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%') > 0, 'and the stored files');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select ok((select count(*) from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%') > 0, 'an unrestricted admin reads the stored files');
reset role;
set local role anon;
select throws_ok($$select count(*) from public.dmc_signed_scans$$, '42501', null, 'anon cannot read the history');
reset role;

-- ---- stored files: no session deletes or re-creates one -------------------------------------------------------------------------
select set_config('storage.allow_delete_query', 'true', true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.n($$delete from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%'$$), 0, 'an editor admin deletes no stored file (a history row must keep resolving)');
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.n($$delete from storage.objects where bucket_id = 'dmc-documents' and name like '28400000-%'$$), 0, 'a super admin deletes none either');
reset role;
select is((select count(*)::int from storage.objects where bucket_id = 'dmc-documents' and name = pg_temp.sp(1, 'PC1', 'payroll', 1)), 1, 'the first copy of S1 payroll is still in the bucket');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.errc(format('insert into storage.objects (bucket_id, name) values (%L, %L)', 'dmc-documents', pg_temp.sp(1, 'PC1', 'payroll', 1))), '23505', 'the same path cannot be re-created');
reset role;
set local role service_role;
select is(pg_temp.n(format('delete from storage.objects where bucket_id = %L and name = %L', 'dmc-documents',
                           pg_temp.d(1)::text || '/PC1/payroll/unsigned-1700000000001-28400000-0000-4000-8000-000000000001.pdf')), 1, 'the service client still removes an unreferenced file (upload cleanup)');
reset role;

-- ---- dmc_documents: a session cannot write the signed_* columns ---------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28400000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select throws_ok($$update public.dmc_documents set signed_pdf_path = 'x/y/z/signed-1.pdf' where id = '28400000-0000-4000-8000-000000000007'$$, '42501',
                 'This page is out of date — reload it, then attach the signed copy again.', 'a session update of signed_pdf_path (the previous build) is refused with the reload text');
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, signed_at)
                   values ('28400000-0000-4000-8000-0000000d0001', '28400000-0000-4000-8000-0000000c0001', 'PC9', 'payroll', '2025-11-01', '2025-11-15', now())$$, '42501',
                 'This page is out of date — reload it, then attach the signed copy again.', 'a session insert carrying signed_at is refused with the reload text');
select is(pg_temp.n($$update public.dmc_documents set reviewed_by_name = 'Rev Iewer' where id = '28400000-0000-4000-8000-000000000001'$$), 1, 'a session still edits the other columns of a sheet');
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end)
                  values ('28400000-0000-4000-8000-0000000d0001', '28400000-0000-4000-8000-0000000c0001', 'PC9', 'payroll', '2025-11-01', '2025-11-15')$$, '42501',
                 'A DMC sheet is saved through Generate.', 'a session never inserts a sheet directly: Generate saves through dmc_insert_generated_sheet (#3314)');
reset role;
set local role service_role;
select is(pg_temp.n($$update public.dmc_documents set signed_by_ip = '203.0.113.9', signed_at = now(), sign_method = 'digital' where id = '28400000-0000-4000-8000-000000000007'$$), 1,
          'the service client (the client portal''s digital signature) still writes the signed_* columns');
reset role;

-- ---- a retried upload reuses its first result ----------------------------------------------------------------------------------
select is((pg_temp.attj(1, 'S1bill', pg_temp.sp(1, 'PC1', 'billing', 17), 'aaaaaaaa-0000-4000-8000-000000000001'))->>'repeat', 'false', 'the first call of a submission writes (repeat = false)');
select is((pg_temp.attj(1, 'S1bill', pg_temp.sp(1, 'PC1', 'billing', 18), 'aaaaaaaa-0000-4000-8000-000000000001'))->>'repeat', 'true', 'the retry (a new file, same submission id) is a repeat');
select is((select count(distinct id)::int from public.dmc_signed_scans where client_submission_id = 'aaaaaaaa-0000-4000-8000-000000000001')::text || '/' || pg_temp.nscans('S1bill') || '/'
          || (select count(*)::int from public.audit_log where action = 'dmc.signed' and resource_id = pg_temp.doc('S1bill')::text) || '/' || pg_temp.docpath('S1bill'),
          '1/2/2/' || pg_temp.sp(1, 'PC1', 'billing', 17), 'the retry wrote nothing: one history row for the submission, one audit row, the sheet still points at the first file');
select is((pg_temp.attj(1, 'S1bill', pg_temp.sp(1, 'PC1', 'billing', 18), 'aaaaaaaa-0000-4000-8000-000000000001'))->>'scan_id',
          (select id::text from public.dmc_signed_scans where client_submission_id = 'aaaaaaaa-0000-4000-8000-000000000001'), 'a repeat hands back the first call''s scan id');
-- Catches: a used submission id carrying another file, signer or signing date answered the first copy's success (the caller was told a copy that was
-- never attached is on file). The retry above (same payload, fresh storage path) is still a repeat.
select throws_ok(pg_temp.att(1, 'S1bill', 'sa', pg_temp.sp(1, 'PC1', 'billing', 18), p_sha => repeat('b', 64), p_sub => 'aaaaaaaa-0000-4000-8000-000000000001'), 'EWD02', null, 'the same submission id with another file (hash) is refused');
select throws_ok(pg_temp.att(1, 'S1bill', 'sa', pg_temp.sp(1, 'PC1', 'billing', 18), p_name => 'Other Signer', p_sub => 'aaaaaaaa-0000-4000-8000-000000000001'), 'EWD02', null, 'the same submission id with another signer is refused');
select throws_ok(pg_temp.att(1, 'S1bill', 'sa', pg_temp.sp(1, 'PC1', 'billing', 18), p_at => '2025-11-21T04:00:00Z', p_sub => 'aaaaaaaa-0000-4000-8000-000000000001'), 'EWD02', null, 'the same submission id with another signing date is refused');
select throws_ok(pg_temp.att(5, 'S1bill', 'admin', pg_temp.sp(1, 'PC1', 'billing', 18), p_sub => 'aaaaaaaa-0000-4000-8000-000000000001'), '42501', null, 'another actor cannot reuse the submission id');
select throws_ok(pg_temp.att(1, 'S1pay', 'sa', pg_temp.sp(1, 'PC1', 'payroll', 3), p_sub => 'aaaaaaaa-0000-4000-8000-000000000001'), '42501', null, 'the same actor cannot reuse it for another sheet');

-- ---- a replay of a submission that a later copy has replaced ---------------------------------------------------------------------
-- Catches: upload A commits (response lost), upload B commits (response lost too), the user restores A: the replay would answer A's old success while B
-- stays the sheet's current copy (the form says "attached", the record says otherwise). It must answer 'superseded' and write nothing.
select is((pg_temp.attj(1, 'S1bill', pg_temp.sp(1, 'PC1', 'billing', 19), 'aaaaaaaa-0000-4000-8000-000000000002'))->>'repeat', 'false', 'B (a second submission) replaces A as the current copy');
select is((pg_temp.attj(1, 'S1bill', pg_temp.sp(1, 'PC1', 'billing', 18), 'aaaaaaaa-0000-4000-8000-000000000001'))->>'superseded', 'true', 'replaying A after B answers superseded, not A''s old success');
select is(pg_temp.nscans('S1bill')::text || '/' || (select count(*)::int from public.audit_log where action = 'dmc.signed' and resource_id = pg_temp.doc('S1bill')::text) || '/' || pg_temp.docpath('S1bill'),
          '3/3/' || pg_temp.sp(1, 'PC1', 'billing', 19), 'the superseded replay wrote nothing: still three history rows and audit rows, the sheet still points at B');
select is((pg_temp.attj(1, 'S1bill', pg_temp.sp(1, 'PC1', 'billing', 18), 'aaaaaaaa-0000-4000-8000-000000000002'))->>'repeat', 'true', 'replaying B (the current copy) is the normal replay');
select throws_ok(pg_temp.att(1, 'S1bill', 'sa', pg_temp.sp(1, 'PC1', 'billing', 18), p_sha => repeat('b', 64), p_sub => 'aaaaaaaa-0000-4000-8000-000000000001'), 'EWD02', null, 'a superseded replay with another file is refused too, not answered superseded');

-- ---- the history outlives its sheet; backfill ----------------------------------------------------------------------------------
select throws_ok($$delete from public.dmc_documents where id = '28400000-0000-4000-8000-000000000001'$$, '23503', null, 'deleting a sheet that has history is refused (the history is never cascaded away)');
insert into public.dmc_documents (id, detachment_id, client_id, period_code, period_type, period_start, period_end, signed_pdf_path, signed_pdf_sha256, sign_method, signed_at, signed_by_name)
values (pg_temp.doc('S1old'), pg_temp.d(1), '28400000-0000-4000-8000-0000000c0001', 'PC4', 'billing', '2025-10-01', '2025-10-15', pg_temp.d(1)::text || '/PC4/billing/signed-1.pdf', null, 'paper', null, null);
insert into public.dmc_signed_scans (document_id, path, sha256, signed_by_name, signed_at, sign_method, source, uploaded_by, uploaded_at)
select d.id, d.signed_pdf_path, d.signed_pdf_sha256, d.signed_by_name, coalesce(d.signed_at, d.updated_at), 'paper', 'admin', null, d.updated_at
  from public.dmc_documents d
 where d.signed_pdf_path is not null and d.sign_method = 'paper'
on conflict (path) do nothing;
select is((select source || '|' || coalesce(uploaded_by::text, 'none') || '|' || (sha256 is null)::text from public.dmc_signed_scans where document_id = pg_temp.doc('S1old')), 'admin|none|true',
          'the backfill statement takes a legacy paper row with no sha / date / name (a real old row) and skips the ones already in the history');
select is((select count(*)::int from public.dmc_signed_scans where document_id = pg_temp.doc('S1pay')), 2, 'the backfill added nothing for a sheet already in the history');

select * from finish();
rollback;
