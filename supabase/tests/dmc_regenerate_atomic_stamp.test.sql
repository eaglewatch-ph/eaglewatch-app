-- Proof for public.dmc_regenerate (migration 20270115100200): the payroll / billing DMC Regenerate voids the live document and inserts its
-- replacement WITH the PDF path, prepared/reviewed names, frozen chart and group label in the one call. Run by `supabase test db` as the REAL
-- session roles (`set local role` + request.jwt.claims). Everything rolls back; synthetic fixtures only.
--
-- Failures this catches in production (issue #2792):
--   * the replacement inserted with pdf_path NULL and stamped by a second statement: when that statement failed, the old document was already
--     void and the only live one had no PDF (the new row must be complete after ONE call);
--   * a bad stamp (a file that was never uploaded, or another period's file) voiding the live document anyway (it must refuse BEFORE the void);
--   * the DEPLOYED app, which still calls with the eight named arguments, breaking in the deploy gap (the old call shape must still work);
--   * a changed signature dropping its grants (anon/PUBLIC open, or authenticated shut) or leaving two overloads behind (ambiguous call);
--   * a non-admin / inactive / anon / service-role caller reaching a SECURITY DEFINER writer of dmc_documents;
--   * (#2860) a VIEW-ONLY admin (classification restricted to read on 'manhour-dmc') calling the RPC directly past the server action's gate;
--   * (#2861) the caller's client id / period dates (not the replaced row's) landing on the replacement, or a regenerate with nothing live;
--   * (#2862) created_by taken from the caller-supplied p_actor instead of auth.uid();
--   * (R1-F1) a view-only admin voiding / replacing a DMC, adding line items or files by writing the tables and the dmc-documents bucket directly
--     (the FOR ALL policies asked only for the admin role), while editor admins and super admins must keep every write the server actions make.
-- Actors: A admin, unrestricted classification (active) · N non-admin (active) · I admin but inactive · V admin restricted 'write' on manhour-dmc
-- W admin restricted 'all' on manhour-dmc · S super_admin with no classification.
begin;
create extension if not exists pgtap with schema extensions;
select plan(95);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('28300000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
-- the new-shape call as SQL text: period code, pdf path (null = none)
create function pg_temp.q(p_period text, p_pdf text) returns text language sql stable as $$
  select format('select public.dmc_regenerate(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L::jsonb, %L)',
                '28300000-0000-4000-8000-0000000d0001', p_period, 'payroll', '2026-11-01', '2026-11-15', '28300000-0000-4000-8000-0000000c0001',
                'because', pg_temp.u(1), p_pdf, 'Prep Name', 'Rev Name', '{"props":{"guards":[]}}', 'Group 7') $$;
-- the eight-named-argument call the deployed app makes today
create function pg_temp.q8(p_period text) returns text language sql stable as $$
  select format('select public.dmc_regenerate(p_detachment_id => %L, p_period_code => %L, p_period_type => %L, p_period_start => %L, p_period_end => %L, p_client_id => %L, p_reason => %L, p_actor => %L)',
                '28300000-0000-4000-8000-0000000d0001', p_period, 'payroll', '2026-11-01', '2026-11-15', '28300000-0000-4000-8000-0000000c0001',
                'because', pg_temp.u(1)) $$;
-- the new-shape call with the live id the caller read (p_expected_live_id)
create function pg_temp.qx(p_period text, p_pdf text, p_expected uuid) returns text language sql stable as $$
  select format('select public.dmc_regenerate(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L::jsonb, %L, %L)',
                '28300000-0000-4000-8000-0000000d0001', p_period, 'payroll', '2026-11-01', '2026-11-15', '28300000-0000-4000-8000-0000000c0001',
                'because', pg_temp.u(1), p_pdf, 'Prep Name', 'Rev Name', '{"props":{"guards":[]}}', 'Group 7', p_expected) $$;
-- the new-shape call with a caller-chosen client, dates and actor (the arguments the function must ignore)
create function pg_temp.qd(p_period text, p_client uuid, p_start text, p_end text, p_actor uuid) returns text language sql stable as $$
  select format('select public.dmc_regenerate(%L, %L, %L, %L, %L, %L, %L, %L)',
                '28300000-0000-4000-8000-0000000d0001', p_period, 'payroll', p_start, p_end, p_client, 'because', p_actor) $$;
create function pg_temp.pp(p_period text, n int) returns text language sql immutable as $$
  select '28300000-0000-4000-8000-0000000d0001/' || p_period || '/payroll/unsigned-' || n || '.pdf' $$;
create function pg_temp.live(p_period text) returns int language sql stable as $$
  select count(*)::int from public.dmc_documents where period_code = p_period and period_type = 'payroll' and voided_at is null $$;
create function pg_temp.liveid(p_period text) returns uuid language sql stable as $$
  select id from public.dmc_documents where period_code = p_period and period_type = 'payroll' and voided_at is null $$;
-- rows a statement changed (a row an RLS policy hides is simply not counted, with no error)
create function pg_temp.n(q text) returns int language plpgsql as $f$ declare c int; begin execute q; get diagnostics c = row_count; return c; end $f$;
create function pg_temp.total(p_period text) returns int language sql stable as $$
  select count(*)::int from public.dmc_documents where period_code = p_period and period_type = 'payroll' $$;
grant execute on function pg_temp.u(int), pg_temp.q(text, text), pg_temp.q8(text), pg_temp.qx(text, text, uuid), pg_temp.qd(text, uuid, text, text, uuid), pg_temp.pp(text, int), pg_temp.live(text), pg_temp.liveid(text), pg_temp.total(text), pg_temp.n(text) to public;

-- ---- fixtures ------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-dra-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 9) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(1);
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['admin'], status = 'inactive' where id = pg_temp.u(3);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = pg_temp.u(4);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = pg_temp.u(5);
update public.profiles set roles = array['super_admin'], status = 'active', admin_classifications = '{}' where id = pg_temp.u(6);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations'] where id = pg_temp.u(7);
-- 8 / 9: editors with NO restriction on manhour-dmc but restricted on the PARENT 'manhour' section ('read' / 'all'): the Manhour layout refuses them (#3175 R1-B1)
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = pg_temp.u(8);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['discipline'] where id = pg_temp.u(9);
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'manhour-dmc', 'write'), ('hr', 'manhour-dmc', 'all'), ('operations', 'manhour-dmc', 'read'),
  ('materials', 'manhour', 'read'), ('discipline', 'manhour', 'all') on conflict do nothing;
insert into public.clients (id, name) values ('28300000-0000-4000-8000-0000000c0001', 'pgTAP DRA client'), ('28300000-0000-4000-8000-0000000c0002', 'pgTAP DRA other client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('28300000-0000-4000-8000-0000000d0001', 'pgTAP DRA store', 'NCR', 'Pgtap City', '28300000-0000-4000-8000-0000000c0001', '2025-01-01');
-- one live payroll sheet per scenario: DRA1 (stamped regenerate), DRA2 (old 8-argument call), DRA3 (refusals), DRA4 (denied callers),
-- DRA5/DRA6 (stale), DRA7 (super admin), DRA8 (caller-chosen client/dates), DRA9 (caller-chosen actor), DRA10 (no live row at all)
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
select '28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA' || n, 'payroll', '2026-11-01', '2026-11-15', 'old/' || n || '.pdf'
  from generate_series(1, 9) n;
-- #3314: DRA1's sheet was made under a payroll batch (its period dates come from that calendar); the regenerated replacement must keep it
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('28300000-0000-4000-8000-0000000ba001', 9283, 1, 15, 16, 20, true);
update public.dmc_documents set batch_id = '28300000-0000-4000-8000-0000000ba001' where period_code = 'DRA1';
-- DRA11: the live row whose client is corrected after the caller read it (R1-B1)
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA11', 'payroll', '2026-11-01', '2026-11-15', 'old/11.pdf');
-- DRA15: the live row whose client is corrected after a caller that sends no expected id (but a PDF and chart) rendered it (R2-B1)
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA15', 'payroll', '2026-11-01', '2026-11-15', 'old/15.pdf');
-- the files the "upload" left in the bucket: DRA1 and DRA3's own (n = 1), a loose-named file, and a file of ANOTHER period (DRA2's) that DRA3 must not accept
insert into storage.objects (bucket_id, name) values
  ('dmc-documents', pg_temp.pp('DRA1', 1)), ('dmc-documents', pg_temp.pp('DRA3', 1)), ('dmc-documents', pg_temp.pp('DRA2', 1)), ('dmc-documents', pg_temp.pp('DRA5', 1)), ('dmc-documents', pg_temp.pp('DRA6', 1)), ('dmc-documents', pg_temp.pp('DRA15', 1)),
  ('dmc-documents', '28300000-0000-4000-8000-0000000d0001/DRA3/payroll/unsigned-x.pdf');

-- ---- grants and signature ------------------------------------------------------------------------------------------------------
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_regenerate(uuid,text,text,date,date,uuid,text,uuid,text,text,text,jsonb,text,uuid)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=true service_role=true', 'EXECUTE: authenticated and service_role as before, anon closed');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
            where p.oid = 'public.dmc_regenerate(uuid,text,text,date,date,uuid,text,uuid,text,text,text,jsonb,text,uuid)'::regprocedure and a.grantee = 0),
          0, 'EXECUTE: nothing left for PUBLIC');
select is((select count(*)::int from pg_proc where proname = 'dmc_regenerate' and pronamespace = 'public'::regnamespace), 1,
          'one dmc_regenerate only: the old eight-argument overload is gone, so a named call is not ambiguous');

-- ---- deny: who may not call it -------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', pg_temp.pp('DRA1', 1)), '42501', 'not authorized', 'a non-admin account is refused');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', pg_temp.pp('DRA1', 1)), '42501', 'account is not active', 'an inactive admin is refused');
reset role;
set local role anon;
select throws_ok(pg_temp.q('DRA4', null), '42501', null, 'anon has no EXECUTE');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok(pg_temp.q('DRA4', null), '42501', 'account is not active', 'service_role is granted but the body refuses it (no auth.uid())');
reset role;
select is(pg_temp.total('DRA4'), 1, 'the refused calls wrote nothing and voided nothing');
-- #2860: view-only admins (restricted to read, by 'write' or 'all') are refused by the database itself, not only by the server action
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', null), '42501', 'not authorized', 'an admin whose classification is write-restricted on manhour-dmc is refused');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', null), '42501', 'not authorized', 'an admin whose classification is all-restricted on manhour-dmc is refused');
reset role;
select is(pg_temp.total('DRA4') || '/' || pg_temp.live('DRA4'), '1/1', 'view-only admins voided nothing and inserted nothing');
-- #3175 (R1-B2): an admin who may EDIT but not VIEW the section (actor 7, restricted 'read') is refused by both definer RPCs too. Without the view
-- check, regenerate would void the live DRA4 sheet and insert a replacement, and a refresh 'void' would answer EWD01 (live id mismatch) instead of
-- 42501, so a read-restricted editor could still void / replace sheets and probe which exist by calling them directly.
create temp table dra_b2 as select pg_temp.liveid('DRA4') as id4;
grant select on dra_b2 to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', null), '42501', 'not authorized', 'dmc_regenerate: a read-restricted editor (edit right, no view right) is refused');
select throws_ok(format('select public.dmc_refresh_beyond_supplement(%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                        (select id4 from dra_b2), gen_random_uuid(), 'void', null, 'because', pg_temp.u(7), null, null, null),
                 '42501', 'not authorized', 'dmc_refresh_beyond_supplement: a read-restricted editor (edit right, no view right) is refused');
reset role;
select is(pg_temp.total('DRA4') || '/' || pg_temp.live('DRA4') || '/' || pg_temp.liveid('DRA4')::text, '1/1/' || (select id4 from dra_b2)::text,
          'the read-restricted editor voided nothing and inserted nothing');
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA4' and period_type = 'beyond_12h'), 0, 'the read-restricted editor created no supplement');
-- #3175 (R1-B1): the Manhour layout needs view on 'manhour' too, so an editor restricted on the PARENT section (actor 8 'read', actor 9 'all') but not on
-- manhour-dmc is refused by both definer RPCs, as the actions refuse them; a child-only check let them void / replace sheets by calling the RPCs.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', null), '42501', 'not authorized', 'dmc_regenerate: an editor read-restricted on the parent manhour section is refused');
select throws_ok(format('select public.dmc_refresh_beyond_supplement(%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                        (select id4 from dra_b2), gen_random_uuid(), 'void', null, 'because', pg_temp.u(8), null, null, null),
                 '42501', 'not authorized', 'dmc_refresh_beyond_supplement: an editor read-restricted on the parent manhour section is refused');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA4', null), '42501', 'not authorized', 'dmc_regenerate: an editor all-restricted on the parent manhour section is refused');
select throws_ok(format('select public.dmc_refresh_beyond_supplement(%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                        (select id4 from dra_b2), gen_random_uuid(), 'void', null, 'because', pg_temp.u(9), null, null, null),
                 '42501', 'not authorized', 'dmc_refresh_beyond_supplement: an editor all-restricted on the parent manhour section is refused');
reset role;
select is(pg_temp.total('DRA4') || '/' || pg_temp.live('DRA4') || '/' || pg_temp.liveid('DRA4')::text, '1/1/' || (select id4 from dra_b2)::text,
          'the parent-restricted editors voided nothing and inserted nothing');

-- ---- allow: the new shape, one call ------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.q('DRA1', pg_temp.pp('DRA1', 1)), 'an admin regenerates with the stamp in the same call');
reset role;
select is(pg_temp.live('DRA1'), 1, 'exactly one live document remains');
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA1' and voided_at is not null and voided_reason = 'because' and pdf_path = 'old/1.pdf'), 1,
          'the previous document is void with the reason and keeps its own PDF');
select results_eq($$select pdf_path, prepared_by_name, reviewed_by_name, group_label, render_props::text, created_by
                      from public.dmc_documents where period_code = 'DRA1' and voided_at is null$$,
                  $$values (pg_temp.pp('DRA1', 1), 'Prep Name', 'Rev Name', 'Group 7', '{"props": {"guards": []}}', pg_temp.u(1))$$,
                  'the replacement is complete after ONE call: pdf_path, names, frozen chart, group label, created_by');
-- #3314. Failure caught: the replacement loses the batch, so after its store moves batches the send falls back to the new batch's calendar and is refused.
select is((select batch_id from public.dmc_documents where period_code = 'DRA1' and voided_at is null), '28300000-0000-4000-8000-0000000ba001'::uuid,
          'the replacement keeps the batch_id of the sheet it replaces');

-- ---- allow: the deployed app's eight-named-argument call still works -------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.q8('DRA2'), 'the old eight-named-argument call still works (deploy gap)');
reset role;
select is(pg_temp.live('DRA2'), 1, 'old call: one live document');
select results_eq($$select pdf_path, render_props::text, group_label from public.dmc_documents where period_code = 'DRA2' and voided_at is null$$,
                  $$values (null::text, null::text, null::text)$$, 'old call: the replacement has no PDF yet (the deployed app stamps it itself)');
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA2' and voided_at is not null), 1, 'old call: the previous document is void');

-- ---- deny: a bad stamp refuses BEFORE anything is voided ---------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA3', pg_temp.pp('DRA3', 2)), '22023', 'invalid input', 'a path with no object in the bucket is refused');
select throws_ok(pg_temp.q('DRA3', pg_temp.pp('DRA2', 1)), '22023', 'invalid input', 'another period''s file is refused');
select throws_ok(pg_temp.q('DRA3', '28300000-0000-4000-8000-0000000d0001/DRA3/payroll/unsigned-x.pdf'), '22023', 'invalid input', 'a loose file name is refused');
reset role;
select is(pg_temp.total('DRA3') || '/' || pg_temp.live('DRA3'), '1/1', 'refused stamps left the live document live and inserted nothing');

-- ---- stale Regenerate (R1-B1): the live document must still be the one the caller read ---------------------------------------------
-- DRA5: a delayed Regenerate (it read an older id) must refuse and leave the newer live document alone. DRA6: the matching id succeeds.
create temp table dra_ids as select pg_temp.liveid('DRA5') as live5, pg_temp.liveid('DRA6') as live6, pg_temp.liveid('DRA11') as live11, gen_random_uuid() as old_id;
grant select on dra_ids to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.qx('DRA5', pg_temp.pp('DRA5', 1), (select old_id from dra_ids)), 'EWD01', 'stale', 'a no-longer-live expected id is refused (stale)');
reset role;
select is(pg_temp.total('DRA5') || '/' || pg_temp.live('DRA5'), '1/1', 'stale: nothing was voided or inserted');
select is(pg_temp.liveid('DRA5'), (select live5 from dra_ids), 'stale: the current live document is untouched');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.qx('DRA6', pg_temp.pp('DRA6', 1), (select live6 from dra_ids)), 'the matching expected id succeeds');
reset role;
select is(pg_temp.total('DRA6') || '/' || pg_temp.live('DRA6'), '2/1', 'matching id: the old one is void and exactly one replacement is live');

