-- Proof for public.dmc_refresh_beyond_supplement (migration 20270114100100): the one transaction that voids / replaces / creates the over-12h
-- supplement (dmc_documents.period_type 'beyond_12h') for a live payroll sheet. Run by `supabase test db` as the REAL session roles
-- (`set local role` + request.jwt.claims). Everything rolls back; synthetic fixtures only.
--
-- Failures this catches in production:
--   * R2-B1: a replace voiding a supplement a concurrent Regenerate made after the caller looked (expected-live-id mismatch must refuse, not void);
--   * R2-B2: a create inserting a stale supplement after its payroll sheet was voided (stale payroll must refuse and write nothing);
--   * a non-admin / inactive / anon / service-role caller reaching a SECURITY DEFINER writer of dmc_documents;
--   * R3-B1: an admin with VIEW-only access to the 'manhour-dmc' section voiding / creating a supplement through the RPC;
--   * R3-B2: a caller attributing the new row to someone else through p_actor (created_by must be auth.uid());
--   * R3-B3: a PDF path outside '<detachment>/<period>/beyond_12h/' or with a loose file name being stored on the row;
--   * R4-B1: a replace voiding the live supplement for a PDF that was never uploaded (no storage object), leaving nothing downloadable.
-- Actors: A admin with DMC edit (active, classification 'manhour') · N non-admin (active) · I admin but inactive · V admin, DMC view-only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('28200000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create temp table kept (k text primary key, j uuid);
grant all on kept to public;
create function pg_temp.k(p_k text) returns uuid language sql stable as $$ select j from kept where k = p_k $$;
-- the call as SQL text: payroll row name, expected-live name (null = none), action, pdf, reason
-- pg_temp.pp(period, n): a valid supplement path for that period (<detachment>/<period>/beyond_12h/unsigned-<n>-<uuid>.pdf)
create function pg_temp.pp(p_period text, n int) returns text language sql immutable as $$
  select '28200000-0000-4000-8000-0000000d0001/' || p_period || '/beyond_12h/unsigned-' || n || '-28200000-0000-4000-8000-0000000e0001.pdf' $$;
-- p_pdf null = a valid path for the payroll row's own period (p2 is DRBS2, everything else DRBS1)
create function pg_temp.q(p_pay text, p_exp text, p_action text, p_pdf text default null, p_reason text default 'because') returns text language sql stable as $$
  select format('select public.dmc_refresh_beyond_supplement(%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                pg_temp.k(p_pay), pg_temp.k(p_exp), p_action, coalesce(p_pdf, pg_temp.pp(case p_pay when 'p2' then 'DRBS2' else 'DRBS1' end, 99)), p_reason, pg_temp.u(1), 'Prep Name', 'Rev Name', 'Group 7') $$;
create function pg_temp.live(p_period text) returns uuid language sql stable as $$
  select id from public.dmc_documents where period_code = p_period and period_type = 'beyond_12h' and voided_at is null $$;
create function pg_temp.nsup(p_period text) returns int language sql stable as $$
  select count(*)::int from public.dmc_documents where period_code = p_period and period_type = 'beyond_12h' $$;
grant execute on function pg_temp.pp(text, int), pg_temp.u(int), pg_temp.k(text), pg_temp.q(text, text, text, text, text), pg_temp.live(text), pg_temp.nsup(text) to public;

-- ---- fixtures ------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-drbs-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 4) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(1);
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['admin'], status = 'inactive', admin_classifications = array['manhour'] where id = pg_temp.u(3);
-- V: an active admin whose classification may VIEW but not EDIT the DMC section (a 'write' restriction), like the beyond_12 section-gate fixtures
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = pg_temp.u(4);
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'manhour-dmc', 'write') on conflict do nothing;
insert into public.clients (id, name) values ('28200000-0000-4000-8000-0000000c0001', 'pgTAP DRBS client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('28200000-0000-4000-8000-0000000d0001', 'pgTAP DRBS store', 'NCR', 'Pgtap City', '28200000-0000-4000-8000-0000000c0001', '2025-01-01');
-- P1: the payroll sheet most tests act on · P2: a second one for the refusal tests · B: a live BILLING sheet (not a payroll one)
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end) values
  ('28200000-0000-4000-8000-0000000d0001', '28200000-0000-4000-8000-0000000c0001', 'DRBS1', 'payroll', '2026-11-01', '2026-11-15'),
  ('28200000-0000-4000-8000-0000000d0001', '28200000-0000-4000-8000-0000000c0001', 'DRBS2', 'payroll', '2026-11-16', '2026-11-30'),
  ('28200000-0000-4000-8000-0000000d0001', '28200000-0000-4000-8000-0000000c0001', 'DRBS1', 'billing', '2026-11-01', '2026-11-15');
