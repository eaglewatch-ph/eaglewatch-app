-- Proof for migration 20261109150200_doc201_expired_by_detachment_selection_figures.sql: doc201_expired_by_detachment returns
-- per_type_worst + guard_sets, from which the Overview by-detachment table derives EXACT Guards / Worst-overdue figures for any
-- Documents selection (guards = sum of guard_sets over the sets that intersect the selection; worst = max per_type_worst).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
-- Today = 2026-06-20. Detachment D holds four counted guards (a two-key set twice, a one-key set, a three-key set) and three
-- guards that must NOT count (resigned, pending renewal, nothing expired); detachment E holds one guard (isolation).
-- Section 6 (migration 20270223090000): expiring_guard_sets = guards whose DUE-WITHIN-30-DAYS documents are exactly that set.
-- Section 6c/6f/6g (migration 20270226090000): a detachment (or the NULL one) with documents due soon but none expired now has a row too.
-- Section 7 (same migration): a TEST-coded guard and an office_staff employee in D are out of BOTH the expired and the expiring legs.
-- Section 8 (migration 20270227090000): the key list now comes from public.doc201_doc_keys(): the helper holds exactly the seven keys, so an expired
-- training_sbr or firearms_license record is not counted, and the helper is callable by signed-in sessions but not by anon.
begin;
create extension if not exists pgtap with schema extensions;
select plan(35);

insert into auth.users (id, email, aud, role) values
  ('d0c20a00-0000-4000-b000-000000000001', 'pgtap-sel-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20a00-0000-4000-8000-0000000000d1', 'pgTAP SEL Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20a00-0000-4000-8000-000000000d01', 'pgTAP SEL D', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c20a00-0000-4000-8000-000000000d02', 'pgTAP SEL E', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000000d1', '2025-01-01');

create function pg_temp.en(n int) returns uuid language sql immutable as
  $$ select ('d0c20a00-0000-4000-9000-' || lpad(to_hex(100 + n), 12, '0'))::uuid $$;
create function pg_temp.ty(k text) returns uuid language sql stable as $$ select id from public.document_types where key = k $$;