-- R1-B1: the id still matches but the caller's client differs from the live row (its client was corrected while the chart rendered): refused, nothing written
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(format('select public.dmc_regenerate(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L::jsonb, %L, %L)',
                        '28300000-0000-4000-8000-0000000d0001', 'DRA11', 'payroll', '2026-11-01', '2026-11-15', '28300000-0000-4000-8000-0000000c0002',
                        'because', pg_temp.u(1), null, 'Prep Name', 'Rev Name', '{"props":{"guards":[]}}', 'Group 7', (select live11 from dra_ids)),
                 'EWD01', 'stale', 'a matching expected id with another client than the live row is refused (stale)');
reset role;
select is(pg_temp.total('DRA11') || '/' || pg_temp.liveid('DRA11')::text, '1/' || (select live11 from dra_ids)::text, 'client mismatch: the live row is not voided and nothing was inserted');

-- R2-B1: the same corrected client, but the stamped call names no expected id (p_expected_live_id NULL): its PDF and frozen chart still belong to the
-- client it rendered, so it is refused and nothing is written
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(format('select public.dmc_regenerate(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L::jsonb, %L)',
                        '28300000-0000-4000-8000-0000000d0001', 'DRA15', 'payroll', '2026-11-01', '2026-11-15', '28300000-0000-4000-8000-0000000c0002',
                        'because', pg_temp.u(1), pg_temp.pp('DRA15', 1), 'Prep Name', 'Rev Name', '{"props":{"guards":[]}}', 'Group 7'),
                 'EWD01', 'stale', 'a stamped call without an expected id but with another client than the live row is refused (stale)');