-- #3314: the payroll sheet P1 was made under a payroll batch; a supplement built from it carries the same dates, so it carries the same batch
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('28200000-0000-4000-8000-0000000ba001', 9282, 1, 15, 16, 20, true);
update public.dmc_documents set batch_id = '28200000-0000-4000-8000-0000000ba001' where period_code = 'DRBS1' and period_type = 'payroll';
insert into kept select 'p1', id from public.dmc_documents where period_code = 'DRBS1' and period_type = 'payroll';
insert into kept select 'p2', id from public.dmc_documents where period_code = 'DRBS2' and period_type = 'payroll';
insert into kept select 'bill', id from public.dmc_documents where period_code = 'DRBS1' and period_type = 'billing';
insert into kept values ('none', null);
-- the files the allow tests "upload" (the RPC refuses a path with no object in the dmc-documents bucket); n = 6 is deliberately never uploaded
insert into storage.objects (bucket_id, name) values
  ('dmc-documents', pg_temp.pp('DRBS1', 1)), ('dmc-documents', pg_temp.pp('DRBS1', 2)), ('dmc-documents', pg_temp.pp('DRBS1', 3));
-- the three paths the R3-B3 tests expect the PATH check to refuse DO exist in storage, so only the path check can refuse them (not the missing-object check)
insert into storage.objects (bucket_id, name) values
  ('dmc-documents', pg_temp.pp('DRBS2', 5)), ('dmc-documents', 'pdf/s2.pdf'),
  ('dmc-documents', '28200000-0000-4000-8000-0000000d0001/DRBS1/beyond_12h/../DRBS2/unsigned-5-28200000-0000-4000-8000-0000000e0001.pdf');

-- ---- grants --------------------------------------------------------------------------------------------------------------------
select is((select string_agg(r || '=' || has_function_privilege(r, 'public.dmc_refresh_beyond_supplement(uuid,uuid,text,text,text,uuid,text,text,text)', 'execute')::text, ' ' order by r)
             from (values ('anon'), ('authenticated'), ('service_role')) v(r)),
          'anon=false authenticated=true service_role=false', 'EXECUTE: authenticated only (anon and service_role closed)');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
            where p.oid = 'public.dmc_refresh_beyond_supplement(uuid,uuid,text,text,text,uuid,text,text,text)'::regprocedure and a.grantee = 0),
          0, 'EXECUTE: nothing left for PUBLIC');

-- ---- deny: who may not call it -------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p2', 'none', 'create'), '42501', 'not authorized', 'a non-admin account is refused');
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p2', 'none', 'create'), '42501', 'account is not active', 'an inactive admin is refused');
reset role;
set local role anon;
select throws_ok(pg_temp.q('p2', 'none', 'create'), '42501', null, 'anon has no EXECUTE');
reset role;
set local role service_role;
select throws_ok(pg_temp.q('p2', 'none', 'create'), '42501', null, 'service_role has no EXECUTE');
reset role;
select is(pg_temp.nsup('DRBS2'), 0, 'the refused calls wrote nothing');

-- ---- allow: create → replace → void as the admin -------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 'none', 'merge'), '22023', 'invalid action', 'an unknown action is refused');
select throws_ok(pg_temp.q('p1', 'none', 'void'), '22023', 'invalid input', 'void without an expected live supplement is refused');
select throws_ok(pg_temp.q('p1', 'none', 'create', ''), '22023', 'invalid input', 'create without a PDF path is refused');