-- Guards: n, detachment, status.  1-4 counted in D; 5 resigned; 6 pending renewal; 7 nothing expired; 8 in E.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date)
select pg_temp.en(g.n), 'guard', g.st, g.det::uuid, 'pgtap', 'sel-g' || g.n, '2025-01-01'
  from (values
    (1, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d01'),
    (2, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d01'),
    (3, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d01'),
    (4, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d01'),
    (5, 'resigned', 'd0c20a00-0000-4000-8000-000000000d01'),
    (6, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d01'),
    (7, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d01'),
    (8, 'on_duty',  'd0c20a00-0000-4000-8000-000000000d02')
  ) g(n, st, det);

-- The expired documents we expect to count, one row each: doc ('lesc' = the licence date on employees), and its expiry date.
create temp table x_exp (guard int not null, doc text not null, expiry date not null) on commit drop;
insert into x_exp values
  (1, 'neuro_psych',      date '2026-06-10'),   -- g1: {drug_test, neuro_psych}; drug_test is 415 days overdue (severe)
  (1, 'drug_test',        date '2025-05-01'),
  (2, 'drug_test',        date '2026-06-15'),   -- g2: {drug_test}
  (3, 'lesc',             date '2026-06-01'),   -- g3: {lesc, nbi_clearance, neuro_psych}; neuro_psych 30 days overdue
  (3, 'nbi_clearance',    date '2026-06-19'),
  (3, 'neuro_psych',      date '2026-05-21'),
  (4, 'drug_test',        date '2026-06-18'),   -- g4: {drug_test, neuro_psych} again -> that set is counted twice
  (4, 'neuro_psych',      date '2026-06-17'),
  (8, 'police_clearance', date '2026-06-12');   -- g8 (detachment E)

insert into public.employee_document_records (employee_id, document_type_id, expiry_date)
select pg_temp.en(x.guard), pg_temp.ty(x.doc), x.expiry from x_exp x where x.doc <> 'lesc';
update public.employees e set license_expiry_date = x.expiry from x_exp x where x.doc = 'lesc' and e.id = pg_temp.en(x.guard);

-- Must NOT count: g5 resigned (expired nbi), g6 expired nbi but a renewal is pending, g7 an unexpired record.
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, proposed_expiry, file_path, submitted_by) values
  ('d0c20a00-0000-4000-c000-000000000106', pg_temp.en(6), pg_temp.ty('nbi_clearance'), '2032-01-01', 'pgtap-sel/stub-6', 'd0c20a00-0000-4000-b000-000000000001');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (pg_temp.en(5), pg_temp.ty('nbi_clearance'), '2026-01-01', null),
  (pg_temp.en(6), pg_temp.ty('nbi_clearance'), '2026-01-01', 'd0c20a00-0000-4000-c000-000000000106'),
  (pg_temp.en(7), pg_temp.ty('nbi_clearance'), '2030-01-01', null);

-- Section 6 fixtures (documents due 2026-06-20 .. 2026-07-20 are 'expiring'; none of them is expired, so sections 1-5 are unchanged).
-- g9, g10: nothing expired in D, two documents due each (same set, so the set is counted twice); g11: an extra detachment F that
-- has NO expired document (so it must return no row at all).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20a00-0000-4000-8000-000000000d03', 'pgTAP SEL F', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date)
select pg_temp.en(g.n), 'guard', 'on_duty', g.det::uuid, 'pgtap', 'sel-g' || g.n, '2025-01-01'
  from (values
    (9,  'd0c20a00-0000-4000-8000-000000000d01'),
    (10, 'd0c20a00-0000-4000-8000-000000000d01'),
    (11, 'd0c20a00-0000-4000-8000-000000000d03')
  ) g(n, det);

-- The documents due soon that we expect to count (x_due.counts) and the ones that must not.
create temp table x_due (guard int not null, doc text not null, due date not null, counts boolean not null) on commit drop;
insert into x_due values
  (1,  'chest_xray',         date '2026-07-05', true),    -- g1 also has expired docs: {chest_xray} is its expiring set
  (2,  'medical_cert',       date '2026-06-20', true),    -- due today counts
  (2,  'police_clearance',   date '2026-07-20', true),    -- day 30 counts: g2 = {medical_cert, police_clearance}
  (3,  'barangay_clearance', date '2026-07-21', false),   -- day 31 is outside the window
  (4,  'chest_xray',         date '2026-06-25', false),   -- pending renewal: excluded
  (5,  'barangay_clearance', date '2026-06-25', false),   -- resigned guard
  (9,  'barangay_clearance', date '2026-06-25', true),    -- g9, g10 = {barangay_clearance, chest_xray} each
  (9,  'chest_xray',         date '2026-07-01', true),
  (10, 'barangay_clearance', date '2026-06-26', true),
  (10, 'chest_xray',         date '2026-07-02', true),
  (7,  'lesc',               date '2026-07-10', true),    -- g7: licence date due soon, nothing pending: {lesc}
  (6,  'lesc',               date '2026-07-01', false),   -- g6: licence due soon but a security_license renewal is pending
  (8,  'drug_test',          date '2026-06-21', true),    -- g8 (detachment E)
  (11, 'drug_test',          date '2026-06-22', true);    -- g11 (detachment F, nothing expired there)

insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, proposed_expiry, file_path, submitted_by) values
  ('d0c20a00-0000-4000-c000-000000000104', pg_temp.en(4), pg_temp.ty('chest_xray'), '2032-01-01', 'pgtap-sel/stub-4', 'd0c20a00-0000-4000-b000-000000000001');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id)
select pg_temp.en(x.guard), pg_temp.ty(x.doc), x.due,
       case when x.guard = 4 then 'd0c20a00-0000-4000-c000-000000000104'::uuid end
  from x_due x where x.doc <> 'lesc';
update public.employees e set license_expiry_date = x.due from x_due x where x.doc = 'lesc' and e.id = pg_temp.en(x.guard);
-- g6's licence is under review: the pending marker is a security_license record (the existing nbi submission row is reused as the marker id)
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (pg_temp.en(6), pg_temp.ty('security_license'), '2026-07-01', 'd0c20a00-0000-4000-c000-000000000106');

-- Section 7 fixtures: out of scope by the compliance rule (partitionComplianceScope): g12 has a TEST-prefixed guard_code, g13 has status
-- office_staff. Each holds one expired and one due-soon document in D (g13's due-soon one is the licence date); none may be counted.
insert into public.employees (id, employee_type, status, detachment_id, guard_code, first_name, last_name, start_date) values
  (pg_temp.en(12), 'guard', 'on_duty',      'd0c20a00-0000-4000-8000-000000000d01', 'TEST-G900', 'pgtap', 'sel-g12', '2025-01-01'),
  (pg_temp.en(13), 'guard', 'office_staff', 'd0c20a00-0000-4000-8000-000000000d01', null,         'pgtap', 'sel-g13', '2025-01-01');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values
  (pg_temp.en(12), pg_temp.ty('barangay_clearance'), '2026-06-01'),
  (pg_temp.en(12), pg_temp.ty('medical_cert'),       '2026-06-25'),
  (pg_temp.en(13), pg_temp.ty('police_clearance'),   '2026-06-02');
update public.employees set license_expiry_date = '2026-06-26' where id = pg_temp.en(13);

-- ---- 1. the existing columns keep their values -----------------------------------------------------------------------------
select is((select expired_docs from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  8::bigint, '1a. expired_docs: eight documents (resigned, pending-renewal and unexpired records do not count)');
select is((select guards_affected from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  4::bigint, '1b. guards_affected: four distinct guards');
select is((select worst_days_overdue from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  415, '1c. worst_days_overdue: 415');
select is((select severe_docs from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  1::bigint, '1d. severe_docs: one document at 365+ days');
select is((select per_type from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '{"drug_test":3,"neuro_psych":3,"nbi_clearance":1,"lesc":1}'::jsonb, '1e. per_type counts documents per key');

-- ---- 2. per_type_worst ----------------------------------------------------------------------------------------------------
select is((select per_type_worst from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '{"drug_test":415,"neuro_psych":30,"nbi_clearance":1,"lesc":19}'::jsonb, '2a. per_type_worst: the longest days overdue per document key');
select is((select max(j.value::int) from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_each_text(d.per_type_worst) j
            where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  (select worst_days_overdue from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '2b. the largest per_type_worst equals worst_days_overdue');
select is((select array_agg(k order by k) from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_object_keys(d.per_type_worst) k
            where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  (select array_agg(k order by k) from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_object_keys(d.per_type) k
            where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '2c. per_type_worst and per_type carry the same keys');

-- ---- 3. guard_sets --------------------------------------------------------------------------------------------------------
select is((select guard_sets from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '{"drug_test":1,"drug_test,neuro_psych":2,"lesc,nbi_clearance,neuro_psych":1}'::jsonb,
  '3a. guard_sets: a guard with two expired documents is counted once, under their sorted comma-joined two-key set; equal sets add up');
select is((select sum(j.value::int)::bigint from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_each_text(d.guard_sets) j
            where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  (select guards_affected from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '3b. the set counts sum to guards_affected (every guard sits in exactly one set)');
select is((select guard_sets from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d02'),
  '{"police_clearance":1}'::jsonb, '3c. another detachment has its own sets (no bleed between detachments)');
select is((select per_type_worst from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d02'),
  '{"police_clearance":8}'::jsonb, '3d. ...and its own per_type_worst');

-- ---- 4. selection equivalence: derived from the new columns = counted directly from the fixture ---------------------------
create temp table x_sel (n int primary key, sel text[] not null) on commit drop;
insert into x_sel values
  (1, '{drug_test}'), (2, '{neuro_psych,drug_test}'), (3, '{nbi_clearance,lesc}'), (4, '{lesc,police_clearance}'),
  (5, '{neuro_psych,drug_test,nbi_clearance,lesc}'), (6, '{police_clearance}'), (7, '{neuro_psych,nbi_clearance}'),
  (8, '{drug_test,neuro_psych,nbi_clearance,lesc,police_clearance,medical_cert}');

create function pg_temp.derived_guards(sel text[]) returns bigint language sql stable as $$
  select coalesce(sum(j.value::bigint), 0)::bigint
    from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_each_text(d.guard_sets) j
   where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01' and string_to_array(j.key, ',') && sel $$;
create function pg_temp.direct_guards(sel text[]) returns bigint language sql stable as $$
  select count(distinct x.guard)::bigint from x_exp x where x.guard <= 7 and x.doc = any (sel) $$;
create function pg_temp.derived_worst(sel text[]) returns int language sql stable as $$
  select max(j.value::int)
    from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_each_text(d.per_type_worst) j
   where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01' and j.key = any (sel) $$;
create function pg_temp.direct_worst(sel text[]) returns int language sql stable as $$
  select max(date '2026-06-20' - x.expiry)::int from x_exp x where x.guard <= 7 and x.doc = any (sel) $$;

select is((select count(*)::int from x_sel s where pg_temp.derived_guards(s.sel) = pg_temp.direct_guards(s.sel)), 8,
  '4a. guards: the intersecting-set sum equals a direct distinct-guard count for all eight selections');
select is((select count(*)::int from x_sel s where pg_temp.derived_worst(s.sel) is not distinct from pg_temp.direct_worst(s.sel)), 8,
  '4b. worst: max per_type_worst equals a direct max for all eight selections');
select is(pg_temp.derived_guards('{neuro_psych,drug_test}'), 4::bigint, '4c. a two-document mix: four guards (not the 6 a per-document sum would give)');
select is(pg_temp.derived_guards('{nbi_clearance,lesc}'), 1::bigint, '4d. nbi + lesc: one guard (held by the same guard, counted once)');
select is(pg_temp.derived_worst('{neuro_psych,nbi_clearance}'), 30, '4e. worst of a partial mix');
select is(pg_temp.derived_guards('{police_clearance}'), 0::bigint, '4f. a document this detachment has none of: zero guards');

-- ---- 5. privileges and settings are carried over --------------------------------------------------------------------------
select is(
  array[has_function_privilege('authenticated', 'public.doc201_expired_by_detachment(date)', 'execute'),
        has_function_privilege('service_role',   'public.doc201_expired_by_detachment(date)', 'execute'),
        has_function_privilege('anon',           'public.doc201_expired_by_detachment(date)', 'execute')],
  array[true, true, false], '5a. EXECUTE: authenticated + service_role yes, anon no');
select is(
  (select array[p.prosecdef::text, p.provolatile::text, coalesce(array_to_string(p.proconfig, ','), '')] from pg_proc p
    where p.oid = 'public.doc201_expired_by_detachment(date)'::regprocedure),
  array['false', 's', 'search_path=public'], '5b. SECURITY INVOKER, STABLE, search_path pinned to public');
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'doc201_expired_by_detachment'),
  1, '5c. exactly one overload (the drop + create left no stale copy)');

-- ---- 6. expiring_guard_sets -----------------------------------------------------------------------------------------------
select is((select expiring_guard_sets from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '{"chest_xray":1,"medical_cert,police_clearance":1,"barangay_clearance,chest_xray":2,"lesc":1}'::jsonb,
  '6a. expiring_guard_sets: a guard with two documents due lands once, under the sorted two-key set; equal sets add up; due-today and day-30 count, day-31, pending-renewal, resigned and pending-licence do not');
select is((select expiring_guard_sets from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d02'),
  '{"drug_test":1}'::jsonb, '6b. another detachment has its own expiring sets (no bleed between detachments)');
select is((select jsonb_build_array(expired_docs, guards_affected, severe_docs, worst_days_overdue, per_type, per_type_worst, guard_sets, expiring_guard_sets)
             from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d03'),
  '[0, 0, 0, 0, {}, {}, {}, {"drug_test": 1}]'::jsonb,
  '6c. a detachment with documents due soon but none expired IS returned (owner decision 2026-12-15): every expired figure is a non-null 0 / {}, expiring_guard_sets carries its guard');
-- g14 has no detachment: the "Unassigned" row is driven by its due-soon document alone and appears once.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date)
  values (pg_temp.en(14), 'guard', 'on_duty', null, 'pgtap', 'sel-g14', '2025-01-01');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.en(14), pg_temp.ty('drug_test'), '2026-06-23');
select is((select jsonb_build_array(count(*), min(detachment_name), min(expired_docs), min(expiring_guard_sets::text))
             from public.doc201_expired_by_detachment('2026-06-20') where detachment_id is null),
  '[1, "Unassigned", 0, "{\"drug_test\": 1}"]'::jsonb,
  '6f. the NULL (Unassigned) detachment is one row, listed for its expiring guard alone');
select ok((select max(t.ord) filter (where t.expired_docs > 0) < min(t.ord) filter (where t.expired_docs = 0)
             from public.doc201_expired_by_detachment('2026-06-20') with ordinality as t(detachment_id, detachment_name, expired_docs, guards_affected,
               worst_days_overdue, severe_docs, per_type, per_type_worst, guard_sets, expiring_guard_sets, ord)),
  '6g. expiring-only rows sink below every row that has expired documents');
create function pg_temp.derived_expiring(sel text[]) returns bigint language sql stable as $$
  select coalesce(sum(j.value::bigint), 0)::bigint
    from public.doc201_expired_by_detachment('2026-06-20') d cross join lateral jsonb_each_text(d.expiring_guard_sets) j
   where d.detachment_id = 'd0c20a00-0000-4000-8000-000000000d01' and string_to_array(j.key, ',') && sel $$;
create function pg_temp.direct_expiring(sel text[]) returns bigint language sql stable as $$
  select count(distinct x.guard)::bigint from x_due x where x.counts and x.guard <= 10 and x.doc = any (sel) $$;
select is((select count(*)::int from (values
    ('{chest_xray}'::text[]), ('{barangay_clearance,chest_xray}'), ('{medical_cert,lesc}'), ('{police_clearance}'),
    ('{lesc,chest_xray,barangay_clearance,medical_cert,police_clearance}'), ('{neuro_psych}')) s(sel)
   where pg_temp.derived_expiring(s.sel) = pg_temp.direct_expiring(s.sel)), 6,
  '6d. selection equivalence: the intersecting-set sum equals a direct distinct-guard count for six selections (three guards hold those documents, not the five a per-document sum would give)');
-- ---- 7. population scope: TEST-coded guard and office_staff are out of both legs -------------------------------------------
select is((select per_type from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '{"drug_test":3,"neuro_psych":3,"nbi_clearance":1,"lesc":1}'::jsonb,
  '7a. expired leg: the TEST guard (barangay_clearance) and the office_staff employee (police_clearance) add nothing to per_type');
select is((select expiring_guard_sets from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d01'),
  '{"chest_xray":1,"medical_cert,police_clearance":1,"barangay_clearance,chest_xray":2,"lesc":1}'::jsonb,
  '7b. expiring leg: the TEST guard (medical_cert) and the office_staff licence date add nothing to expiring_guard_sets');
-- ---- 8. the key list comes from doc201_doc_keys() --------------------------------------------------------------------------
-- g16 (detachment G) holds one expired training_sbr record (counted since 20270228090000); g17 (detachment H) one expired firearms_license record.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20a00-0000-4000-8000-000000000d04', 'pgTAP SEL G', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c20a00-0000-4000-8000-000000000d05', 'pgTAP SEL H', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date) values
  (pg_temp.en(16), 'guard', 'on_duty', 'd0c20a00-0000-4000-8000-000000000d04', 'pgtap', 'sel-g16', '2025-01-01'),
  (pg_temp.en(17), 'guard', 'on_duty', 'd0c20a00-0000-4000-8000-000000000d05', 'pgtap', 'sel-g17', '2025-01-01');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values
  (pg_temp.en(16), pg_temp.ty('training_sbr'),     '2026-06-10'),
  (pg_temp.en(17), pg_temp.ty('firearms_license'), '2026-06-10');
select is((select per_type from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d04'),
  '{"training_sbr":1}'::jsonb,
  '8a. ALLOW: an expired training_sbr record (the license training certificate, the ninth tracked document) is counted');
select is((select count(*)::int from public.doc201_expired_by_detachment('2026-06-20') where detachment_id = 'd0c20a00-0000-4000-8000-000000000d05'), 0,
  '8b. DENY: an expired firearms_license record (a type outside the 201 list) is still not counted');
select is(public.doc201_doc_keys(),
  array['neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray','training_sbr']::text[],
  '8c. the helper returns the eight keys in order, training_sbr last');
select is(
  array[has_function_privilege('authenticated', 'public.doc201_doc_keys()', 'execute'),
        has_function_privilege('service_role',   'public.doc201_doc_keys()', 'execute'),
        has_function_privilege('anon',           'public.doc201_doc_keys()', 'execute')],
  array[true, true, false], '8d. EXECUTE on the helper: authenticated + service_role yes, anon no');
select is((select p.provolatile::text || ',' || coalesce(array_to_string(p.proconfig, ','), '') from pg_proc p where p.oid = 'public.doc201_doc_keys()'::regprocedure),
  'i,search_path=""', '8e. the helper is IMMUTABLE with an empty search_path');
set local role anon;
select throws_ok($$ select * from public.doc201_expired_by_detachment('2026-06-20') $$, '42501', null, '6e. anon cannot call the function');
reset role;

select * from finish();
rollback;