reset role;
select is(pg_temp.total('DRA15') || '/' || pg_temp.live('DRA15'), '1/1', 'no expected id, client mismatch: the live row is not voided and nothing was inserted');

-- ---- allow: a super admin with no classification ---------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select lives_ok(pg_temp.q('DRA7', null), 'a super admin regenerates');
reset role;
select is(pg_temp.total('DRA7') || '/' || pg_temp.live('DRA7'), '2/1', 'super admin: the old one is void and one replacement is live');

-- ---- #2861: the replacement takes client and period from the live row it replaces, never from the caller ----------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.qd('DRA8', '28300000-0000-4000-8000-0000000c0002', '2026-12-01', '2026-12-31', pg_temp.u(1)), 'a call with another client and wrong dates is accepted');
reset role;
select results_eq($$select client_id, period_start, period_end from public.dmc_documents where period_code = 'DRA8' and voided_at is null$$,
                  $$values ('28300000-0000-4000-8000-0000000c0001'::uuid, '2026-11-01'::date, '2026-11-15'::date)$$,
                  'the replacement carries the replaced row''s client and period dates, not the caller''s');
-- nothing live and nothing expected: there is nothing to regenerate
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('DRA10', null), '22023', 'invalid input', 'no live row and no expected id: refused (nothing to regenerate)');
-- nothing live but an id expected: the document the caller read is gone, so it is stale (the app drops its upload on EWD01)
select throws_ok(pg_temp.qx('DRA10', null, (select old_id from dra_ids)), 'EWD01', 'stale', 'no live row but an expected id: refused (stale)');
reset role;
select is(pg_temp.total('DRA10'), 0, 'no live row: nothing was inserted');