insert into kept select 's1', public.dmc_refresh_beyond_supplement(pg_temp.k('p1'), null, 'create', pg_temp.pp('DRBS1', 1), 'r', pg_temp.u(1), 'Prep Name', 'Rev Name', 'Group 7');
reset role;
select ok(pg_temp.k('s1') is not null and pg_temp.live('DRBS1') = pg_temp.k('s1'), 'admin create: the new supplement is the live one');
-- #3314. Failure caught: the supplement loses the batch of its payroll sheet and, after the store moves batches, is checked against the wrong calendar.
select is((select batch_id from public.dmc_documents where id = pg_temp.k('s1')), '28200000-0000-4000-8000-0000000ba001'::uuid,
          'admin create: the supplement takes the batch_id of its payroll sheet');
select is((select concat_ws('|', detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by, prepared_by_name,
                            reviewed_by_name, group_label, coalesce(voided_at::text, 'live'), coalesce(signed_at::text, 'unsigned'))
             from public.dmc_documents where id = pg_temp.k('s1')),
          concat_ws('|', '28200000-0000-4000-8000-0000000d0001', '28200000-0000-4000-8000-0000000c0001', 'DRBS1', 'beyond_12h', '2026-11-01', '2026-11-15',
                    pg_temp.pp('DRBS1', 1), pg_temp.u(1), 'Prep Name', 'Rev Name', 'Group 7', 'live', 'unsigned'),
          'admin create: key, dates, PDF, names and group come from the payroll row and the arguments');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
-- R2-B2 shape on the create path: a supplement is already live, so a create (expected none) must refuse
select throws_ok(pg_temp.q('p1', 'none', 'create'), 'EWD01', 'stale', 'create over a live supplement is stale');
insert into kept select 's2', public.dmc_refresh_beyond_supplement(pg_temp.k('p1'), pg_temp.k('s1'), 'replace', pg_temp.pp('DRBS1', 2), 'regen reason', pg_temp.u(1), 'Prep Name', 'Rev Name', 'Group 7');
reset role;
select ok(pg_temp.k('s2') <> pg_temp.k('s1') and pg_temp.live('DRBS1') = pg_temp.k('s2') and pg_temp.nsup('DRBS1') = 2, 'admin replace: one new live supplement, the old row kept');
select is((select voided_reason from public.dmc_documents where id = pg_temp.k('s1')), 'regen reason', 'admin replace: the old supplement is voided with the given reason');
select is((select voided_at is not null from public.dmc_documents where id = pg_temp.k('s1')), true, 'admin replace: the old supplement has voided_at');
select is((select pdf_path from public.dmc_documents where id = pg_temp.k('s2')), pg_temp.pp('DRBS1', 2), 'admin replace: the new row carries the new PDF path');

-- R2-B1: the caller still believes s1 is live; a newer supplement (s2) exists. It must refuse and leave s2 live and untouched.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 's1', 'replace', pg_temp.pp('DRBS1', 4)), 'EWD01', 'stale', 'replace with an out-of-date expected id is stale');
select throws_ok(pg_temp.q('p1', 's1', 'void'), 'EWD01', 'stale', 'void with an out-of-date expected id is stale');
reset role;
select ok(pg_temp.live('DRBS1') = pg_temp.k('s2') and pg_temp.nsup('DRBS1') = 2, 'a stale expected id writes nothing: the newer supplement stays live');
select is((select voided_at is null and pdf_path = pg_temp.pp('DRBS1', 2) from public.dmc_documents where id = pg_temp.k('s2')), true, 'the newer supplement is untouched');

-- a payroll row that is not a payroll sheet (billing) is not a valid anchor
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('bill', 's2', 'replace'), 'EWD01', 'stale', 'a billing row is not a payroll anchor');

-- R3-B1: V (admin tier, active, but view-only on manhour-dmc) is refused for every action and nothing is written
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 's2', 'void'), '42501', 'not authorized', 'a view-only DMC admin cannot void a live supplement');
select throws_ok(pg_temp.q('p1', 's2', 'replace'), '42501', 'not authorized', 'a view-only DMC admin cannot replace a live supplement');
select throws_ok(pg_temp.q('p2', 'none', 'create'), '42501', 'not authorized', 'a view-only DMC admin cannot create a supplement');
reset role;
select ok(pg_temp.live('DRBS1') = pg_temp.k('s2') and pg_temp.nsup('DRBS1') = 2 and pg_temp.nsup('DRBS2') = 0
          and (select voided_at is null from public.dmc_documents where id = pg_temp.k('s2')), 'the view-only refusals wrote nothing');

