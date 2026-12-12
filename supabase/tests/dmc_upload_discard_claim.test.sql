-- Proof for public.dmc_claim_upload_discard and the tombstone check of dmc_insert_generated_sheet / dmc_regenerate / dmc_refresh_beyond_supplement
-- (migration 20270213100000, issue #53). Run by `supabase test db` as the REAL session roles (`set local role` + request.jwt.claims).
-- Everything rolls back; synthetic fixtures only. Actor A: an active admin with DMC edit + view.
--
-- Failures this catches in production:
--   * the app's upload cleanup deleting a PDF that a sheet row already references (the claim must answer false and leave the row, and no tombstone, behind);
--   * a save accepted for a path the app already claimed for discard, i.e. a live sheet pointing at a file the cleanup then deletes (each save function must refuse
--     22023 'invalid input' for a tombstoned path, and a fresh path must still save: the positive arms);
--   * a signed-in or anonymous caller claiming (and so poisoning) any path, or reading / writing the tombstone table directly (deny arms; service_role is the allow arm);
--   * a replaced save function dropping its grants or its pinned search_path (the h28 / h33 shapes);
--   * (R1-B1) a signed-in editor pointing a live sheet at a claimed path with a raw UPDATE of pdf_path, past the lock and the tombstone (the BEFORE UPDATE guard refuses a
--     session change; an unrelated column and the definer writers still pass);
--   * (R2-B1) service_role doing the same: it may re-point a sheet at a fresh path (allow) but is refused 22023 for a tombstoned path (deny);
--   * the 'void' action of dmc_refresh_beyond_supplement, which carries no PDF path, failing on the new lock branch.
-- The REPEATABLE READ refusals (R1-B2) are in dmc_upload_discard_claim_isolation.test.sql (its own file: the level is set before the first query), and the two-session race
-- is scripts/sql-arms/20270213100000-dmc-upload-discard-claim-race.mjs.
-- The two orders of the real race (writer first, claim first) are covered one after the other: the writer commits and the claim answers false; the claim commits and the
-- writer refuses. A pgTAP file is one session, so it cannot interleave two transactions; the advisory lock that makes the two orders exclusive is the same call in both functions.
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('28500000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
-- generate path (DUC1), regenerate path (DUC2), supplement path (DUC3, strict tail with a uuid); n keeps them apart
create function pg_temp.pg(n int) returns text language sql immutable as $$ select '28500000-0000-4000-8000-0000000d0001/DUC1/payroll/unsigned-' || n || '.pdf' $$;
create function pg_temp.pr(n int) returns text language sql immutable as $$ select '28500000-0000-4000-8000-0000000d0001/DUC2/payroll/unsigned-' || n || '.pdf' $$;
create function pg_temp.ps(n int) returns text language sql immutable as $$ select '28500000-0000-4000-8000-0000000d0001/DUC3/beyond_12h/unsigned-' || n || '-28500000-0000-4000-8000-0000000e0001.pdf' $$;
create function pg_temp.gen(p_pdf text) returns text language sql stable as $$
  select format('select * from public.dmc_insert_generated_sheet(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L::jsonb)',
                '28500000-0000-4000-8000-0000000d0001', '28500000-0000-4000-8000-0000000c0001', 'DUC1', 'payroll', '2026-11-01', '2026-11-15',
                '28500000-0000-4000-8000-0000000ba001', p_pdf, 'Prep Name', 'Rev Name', 'Group 7', '{"props":{"guards":[]}}') $$;
create function pg_temp.reg(p_pdf text) returns text language sql stable as $$
  select format('select public.dmc_regenerate(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L::jsonb, %L)',
                '28500000-0000-4000-8000-0000000d0001', 'DUC2', 'payroll', '2026-11-01', '2026-11-15', '28500000-0000-4000-8000-0000000c0001',
                'because', pg_temp.u(1), p_pdf, 'Prep Name', 'Rev Name', '{"props":{"guards":[]}}', 'Group 7') $$;
create function pg_temp.ref(p_action text, p_expected uuid, p_pdf text) returns text language sql stable as $$
  select format('select public.dmc_refresh_beyond_supplement(%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                (select id from public.dmc_documents where period_code = 'DUC3' and period_type = 'payroll'), p_expected, p_action, p_pdf, 'because', pg_temp.u(1),
                'Prep Name', 'Rev Name', 'Group 7') $$;
create function pg_temp.tomb(p_path text) returns int language sql stable as $$ select count(*)::int from public.dmc_discarded_uploads where path = p_path $$;
create function pg_temp.nrows(p_path text) returns int language sql stable as $$ select count(*)::int from public.dmc_documents where pdf_path = p_path $$;
grant execute on function pg_temp.u(int), pg_temp.pg(int), pg_temp.pr(int), pg_temp.ps(int), pg_temp.gen(text), pg_temp.reg(text), pg_temp.ref(text, uuid, text),
  pg_temp.tomb(text), pg_temp.nrows(text) to public;

-- ---- fixtures ------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values (pg_temp.u(1), 'pgtap-duc-1@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(1);
insert into public.clients (id, name) values ('28500000-0000-4000-8000-0000000c0001', 'pgTAP DUC client');
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('28500000-0000-4000-8000-0000000ba001', 9285, 1, 15, 16, 20, true);
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id)
values ('28500000-0000-4000-8000-0000000d0001', 'pgTAP DUC store', 'NCR', 'Pgtap City', '28500000-0000-4000-8000-0000000c0001', '2025-01-01', '28500000-0000-4000-8000-0000000ba001');
-- the calendar row Generate checked its dates against (closed, the same dates as the sheet)
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status)
values ('DUC1', '2026-11-01', '2026-11-15', '28500000-0000-4000-8000-0000000ba001', 'closed');
-- live sheets: DUC2 (the one Regenerate replaces), DUC3 (the payroll sheet a supplement hangs on), and one that already references a path (the claim must keep it)
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, batch_id) values
  ('28500000-0000-4000-8000-0000000d0001', '28500000-0000-4000-8000-0000000c0001', 'DUC2', 'payroll', '2026-11-01', '2026-11-15', '28500000-0000-4000-8000-0000000ba001'),
  ('28500000-0000-4000-8000-0000000d0001', '28500000-0000-4000-8000-0000000c0001', 'DUC3', 'payroll', '2026-11-01', '2026-11-15', '28500000-0000-4000-8000-0000000ba001');
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, batch_id, pdf_path)
values ('28500000-0000-4000-8000-0000000d0001', '28500000-0000-4000-8000-0000000c0001', 'DUC4', 'payroll', '2026-11-01', '2026-11-15', '28500000-0000-4000-8000-0000000ba001',
        '28500000-0000-4000-8000-0000000d0001/DUC4/payroll/unsigned-1.pdf');