-- ---- #2862: created_by is the caller, not p_actor --------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select lives_ok(pg_temp.qd('DRA9', '28300000-0000-4000-8000-0000000c0001', '2026-11-01', '2026-11-15', pg_temp.u(2)), 'a call naming another user as p_actor is accepted');
reset role;
select is((select created_by from public.dmc_documents where period_code = 'DRA9' and voided_at is null), pg_temp.u(1),
          'created_by is auth.uid(), not the p_actor the caller supplied');

-- ---- R1-F1: a direct table / bucket write follows the same manhour-dmc edit gate as the RPC -------------------------------------
-- Catches: a view-only admin (write- or all-restricted on 'manhour-dmc') skipping dmc_regenerate and sending a PostgREST PATCH (voided_at) / POST
-- (a replacement row, a line item, a file) straight to dmc_documents, dmc_line_items or the dmc-documents bucket, because the FOR ALL policies
-- only asked for the 'admin' role literal. An editor admin and a super admin must keep every write the server actions make with the session client.
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA12', 'payroll', '2026-11-01', '2026-11-15', 'old/12.pdf');
insert into public.dmc_line_items (dmc_document_id, guard_code, reg, ot, total)
select id, 'PGTAP-G1', 8, 0, 8 from public.dmc_documents where period_code = 'DRA12';
insert into storage.objects (bucket_id, name) values ('dmc-documents', '28300000-0000-4000-8000-0000000d0001/DRA12/payroll/unsigned-keep.pdf');
create temp table dra_f1 as select id as doc12 from public.dmc_documents where period_code = 'DRA12';
grant select on dra_f1 to public;