-- R3-B3: the stored path must be this payroll row's own beyond_12h folder with the strict file name (A is the caller again)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 's2', 'replace', pg_temp.pp('DRBS2', 5)), '22023', 'invalid input', 'a path under another period folder is refused');
select throws_ok(pg_temp.q('p1', 's2', 'replace', 'pdf/s2.pdf'), '22023', 'invalid input', 'a path outside the beyond_12h folder is refused');
select throws_ok(pg_temp.q('p1', 's2', 'replace', '28200000-0000-4000-8000-0000000d0001/DRBS1/beyond_12h/../DRBS2/unsigned-5-28200000-0000-4000-8000-0000000e0001.pdf'), '22023', 'invalid input', 'a path with a loose or traversing file name is refused');
select ok(pg_temp.live('DRBS1') = pg_temp.k('s2') and pg_temp.nsup('DRBS1') = 2, 'the refused paths wrote nothing: s2 is still the live supplement');

-- R4-B1: a well-formed path whose file was never uploaded is refused, and the live supplement is not voided
select throws_ok(pg_temp.q('p1', 's2', 'replace', pg_temp.pp('DRBS1', 6)), '22023', 'invalid input', 'a well-formed path with no storage object is refused');
select ok(pg_temp.live('DRBS1') = pg_temp.k('s2') and pg_temp.nsup('DRBS1') = 2
          and (select voided_at is null from public.dmc_documents where id = pg_temp.k('s2')), 'the missing-file refusal voided nothing: s2 is still live');

-- void
select is(public.dmc_refresh_beyond_supplement(pg_temp.k('p1'), pg_temp.k('s2'), 'void', null, 'no cases', pg_temp.u(1), null, null, null), pg_temp.k('s2'), 'admin void: returns the voided id');
reset role;
select is((select voided_reason from public.dmc_documents where id = pg_temp.k('s2')), 'no cases', 'admin void: voided with the given reason');
select ok(pg_temp.live('DRBS1') is null and pg_temp.nsup('DRBS1') = 2, 'admin void: no live supplement, nothing inserted');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 's2', 'void'), 'EWD01', 'stale', 'voiding what a concurrent action already voided is stale');
-- the slot is empty again: a create (expected none) works
-- R3-B2: p_actor names ANOTHER user (u2); the row must still be attributed to the caller (u1)
insert into kept select 's3', public.dmc_refresh_beyond_supplement(pg_temp.k('p1'), null, 'create', pg_temp.pp('DRBS1', 3), 'r', pg_temp.u(2), 'Prep Name', null, 'Group 7');
reset role;
select is((select created_by from public.dmc_documents where id = pg_temp.k('s3')), pg_temp.u(1), 'created_by is auth.uid(), not the caller-supplied p_actor');
select ok(pg_temp.live('DRBS1') = pg_temp.k('s3'), 'create into an empty slot works');

-- R2-B2: the payroll sheet was voided meanwhile (a Regenerate): nothing may be written, even with a correct expected id
update public.dmc_documents set voided_at = now(), voided_reason = 'regenerated' where id = pg_temp.k('p1');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 's3', 'replace'), 'EWD01', 'stale', 'replace for a voided payroll sheet is stale');
select throws_ok(pg_temp.q('p1', 's3', 'void'), 'EWD01', 'stale', 'void for a voided payroll sheet is stale');
reset role;
-- empty the slot and try a create on the voided payroll sheet (the exact R2-B2 sequence)
update public.dmc_documents set voided_at = now(), voided_reason = 'regenerated: no cases' where id = pg_temp.k('s3');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok(pg_temp.q('p1', 'none', 'create'), 'EWD01', 'stale', 'create for a voided payroll sheet is stale');
reset role;
select ok(pg_temp.live('DRBS1') is null and pg_temp.nsup('DRBS1') = 3, 'a voided payroll sheet: no supplement was inserted');

select * from finish();
rollback;