-- every file the save functions accept must exist in the bucket (fresh: the generate path wants an object under 15 minutes old, as the table default gives)
insert into storage.objects (bucket_id, name) values
  ('dmc-documents', pg_temp.pg(1)), ('dmc-documents', pg_temp.pg(3)),
  ('dmc-documents', pg_temp.pr(4)), ('dmc-documents', pg_temp.pr(5)),
  ('dmc-documents', pg_temp.ps(6)), ('dmc-documents', pg_temp.ps(7));

-- ---- grants: the claim and the table are service-role only; the replaced writers keep their grants and their search_path ---------
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_claim_upload_discard(text)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=false service_role=true', 'claim EXECUTE: service_role only');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.dmc_claim_upload_discard(text)'::regprocedure and a.grantee = 0),
          0, 'claim EXECUTE: nothing left for PUBLIC');
select is((select string_agg(r || '=' || has_table_privilege(r, 'public.dmc_discarded_uploads', 'select,insert,update,delete')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=false service_role=true', 'tombstone table: no session grant, service_role has it');
select is((select relrowsecurity from pg_class where oid = 'public.dmc_discarded_uploads'::regclass), true, 'tombstone table: RLS is on');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dmc_discarded_uploads'), 0, 'tombstone table: no policy admits a session');
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_insert_generated_sheet(uuid,uuid,text,text,date,date,uuid,text,text,text,text,jsonb)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=true service_role=false', 'dmc_insert_generated_sheet keeps its grants');
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_regenerate(uuid,text,text,date,date,uuid,text,uuid,text,text,text,jsonb,text,uuid)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=true service_role=true', 'dmc_regenerate keeps its grants');
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_refresh_beyond_supplement(uuid,uuid,text,text,text,uuid,text,text,text)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=true service_role=false', 'dmc_refresh_beyond_supplement keeps its grants');
select is((select count(*)::int from pg_proc p
            where p.oid in ('public.dmc_insert_generated_sheet(uuid,uuid,text,text,date,date,uuid,text,text,text,text,jsonb)'::regprocedure,
                            'public.dmc_regenerate(uuid,text,text,date,date,uuid,text,uuid,text,text,text,jsonb,text,uuid)'::regprocedure,
                            'public.dmc_refresh_beyond_supplement(uuid,uuid,text,text,text,uuid,text,text,text)'::regprocedure)
              and p.prosecdef and p.proconfig = array['search_path=public']), 3, 'the three save functions are still SECURITY DEFINER with search_path pinned');

-- ---- deny: a session may not claim a path or reach the tombstones ----------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(format('select public.dmc_claim_upload_discard(%L)', pg_temp.pg(9)), '42501', null, 'a signed-in admin cannot claim a path');
select throws_ok('select count(*) from public.dmc_discarded_uploads', '42501', null, 'a signed-in admin cannot read the tombstones');
reset role;
set local role anon;
select throws_ok(format('select public.dmc_claim_upload_discard(%L)', pg_temp.pg(9)), '42501', null, 'anon cannot claim a path');
reset role;
select is(pg_temp.tomb(pg_temp.pg(9)), 0, 'the refused claims left no tombstone');

-- ---- allow: the service role claims an unreferenced path; a referenced path is kept ---------------------------------------------
set local role service_role;
select is(public.dmc_claim_upload_discard(pg_temp.pg(1)), true, 'claim on an unreferenced path answers true');
select is(pg_temp.tomb(pg_temp.pg(1)), 1, 'claim on an unreferenced path records the tombstone');
select is(public.dmc_claim_upload_discard(pg_temp.pg(1)), true, 'claiming the same path again still answers true');
select is(pg_temp.tomb(pg_temp.pg(1)), 1, 'a repeated claim keeps one tombstone');
select throws_ok('select public.dmc_claim_upload_discard('''')', '22023', 'invalid input', 'a blank path is refused');
-- the path a live sheet row references: the cleanup must keep the file
select is(public.dmc_claim_upload_discard('28500000-0000-4000-8000-0000000d0001/DUC4/payroll/unsigned-1.pdf'), false, 'claim on a referenced path answers false');
select is(pg_temp.tomb('28500000-0000-4000-8000-0000000d0001/DUC4/payroll/unsigned-1.pdf'), 0, 'claim on a referenced path records no tombstone');
reset role;
select is(pg_temp.nrows('28500000-0000-4000-8000-0000000d0001/DUC4/payroll/unsigned-1.pdf'), 1, 'claim on a referenced path leaves the sheet row intact');

-- ---- the save functions refuse a tombstoned path and still save a fresh one ----------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
-- generate: pg(1) was claimed above
select throws_ok(pg_temp.gen(pg_temp.pg(1)), '22023', 'invalid input', 'dmc_insert_generated_sheet refuses a tombstoned path');
reset role;
select is(pg_temp.nrows(pg_temp.pg(1)), 0, 'the refused generate saved no sheet at the tombstoned path');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.gen(pg_temp.pg(3)), 'dmc_insert_generated_sheet saves a fresh path');
reset role;
select is(pg_temp.nrows(pg_temp.pg(3)), 1, 'the fresh generate left its sheet row');
-- writer first, claim second: the committed row keeps the upload
set local role service_role;
select is(public.dmc_claim_upload_discard(pg_temp.pg(3)), false, 'claim after a committed save of the path answers false');
reset role;
select is(pg_temp.tomb(pg_temp.pg(3)), 0, 'claim after a committed save records no tombstone');

-- regenerate: claim first, writer second
set local role service_role;
select is(public.dmc_claim_upload_discard(pg_temp.pr(4)), true, 'claim on the regenerate path answers true');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.reg(pg_temp.pr(4)), '22023', 'invalid input', 'dmc_regenerate refuses a tombstoned path');
reset role;
select is((select count(*)::int from public.dmc_documents where period_code = 'DUC2' and voided_at is null and pdf_path is null), 1,
          'the refused regenerate voided nothing: the live sheet is untouched');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.reg(pg_temp.pr(5)), 'dmc_regenerate replaces the sheet with a fresh path');
reset role;
select is((select pdf_path from public.dmc_documents where period_code = 'DUC2' and voided_at is null), pg_temp.pr(5), 'the replacement is the live sheet, with the fresh path');

-- supplement: claim first, writer second; void (no path) still works
set local role service_role;
select is(public.dmc_claim_upload_discard(pg_temp.ps(6)), true, 'claim on the supplement path answers true');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.ref('create', null, pg_temp.ps(6)), '22023', 'invalid input', 'dmc_refresh_beyond_supplement refuses a tombstoned path');
select lives_ok(pg_temp.ref('create', null, pg_temp.ps(7)), 'dmc_refresh_beyond_supplement creates a supplement at a fresh path');
select lives_ok(pg_temp.ref('void', (select id from public.dmc_documents where period_code = 'DUC3' and period_type = 'beyond_12h' and voided_at is null), null),
                'dmc_refresh_beyond_supplement void (no path) still works');
reset role;

-- ---- R1-B1: a session cannot re-point a sheet at another path with a raw UPDATE --------------------------------------------------------
-- (the live DUC2 sheet holds pr(5); pg(1) is tombstoned)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28500000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(format('update public.dmc_documents set pdf_path = %L where period_code = ''DUC2'' and voided_at is null', pg_temp.pg(1)), '42501', null,
                 'a signed-in editor cannot re-point a sheet at another PDF path with a raw UPDATE');
select lives_ok($q$update public.dmc_documents set group_label = 'Group 9' where period_code = 'DUC2' and voided_at is null$q$, 'a signed-in editor can still update another column of the sheet');
reset role;
select is((select pdf_path from public.dmc_documents where period_code = 'DUC2' and voided_at is null), pg_temp.pr(5), 'the refused UPDATE left the sheet path as it was');
-- R2-B1: service_role is not a session but still honours the claim: a fresh path is allowed, a tombstoned one (pr(4), claimed above) is refused 22023
set local role service_role;
select lives_ok(format('update public.dmc_documents set pdf_path = %L where period_code = ''DUC2'' and voided_at is null', pg_temp.pr(10)), 'service_role may change a sheet path to a fresh path');
reset role;
select is((select pdf_path from public.dmc_documents where period_code = 'DUC2' and voided_at is null), pg_temp.pr(10), 'the service_role UPDATE to a fresh path changed the sheet path');
set local role service_role;
select throws_ok(format('update public.dmc_documents set pdf_path = %L where period_code = ''DUC2'' and voided_at is null', pg_temp.pr(4)), '22023', 'invalid input',
                 'service_role cannot re-point a sheet at a path the app claimed for discard');
reset role;
select is((select pdf_path from public.dmc_documents where period_code = 'DUC2' and voided_at is null), pg_temp.pr(10), 'the refused service_role UPDATE left the sheet path as it was');

select * from finish();
rollback;