-- deny: the write-restricted admin (accounting)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select set_config('storage.allow_delete_query', 'true', true);
select is(pg_temp.n($q$update public.dmc_documents set voided_at = now(), voided_reason = 'direct' where period_code = 'DRA12'$q$), 0,
          'a write-restricted admin voids no dmc_documents row by a direct update');
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by)
                   values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0002', 'DRA13', 'payroll', '2026-12-01', '2026-12-31', 'forged.pdf', '28300000-0000-4000-8000-0000000a0002')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'a write-restricted admin inserts no replacement dmc_documents row');
select is(pg_temp.n($q$delete from public.dmc_documents where period_code = 'DRA12'$q$), 0,
          'a write-restricted admin deletes no dmc_documents row');
select throws_ok($$insert into public.dmc_line_items (dmc_document_id, guard_code) select doc12, 'FORGED' from dra_f1$$,
                 '42501', 'new row violates row-level security policy for table "dmc_line_items"', 'a write-restricted admin inserts no dmc_line_items row');
select is(pg_temp.n($q$update public.dmc_line_items set total = 99 where guard_code = 'PGTAP-G1'$q$), 0,
          'a write-restricted admin changes no dmc_line_items row');
select is(pg_temp.n($q$delete from public.dmc_line_items where guard_code = 'PGTAP-G1'$q$), 0,
          'a write-restricted admin deletes no dmc_line_items row');
select throws_ok($$insert into storage.objects (bucket_id, name) values ('dmc-documents', '28300000-0000-4000-8000-0000000d0001/DRA12/payroll/unsigned-777.pdf')$$,
                 '42501', 'new row violates row-level security policy for table "objects"', 'a write-restricted admin puts no file into the dmc-documents bucket');
select is(pg_temp.n($q$delete from storage.objects where bucket_id = 'dmc-documents' and name like '%DRA12/payroll/unsigned-keep.pdf'$q$), 0,
          'a write-restricted admin removes no file from the dmc-documents bucket');
-- allow: the same view-only admin still READS all three
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA12'), 1, 'the write-restricted admin still reads dmc_documents');
select is((select count(*)::int from public.dmc_line_items where guard_code = 'PGTAP-G1'), 1, 'the write-restricted admin still reads dmc_line_items');
select is((select count(*)::int from storage.objects where bucket_id = 'dmc-documents' and name like '%DRA12/payroll/unsigned-keep.pdf'), 1, 'the write-restricted admin still reads the bucket');
-- deny: the all-restricted admin (hr) is refused the same way
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
                   values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA13', 'payroll', '2026-11-01', '2026-11-15', 'forged.pdf')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'an all-restricted admin inserts no dmc_documents row');
select throws_ok($$insert into storage.objects (bucket_id, name) values ('dmc-documents', '28300000-0000-4000-8000-0000000d0001/DRA12/payroll/unsigned-778.pdf')$$,
                 '42501', 'new row violates row-level security policy for table "objects"', 'an all-restricted admin puts no file into the dmc-documents bucket');
reset role;
select is(pg_temp.total('DRA12') || '/' || pg_temp.live('DRA12') || '/' || pg_temp.total('DRA13'), '1/1/0', 'the refused direct writes left the live sheet in place and inserted no replacement');
select is((select count(*)::int from public.dmc_line_items where guard_code in ('PGTAP-G1', 'FORGED')), 1, 'the refused direct writes left the line item as it was');
select is((select count(*)::int from storage.objects where bucket_id = 'dmc-documents' and name like '%DRA12/payroll/unsigned-%'), 1, 'the refused direct writes added and removed no file');

-- allow: the editor admin keeps every write the server actions make with the session client
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select set_config('storage.allow_delete_query', 'true', true);
-- #3314: Generate saves a sheet through dmc_insert_generated_sheet (its allow / deny cases: dmc_sign_tokens_section_edit.test.sql); a session never inserts one directly,
-- not even an editor. Failure caught: an editor's raw insert skips the batch and calendar check of the save function. DRA13 is then made as the fixture owner.
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by)
                  values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA13', 'payroll', '2026-11-01', '2026-11-15', 'gen.pdf', '28300000-0000-4000-8000-0000000a0001')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'an editor admin inserts no dmc_documents row directly (Generate saves through dmc_insert_generated_sheet)');
reset role;
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by)
values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA13', 'payroll', '2026-11-01', '2026-11-15', 'gen.pdf', '28300000-0000-4000-8000-0000000a0001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select set_config('storage.allow_delete_query', 'true', true);
select lives_ok($$insert into public.dmc_line_items (dmc_document_id, guard_code) select id, 'PGTAP-G2' from public.dmc_documents where period_code = 'DRA13'$$,
                'an editor admin inserts dmc_line_items rows (generateDmc / regenerateDmc)');
select lives_ok($$insert into storage.objects (bucket_id, name) values ('dmc-documents', '28300000-0000-4000-8000-0000000d0001/DRA13/payroll/unsigned-779.pdf')$$,
                'an editor admin puts a file into the dmc-documents bucket');
select is(pg_temp.n($q$update public.dmc_documents set updated_at = now() where period_code = 'DRA13'$q$), 1,
          'an editor admin updates a dmc_documents row outside the signed columns (signed copies go through dmc_attach_signed_scan, #2508)');
select is(pg_temp.n($q$update public.dmc_line_items set total = 9 where guard_code = 'PGTAP-G2'$q$), 1, 'an editor admin updates a dmc_line_items row');
select is(pg_temp.n($q$delete from public.dmc_line_items where guard_code = 'PGTAP-G2'$q$), 1, 'an editor admin deletes a dmc_line_items row');
select is(pg_temp.n($q$delete from storage.objects where bucket_id = 'dmc-documents' and name like '%DRA13/payroll/unsigned-779.pdf'$q$), 0,
          'an editor admin cannot remove a file from the dmc-documents bucket (stored copies are kept; removals use the service role, #2508)');
select is(pg_temp.n($q$delete from public.dmc_documents where period_code = 'DRA13'$q$), 1, 'an editor admin deletes a dmc_documents row');
-- allow: a super admin with no classification (the always-edit branch)
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by)
                  values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA14', 'payroll', '2026-11-01', '2026-11-15', 'gen.pdf', '28300000-0000-4000-8000-0000000a0006')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'a super admin inserts no dmc_documents row directly either (#3314)');
reset role;
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by)
values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA14', 'payroll', '2026-11-01', '2026-11-15', 'gen.pdf', '28300000-0000-4000-8000-0000000a0006');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select lives_ok($$insert into public.dmc_line_items (dmc_document_id, guard_code) select id, 'PGTAP-G3' from public.dmc_documents where period_code = 'DRA14'$$,
                'a super admin inserts a dmc_line_items row');
reset role;

-- ---- #3175: the READ side follows the section VIEW right (dmc_documents / dmc_line_items) -------------------------------------------
-- Catches: an admin barred from the DMC section (every classification 'all'- or 'read'-restricted on manhour-dmc, the page and the actions refuse them)
-- still reading every DMC sheet and every guard line item through PostgREST: first through the two staff SELECT policies (any active admin), and for a
-- 'read'-restricted admin also through the FOR ALL edit policies OR'ed with them. The allow arms (super admin, editor, write-restricted view-only admin)
-- guard the other direction: the DMC pages, the drift check and the store page reading nothing for people who may see the section.
-- Actors: 5 hr ('all') · 7 operations ('read', edit allowed) · 4 accounting ('write', see the R1-F1 reads above) · 1 editor · 6 super admin.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA12'), 1, 'a super admin reads dmc_documents');
select is((select count(*)::int from public.dmc_line_items where guard_code = 'PGTAP-G1'), 1, 'a super admin reads dmc_line_items');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA12'), 1, 'an editor admin reads dmc_documents');
select is((select count(*)::int from public.dmc_line_items where guard_code = 'PGTAP-G1'), 1, 'an editor admin reads dmc_line_items');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents), 0, 'an all-restricted admin reads no dmc_documents row');
select is((select count(*)::int from public.dmc_line_items), 0, 'an all-restricted admin reads no dmc_line_items row');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents), 0, 'a read-restricted admin reads no dmc_documents row (not through the edit policy either)');
select is((select count(*)::int from public.dmc_line_items), 0, 'a read-restricted admin reads no dmc_line_items row (not through the edit policy either)');
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
                   values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA16', 'payroll', '2026-11-01', '2026-11-15', 'forged.pdf')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'a read-restricted admin inserts no dmc_documents row (the edit right needs the view right)');
select is(pg_temp.n($q$update public.dmc_documents set updated_at = now() where period_code = 'DRA12'$q$), 0, 'a read-restricted admin updates no dmc_documents row');
select is(pg_temp.n($q$delete from public.dmc_line_items where guard_code = 'PGTAP-G1'$q$), 0, 'a read-restricted admin deletes no dmc_line_items row');
-- #3175 (R1-B1): restricted on the PARENT 'manhour' section only (actor 8 'read', actor 9 'all'; manhour-dmc unrestricted, edit allowed): the Manhour layout
-- refuses them, so the four policies must too. Catches a child-only view predicate that lets them read every sheet and line item (and, as editors, write).
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents), 0, 'an admin read-restricted on the parent manhour section reads no dmc_documents row');
select is((select count(*)::int from public.dmc_line_items), 0, 'an admin read-restricted on the parent manhour section reads no dmc_line_items row');
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
                   values ('28300000-0000-4000-8000-0000000d0001', '28300000-0000-4000-8000-0000000c0001', 'DRA17', 'payroll', '2026-11-01', '2026-11-15', 'forged.pdf')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'an editor read-restricted on the parent manhour section inserts no dmc_documents row');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents), 0, 'an admin all-restricted on the parent manhour section reads no dmc_documents row');
select is((select count(*)::int from public.dmc_line_items), 0, 'an admin all-restricted on the parent manhour section reads no dmc_line_items row');
select set_config('request.jwt.claims', '{"sub":"28300000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_documents where period_code = 'DRA12'), 1, 'a view-only (write-restricted) admin still reads dmc_documents');
select is((select count(*)::int from public.dmc_line_items where guard_code = 'PGTAP-G1'), 1, 'a view-only (write-restricted) admin still reads dmc_line_items');
reset role;

select * from finish();
rollback;
