-- Proof for the Security Assistant DMC print (migration 20261231100100_sa_dmc_print.sql): the one ownership rule, the narrowed read policy on
-- saved DMC records, the single-statement DTR read with its fingerprint, and the all-or-nothing save function. Run by `supabase test db` as the REAL
-- session roles (`set local role` + request.jwt.claims); the service-role callers run as service_role. Everything rolls back; synthetic fixtures only.
--
-- Fixtures: client C1 (stores S1..S4) and client C2 (T1 = d5, S6 = d6 with 1,200 DTR rows). Batch B: periods PC1 (closed 11-01..11-15) and PO1 (open);
-- batch B2: a period with the SAME code PC1 and other dates. S3 closed (terminated) mid-period, S4 closed before the period started.
-- Actors (u): 1 SA_A (S1 S3 S4) · 2 SA_B (S2) · 3 HEAD_SA (heads C1) · 4 SA_COV (coverage on S1) · 5 SA_MIRROR (mirror row for S2 only) · 6 SA_ALIAS (primary on a
-- row assigned S1, linked on a row assigned S2) · 7 SA_LONE (linked only, S2) · 8 SA_AMBIG (linked on two rows) · 9 SUP_ONLY (S2) · 10 inactive SA (S1) ·
-- 11 ADMIN_SA (S1) · 12 admin · 13 SA_SUPSA ({sa, supervisor} login on a non-SA employee row assigned S2) · 14 SA_DUAL ({sa, supervisor} login primary on a supervisor row assigned S1,
-- linked on an sa row assigned S2).
begin;
create extension if not exists pgtap with schema extensions;
select plan(97);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.pid(k text) returns uuid language sql immutable as $$
  select case k when 'PC1' then '27100000-0000-4000-8000-0000000f0001' when 'PO1' then '27100000-0000-4000-8000-0000000f0002'
                when 'PC1B2' then '27100000-0000-4000-8000-0000000f0003' end::uuid $$;
-- detachments as their fixture numbers, sorted
create function pg_temp.dn(a uuid[]) returns text language sql immutable as $$
  select coalesce(string_agg(ltrim(right(x::text, 4), '0'), ',' order by right(x::text, 4)), '') from unnest(a) x $$;
create function pg_temp.own(p_user int, p_write boolean default false) returns text language sql stable as $$
  select pg_temp.dn(public.dmc_owner_detachment_ids(pg_temp.u(p_user), p_write)) $$;
create function pg_temp.errc(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.errm(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate || ':' || sqlerrm; end $$;
create function pg_temp.fp(p_det int, p_s date default '2026-11-01', p_e date default '2026-11-15') returns text language sql stable as $$
  select (public.dmc_render_rows(pg_temp.d(p_det), p_s, p_e))->>'fingerprint' $$;
create function pg_temp.rd() returns text language sql stable as $$
  select coalesce(string_agg(period_code || '@' || ltrim(right(detachment_id::text, 4), '0'), ',' order by period_code), '') from public.dmc_documents where period_code like 'RD%' $$;
create function pg_temp.ndocs(p_det int) returns int language sql stable as $$ select count(*)::int from public.dmc_documents where detachment_id = pg_temp.d(p_det) and period_code = 'PC1' $$;
create function pg_temp.nitems(p_det int) returns int language sql stable as $$
  select count(*)::int from public.dmc_line_items li join public.dmc_documents dd on dd.id = li.dmc_document_id where dd.detachment_id = pg_temp.d(p_det) and dd.period_code = 'PC1' $$;
create function pg_temp.naudit(p_det int) returns int language sql stable as $$
  select count(*)::int from public.audit_log where action = 'dmc.generated' and metadata->>'detachment_id' = pg_temp.d(p_det)::text $$;
create temp table kept (k text primary key, j jsonb);
grant all on kept to public;

-- one call of sa_save_dmc with sane defaults; `o` overrides: period, type, client, fp, pdf, supp (bool), supp_path, n (guards), items_n, bad_guard, start, end
create function pg_temp.save(p_user int, p_det int, o jsonb default '{}') returns jsonb language plpgsql as $f$
declare
  v_det uuid := pg_temp.d(p_det);
  v_per uuid := pg_temp.pid(coalesce(o->>'period', 'PC1'));
  v_type text := coalesce(o->>'type', 'payroll');
  v_n int := coalesce((o->>'n')::int, 2);
  v_ni int := coalesce((o->>'items_n')::int, v_n);
  v_code text; v_s date; v_e date; v_client uuid; v_fp text; v_pdf text; v_supp text; v_props jsonb; v_items jsonb;
begin
  select period_code, start_date, end_date into v_code, v_s, v_e from public.payroll_periods where id = v_per;
  v_s := coalesce((o->>'start')::date, v_s);
  v_e := coalesce((o->>'end')::date, v_e);
  v_client := coalesce((o->>'client')::uuid, (select client_id from public.detachments where id = v_det));
  v_fp := coalesce(o->>'fp', (public.dmc_render_rows(v_det, v_s, v_e))->>'fingerprint');
  v_pdf := coalesce(o->>'pdf', v_det || '/' || v_code || '/' || v_type || '/unsigned-' || (extract(epoch from clock_timestamp()) * 1000)::bigint || '-' || gen_random_uuid() || '.pdf');
  v_supp := case when coalesce((o->>'supp')::boolean, false)
                 then v_det || '/' || v_code || '/beyond_12h/unsigned-' || (extract(epoch from clock_timestamp()) * 1000)::bigint || '-' || gen_random_uuid() || '.pdf'
                 else o->>'supp_path' end;
  v_props := jsonb_build_object('v', 1, 'props', jsonb_build_object('title', 'pgTAP DMC', 'guards',
               (select coalesce(jsonb_agg(jsonb_build_object('guardId', pg_temp.e(20 + i))), '[]'::jsonb) from generate_series(1, v_n) i)));
  v_items := (select coalesce(jsonb_agg(jsonb_build_object(
                'guard_id', case when coalesce((o->>'bad_guard')::boolean, false) and i = 2 then '27100000-0000-4000-8000-0000000fffff'::uuid else pg_temp.e(20 + i) end,
                'guard_code', 'PG' || (20 + i), 'last_name', 'Last' || i, 'first_name', 'First' || i, 'mi', 'X', 'shift', 'DS',
                'reg', 8, 'ot', i, 'total', 8 + i, 'by_date', jsonb_build_object('2026-11-0' || (i + 1), 8 + i))), '[]'::jsonb)
              from generate_series(1, v_ni) i);
  return public.sa_save_dmc(pg_temp.u(p_user), v_client, v_det, v_per, v_code, v_s, v_e, v_type, v_fp, v_pdf, v_props, 'Group 1', 'Prep Name', v_items, v_supp);
end $f$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.pid(text), pg_temp.dn(uuid[]), pg_temp.own(int, boolean), pg_temp.errc(text), pg_temp.errm(text),
  pg_temp.fp(int, date, date), pg_temp.rd(), pg_temp.ndocs(int), pg_temp.nitems(int), pg_temp.naudit(int), pg_temp.save(int, int, jsonb) to public;

-- ---- fixtures ----------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sdp-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 14) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(2), pg_temp.u(4), pg_temp.u(5), pg_temp.u(6), pg_temp.u(7), pg_temp.u(8), pg_temp.u(13), pg_temp.u(14));
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(3);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(9);
update public.profiles set roles = array['sa', 'supervisor'], status = 'inactive' where id = pg_temp.u(10);
update public.profiles set roles = array['admin', 'sa'], status = 'active' where id = pg_temp.u(11);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(12);  -- an admin with no classification may view no section (#3175)

insert into public.clients (id, name) values ('27100000-0000-4000-8000-0000000c0001', 'pgTAP SDP C1'), ('27100000-0000-4000-8000-0000000c0002', 'pgTAP SDP C2');
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active) values
  ('27100000-0000-4000-8000-0000000ba001', 9101, 1, 15, 16, 20, true), ('27100000-0000-4000-8000-0000000ba002', 9102, 2, 16, 17, 21, true);
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status) values
  (pg_temp.pid('PC1'),   'PC1', '2026-11-01', '2026-11-15', '27100000-0000-4000-8000-0000000ba001', 'closed'),
  (pg_temp.pid('PO1'),   'PO1', '2026-11-16', '2026-11-30', '27100000-0000-4000-8000-0000000ba001', 'open'),
  (pg_temp.pid('PC1B2'), 'PC1', '2026-11-02', '2026-11-16', '27100000-0000-4000-8000-0000000ba002', 'closed');
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group) values
  (pg_temp.d(1), 'pgTAP SDP S1', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0001', '2025-01-01', '27100000-0000-4000-8000-0000000ba001', 7),
  (pg_temp.d(2), 'pgTAP SDP S2', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0001', '2025-01-01', '27100000-0000-4000-8000-0000000ba001', 7),
  (pg_temp.d(5), 'pgTAP SDP T1', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0002', '2025-01-01', '27100000-0000-4000-8000-0000000ba001', 7),
  (pg_temp.d(6), 'pgTAP SDP S6', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0002', '2025-01-01', '27100000-0000-4000-8000-0000000ba001', 7);
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, status, end_date) values
  (pg_temp.d(3), 'pgTAP SDP S3', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0001', '2025-01-01', '27100000-0000-4000-8000-0000000ba001', 'terminated', '2026-11-10'),
  (pg_temp.d(4), 'pgTAP SDP S4', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0001', '2025-01-01', '27100000-0000-4000-8000-0000000ba001', 'terminated', '2026-10-20');
insert into public.stores (id, name, area, client_id, detachment_id) values ('27100000-0000-4000-8000-0000000e0001', 'pgTAP SDP mirror store', 'NCR', '27100000-0000-4000-8000-0000000c0001', pg_temp.d(2));

-- employees: 1..13 = the logins' rows (6 = primary of u6, 16 = a second row linking u6, 7 = lone alias, 8 + 18 = two alias rows, 13 = non-SA row); 21..26 = guards
-- 6+16, 8+18 and 14+15 share a login on purpose (legacy duplicate holders the ownership rule must fail closed on);
-- trg_employees_one_holder_per_account (20261230100000) would refuse the seed, so it is off for this one statement.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(1),  'sa', 'on_duty', pg_temp.u(1),  '{}'),
  (pg_temp.e(2),  'sa', 'on_duty', pg_temp.u(2),  '{}'),
  (pg_temp.e(3),  'sa', 'on_duty', pg_temp.u(3),  '{}'),
  (pg_temp.e(4),  'sa', 'on_duty', pg_temp.u(4),  '{}'),
  (pg_temp.e(5),  'sa', 'on_duty', pg_temp.u(5),  '{}'),
  (pg_temp.e(6),  'sa', 'on_duty', pg_temp.u(6),  '{}'),
  (pg_temp.e(16), 'sa', 'on_duty', null,          array[pg_temp.u(6)]),
  (pg_temp.e(7),  'sa', 'on_duty', null,          array[pg_temp.u(7)]),
  (pg_temp.e(8),  'sa', 'on_duty', null,          array[pg_temp.u(8)]),
  (pg_temp.e(18), 'sa', 'on_duty', null,          array[pg_temp.u(8)]),
  (pg_temp.e(9),  'supervisor', 'on_duty', pg_temp.u(9), '{}'),
  (pg_temp.e(10), 'sa', 'on_duty', pg_temp.u(10), '{}'),
  (pg_temp.e(11), 'sa', 'on_duty', pg_temp.u(11), '{}'),
  (pg_temp.e(13), 'supervisor', 'on_duty', pg_temp.u(13), '{}'),
  (pg_temp.e(14), 'supervisor', 'on_duty', pg_temp.u(14), '{}'),
  (pg_temp.e(15), 'sa', 'on_duty', null, array[pg_temp.u(14)]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, linked_user_ids, guard_code, first_name, middle_name, last_name, shift)
select pg_temp.e(n), 'guard', 'on_duty', '{}', 'PG' || n, 'First' || n, 'M', 'Last' || n, 'DS' from generate_series(21, 26) n;
-- (trigger off: the one-SA-per-store guard would refuse the several SA-type rows these ownership cases need on one store)
set local session_replication_role = replica;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Security Assistant'), (pg_temp.d(3), pg_temp.e(1), 'Security Assistant'), (pg_temp.d(4), pg_temp.e(1), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(6), 'Security Assistant'), (pg_temp.d(2), pg_temp.e(16), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(7), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(8), 'Security Assistant'), (pg_temp.d(1), pg_temp.e(18), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(9), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(10), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(11), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(13), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(14), 'Detachment Commander'), (pg_temp.d(2), pg_temp.e(15), 'Security Assistant');
set local session_replication_role = origin;
insert into public.sa_store_assignments (sa_id, store_id) values (pg_temp.e(5), '27100000-0000-4000-8000-0000000e0001');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.e(3), '27100000-0000-4000-8000-0000000c0001');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values (pg_temp.d(1), pg_temp.e(4), '2026-11-01', '2026-11-15');

-- DTR (triggers off for fixtures only): S1 601 e21 11-02 8h · 602 e21 11-03 13h · 603 e22 11-02 8h; S2 604; S3 605; S6 = 1,200 rows of one guard
set local session_replication_role = replica;
insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status, hours_rendered, hours_worked, shift) values
  ('27100000-0000-4000-8000-000000000601', pg_temp.e(21), pg_temp.d(1), '2026-11-02', 'present', 8, 8, 'DS'),
  ('27100000-0000-4000-8000-000000000602', pg_temp.e(21), pg_temp.d(1), '2026-11-03', 'present', 13, 13, 'DS'),
  ('27100000-0000-4000-8000-000000000603', pg_temp.e(22), pg_temp.d(1), '2026-11-02', 'present', 8, 8, 'DS'),
  ('27100000-0000-4000-8000-000000000604', pg_temp.e(24), pg_temp.d(2), '2026-11-02', 'present', 8, 8, 'DS'),
  ('27100000-0000-4000-8000-000000000605', pg_temp.e(23), pg_temp.d(3), '2026-11-02', 'present', 8, 8, 'DS');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, hours_rendered, hours_worked, shift)
select pg_temp.e(26), pg_temp.d(6), date '2026-01-01' + g, 'present', 8, 8, 'DS' from generate_series(0, 1199) g;
set local session_replication_role = origin;

-- saved records to read: RD1 S1/C1, RD2 S2/C1, RD3 S1 filed under C2 (the store moved clients); one line item on RD1
insert into public.dmc_documents (id, detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path) values
  ('27100000-0000-4000-8000-000000000a01', pg_temp.d(1), '27100000-0000-4000-8000-0000000c0001', 'RD1', 'payroll', '2026-10-01', '2026-10-15', 'x/RD1.pdf'),
  ('27100000-0000-4000-8000-000000000a02', pg_temp.d(2), '27100000-0000-4000-8000-0000000c0001', 'RD2', 'payroll', '2026-10-01', '2026-10-15', 'x/RD2.pdf'),
  ('27100000-0000-4000-8000-000000000a03', pg_temp.d(1), '27100000-0000-4000-8000-0000000c0002', 'RD3', 'payroll', '2026-10-01', '2026-10-15', 'x/RD3.pdf');
insert into public.dmc_line_items (dmc_document_id, guard_id, total) values ('27100000-0000-4000-8000-000000000a01', pg_temp.e(21), 8);

-- ---- A. the ownership rule (service_role) -----------------------------------------------------------------------------------------
set local role service_role;
select is(pg_temp.own(1), '1,3,4',  'SA_A owns S1 S3 S4 (own assignments, every status of store)');
select is(pg_temp.own(1, true), '1,3,4', 'SA_A: the write set is the same');
select is(pg_temp.own(3), '1,2,3,4', 'HEAD_SA owns every store of the client they head, and not the other client');
select is(pg_temp.own(6), '1',      'SA_ALIAS: the primary row wins over the linked row, so S1 only (not S2)');
select is(pg_temp.own(7), '2',      'SA_LONE: a lone linked row is used');
select is(pg_temp.own(8), '',       'SA_AMBIG: linked on two rows = none (fail closed)');
select is(pg_temp.own(9), '2',      'SUP_ONLY reads S2 (any employee type)');
select is(pg_temp.own(9, true), '', 'SUP_ONLY has no write set');
select is(pg_temp.own(4), '',       'SA_COV: coverage is not ownership');
select is(pg_temp.own(5), '',       'SA_MIRROR: the sa_store_assignments mirror is not read');
select is(pg_temp.own(10), '',      'an inactive SA owns nothing');
select is(pg_temp.own(11), '',      'ADMIN_SA (admin tier + sa) owns nothing');
select is(pg_temp.own(13), '2',     '{sa,supervisor} login on a non-SA row: READ set has S2 (the supervisor-portal badge keeps working)');
select is(pg_temp.own(13, true), '', '... and the WRITE set is empty (sa-type rows only)');
select is(pg_temp.own(14, true), '', 'SA_DUAL: the employee is picked the same way for read and write (the primary supervisor row), and a non-SA row has no write set');
select ok(public.dmc_owner_detachment_ids(pg_temp.u(14), true) <@ public.dmc_owner_detachment_ids(pg_temp.u(14), false),
  'SA_DUAL: the READ set contains the WRITE set (a store the SA may save is a store whose saved record they can read back)');

-- ---- B. the DTR read and its fingerprint ----------------------------------------------------------------------------------------
select is(jsonb_typeof(public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows'), 'array', 'dmc_render_rows returns a rows array');
select is((public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows'->0->'employees'->>'guard_code'), 'PG21', 'rows carry the nested employees object (guard_code)');
select ok((public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows'->0->>'shift') is not null
          and (public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows'->0->'employees'->>'shift') is not null,
  'both shift keys (the DTR row and the employee) exist and stay separate');
select is(jsonb_typeof(public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows'->0->'hours_rendered'), 'number', 'hours_rendered is a JSON number');
select matches(public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows'->0->>'work_date', '^\d{4}-\d{2}-\d{2}$', 'work_date is a YYYY-MM-DD string');
select is(public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'store'->>'name', 'pgTAP SDP S1', 'the store header fields come back with the rows');
select is((select string_agg(r->>'work_date', ',' order by ord) from jsonb_array_elements(public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->'rows') with ordinality t(r, ord)),
  '2026-11-02,2026-11-02,2026-11-03', 'rows are ordered by work_date');
select is((public.dmc_render_rows(pg_temp.d(1), '2026-11-01', '2026-11-15')->>'row_count')::int, 3, 'row_count is the number of rows');
select is(jsonb_array_length(public.dmc_render_rows(pg_temp.d(6), '2026-01-01', '2029-12-31')->'rows'), 1200, 'all 1,200 rows of a big store come back in one value (no 1,000-row cap)');

select set_config('pgtap.fp0', pg_temp.fp(1), true);
reset role;
set local session_replication_role = replica;
update public.dtr_entries set hours_rendered = 9 where id = '27100000-0000-4000-8000-000000000601';
set local role service_role;
select isnt(pg_temp.fp(1), current_setting('pgtap.fp0'), 'the fingerprint changes when one hours_rendered changes');
reset role;
update public.dtr_entries set hours_rendered = 8 where id = '27100000-0000-4000-8000-000000000601';
delete from public.dtr_entries where id = '27100000-0000-4000-8000-000000000603';
set local role service_role;
select isnt(pg_temp.fp(1), current_setting('pgtap.fp0'), 'the fingerprint changes when a row is deleted');
reset role;
insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status, hours_rendered, hours_worked, shift) values
  ('27100000-0000-4000-8000-000000000603', pg_temp.e(22), pg_temp.d(1), '2026-11-02', 'present', 8, 8, 'DS');
set local role service_role;
select is(pg_temp.fp(1), current_setting('pgtap.fp0'), 'the same rows give the same fingerprint (it depends on content only)');
reset role;
insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status, hours_rendered, hours_worked, shift) values
  ('27100000-0000-4000-8000-000000000606', pg_temp.e(25), pg_temp.d(1), '2026-11-04', 'present', 8, 8, 'DS');
set local role service_role;
select isnt(pg_temp.fp(1), current_setting('pgtap.fp0'), 'the fingerprint changes when a row is inserted');
reset role;
delete from public.dtr_entries where id = '27100000-0000-4000-8000-000000000606';
update public.dtr_entries set hours_rendered = 12 where id = '27100000-0000-4000-8000-000000000604';
set local role service_role;
select is(pg_temp.fp(1), current_setting('pgtap.fp0'), 'the fingerprint does not change for a row of another store');
reset role;
update public.dtr_entries set hours_rendered = 8 where id = '27100000-0000-4000-8000-000000000604';
set local session_replication_role = origin;

-- session parity: the SA's own (RLS) read and the definer's recompute agree for the store
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
insert into kept values ('sess_fp', to_jsonb(pg_temp.fp(1)));
select is((select j #>> '{}' from kept where k = 'sess_fp'), current_setting('pgtap.fp0'), 'parity: the SA session''s fingerprint of S1 equals the definer''s recompute');
reset role;

-- ---- C. grants -----------------------------------------------------------------------------------------------------------------
select is((select string_agg(r || '=' || has_function_privilege(r, f, 'execute')::text, ' ' order by r) from (values
    ('anon'), ('authenticated'), ('service_role')) x(r), (values ('public.dmc_owner_detachment_ids(uuid,boolean)')) y(f)),
  'anon=false authenticated=false service_role=true', 'dmc_owner_detachment_ids: service_role only');
select is((select string_agg(r || '=' || has_function_privilege(r, f, 'execute')::text, ' ' order by r) from (values
    ('anon'), ('authenticated'), ('service_role')) x(r), (values ('public.dmc_viewer_detachment_ids(boolean)')) y(f)),
  'anon=false authenticated=true service_role=true', 'dmc_viewer_detachment_ids: authenticated and service_role, not anon');
select is((select string_agg(r || '=' || has_function_privilege(r, f, 'execute')::text, ' ' order by r) from (values
    ('anon'), ('authenticated'), ('service_role')) x(r), (values ('public.dmc_render_rows(uuid,date,date)')) y(f)),
  'anon=false authenticated=true service_role=true', 'dmc_render_rows: authenticated and service_role, not anon');
select is((select string_agg(r || '=' || has_function_privilege(r, f, 'execute')::text, ' ' order by r) from (values
    ('anon'), ('authenticated'), ('service_role')) x(r),
    (values ('public.sa_save_dmc(uuid,uuid,uuid,uuid,text,date,date,text,text,text,jsonb,text,text,jsonb,text)')) y(f)),
  'anon=false authenticated=false service_role=true', 'sa_save_dmc: service_role only (an SA cannot call it through the API with made-up hours)');
select is((select count(*)::int from pg_proc where oid in ('public.dmc_owner_detachment_ids(uuid,boolean)'::regprocedure, 'public.sa_save_dmc(uuid,uuid,uuid,uuid,text,date,date,text,text,text,jsonb,text,text,jsonb,text)'::regprocedure,
  'public.dmc_viewer_detachment_ids(boolean)'::regprocedure) and prosecdef and proconfig @> array['search_path=""']), 3, 'the three SECURITY DEFINER functions pin an empty search_path');
select is((select prosecdef from pg_proc where oid = 'public.dmc_render_rows(uuid,date,date)'::regprocedure), false, 'dmc_render_rows is SECURITY INVOKER');

-- ---- D. the read policy (real session roles) ----------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.rd(), 'RD1@1', 'SA_A reads S1''s saved record only, not the S1 record filed under another client, not S2''s');
select is(pg_temp.dn(public.dmc_viewer_detachment_ids()), '1,3,4', 'the session twin answers for auth.uid()');
select is((select count(*)::int from public.dmc_line_items), 0, 'the line items stay unreadable by an SA');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.rd(), 'RD1@1,RD2@2', 'HEAD_SA reads S1 and S2 of their client (not the moved-client record)');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select is(pg_temp.rd(), 'RD2@2', 'SUP_ONLY reads their own store''s record only (the old policy showed every client''s)');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(pg_temp.rd(), 'RD2@2', 'an {sa,supervisor} login on a non-SA row still reads its store''s record (supervisor-portal badge)');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.rd(), '', 'SA_COV reads none');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.rd(), '', 'SA_MIRROR reads none');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.rd(), '', 'SA_AMBIG reads none');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0010","role":"authenticated"}', true);
select is(pg_temp.rd(), '', 'an inactive SA reads none');
select set_config('request.jwt.claims', '{"sub":"27100000-0000-4000-8000-0000000a0012","role":"authenticated"}', true);
select is(pg_temp.rd(), 'RD1@1,RD2@2,RD3@1', 'an admin reads every record');
select is((select count(*)::int from public.dmc_line_items), 1, 'an admin reads the line items');
reset role;

-- ---- E. the save: allow ----------------------------------------------------------------------------------------------------------
set local role service_role;
insert into kept select 'a1', pg_temp.save(1, 1, '{"supp": true}');
select ok((select j->>'document_id' is not null and j->>'supplement_id' is not null from kept where k = 'a1'), 'SA_A saves S1 payroll with a supplement: both ids come back');
select is((select count(*)::int from public.dmc_line_items li where li.dmc_document_id = (select (j->>'document_id')::uuid from kept where k = 'a1')
            and li.guard_id = pg_temp.e(21) and li.reg = 8 and li.ot = 1 and li.total = 9 and li.by_date = '{"2026-11-02": 9}'
            and li.guard_code = 'PG21' and li.last_name = 'Last1'), 1, 'line item 1 carries exactly what was sent, with the new document id');
select is((select count(*)::int from public.dmc_line_items li where li.dmc_document_id = (select (j->>'document_id')::uuid from kept where k = 'a1')
            and li.guard_id = pg_temp.e(22) and li.reg = 8 and li.ot = 2 and li.total = 10 and li.by_date = '{"2026-11-03": 10}'), 1, 'line item 2 carries exactly what was sent');
select ok((select dd.render_props->'props'->>'title' = 'pgTAP DMC' and dd.render_props->>'v' = '1' and dd.created_by = pg_temp.u(1) and dd.reviewed_by_name is null
                  and dd.prepared_by_name = 'Prep Name' and dd.group_label = 'Group 1' and dd.signed_at is null
           from public.dmc_documents dd where dd.id = (select (j->>'document_id')::uuid from kept where k = 'a1')),
  'render_props stored verbatim, created_by = the SA, reviewed_by_name null');
select is((select count(*)::int from public.dmc_documents sp where sp.id = (select (j->>'supplement_id')::uuid from kept where k = 'a1')
            and sp.period_type = 'beyond_12h' and sp.detachment_id = pg_temp.d(1) and sp.client_id = '27100000-0000-4000-8000-0000000c0001'
            and sp.period_code = 'PC1' and sp.period_start = '2026-11-01' and sp.period_end = '2026-11-15' and sp.voided_at is null), 1,
  'the supplement row has the same store, client, code and bounds');
select is((select count(*)::int from public.audit_log where resource_id = (select j->>'document_id' from kept where k = 'a1') and action = 'dmc.generated'
            and actor_id = pg_temp.u(1) and metadata->>'source' = 'sa_print' and actor_role = 'sa' and resource_type = 'dmc_documents'), 1,
  'exactly one dmc.generated audit row for the new document, with the SA as actor');

-- 23505 for a compatible live document; a live supplement with no live payroll sheet is never reused (the SA does not build on records they did not make)
select is(pg_temp.errc($$select pg_temp.save(1, 1, '{"supp": true}')$$), '23505', 'a second payroll save of the same store and period raises 23505');
delete from public.dmc_documents where id = (select (j->>'document_id')::uuid from kept where k = 'a1');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"supp": true}')$$), '42501:conflict', 'a compatible-looking live supplement with no live payroll sheet refuses the save (its hours cannot be checked)');
select is((select count(*)::int from public.dmc_documents where id = (select (j->>'supplement_id')::uuid from kept where k = 'a1') and voided_at is null), 1, '... and the supplement is left untouched (same id, not voided)');
select is((pg_temp.ndocs(1) || ',' || pg_temp.nitems(1)), '1,0', '... and no payroll document or line item was written');
-- the same orphan supplement refuses a payroll save that has NO excess hours of its own (it would be shown with the new sheet); billing is exempt
select is(pg_temp.errm($$select pg_temp.save(1, 1)$$), '42501:conflict', 'an orphan live supplement refuses a payroll save without a supplement too');
select is((pg_temp.ndocs(1) || ',' || pg_temp.nitems(1)), '1,0', '... and that refusal wrote no payroll document or line item');
select lives_ok($$insert into kept select 'a1b', pg_temp.save(1, 1, '{"type": "billing"}')$$, '... while a billing save of the same store and period is not blocked by it');
delete from public.dmc_documents where detachment_id = pg_temp.d(1) and period_code = 'PC1' and period_type = 'billing';
delete from public.dmc_documents where detachment_id = pg_temp.d(1) and period_code = 'PC1';

select lives_ok($$insert into kept select 'a2', pg_temp.save(3, 2, '{"type": "billing"}')$$, 'HEAD_SA saves S2 billing (a store they head but are not assigned to)');
select lives_ok($$insert into kept select 'a3', pg_temp.save(1, 3)$$, 'SA_A saves S3 (closed mid-period, it served part of it)');
select lives_ok($$insert into kept select 'a4', pg_temp.save(2, 2, '{"n": 0}')$$, 'a save with zero line items and zero guards (an empty chart) succeeds');

-- ---- F. the save: deny 42501 -----------------------------------------------------------------------------------------------------
select set_config('pgtap.f0', (pg_temp.ndocs(1) || ',' || pg_temp.nitems(1) || ',' || pg_temp.naudit(1)), true);
select is(pg_temp.errc($$select pg_temp.save(2, 1)$$), '42501', 'SA_B cannot save S1');
select is(pg_temp.errc($$select pg_temp.save(4, 1)$$), '42501', 'SA_COV cannot save a covered store');
select is(pg_temp.errc($$select pg_temp.save(5, 2)$$), '42501', 'SA_MIRROR (mirror row only) cannot save');
select is(pg_temp.errc($$select pg_temp.save(8, 2)$$), '42501', 'SA_AMBIG (two alias rows) cannot save');
select is(pg_temp.errc($$select pg_temp.save(9, 2)$$), '42501', 'SUP_ONLY cannot save');
select is(pg_temp.errc($$select pg_temp.save(10, 1)$$), '42501', 'an inactive SA cannot save');
select is(pg_temp.errc($$select pg_temp.save(11, 1)$$), '42501', 'ADMIN_SA cannot save through the SA path');
select is(pg_temp.errc($$select pg_temp.save(13, 2)$$), '42501', 'an {sa,supervisor} login on a non-SA row cannot save');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"period": "PO1"}')$$), '42501:period not closed', 'SA_A cannot save an OPEN period');
select is(pg_temp.errm($$select pg_temp.save(1, 4)$$), '42501:not served', 'SA_A cannot save a store that closed before the period began');
select is(pg_temp.errc($$select pg_temp.save(3, 5)$$), '42501', 'HEAD_SA cannot save a store of another client');
select is(pg_temp.errc($$select pg_temp.save(1, 1, '{"client": "27100000-0000-4000-8000-0000000c0002"}')$$), '42501', 'a client that is not the store''s client is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"type": "beyond_12h"}')$$), '42501:invalid input', 'p_period_type beyond_12h is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, jsonb_build_object('pdf', pg_temp.d(2) || '/PC1/payroll/unsigned-1-00000000-0000-4000-8000-000000000000.pdf'))$$), '42501:invalid input', 'a path under another store is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, jsonb_build_object('pdf', pg_temp.d(1) || '/PC1/billing/unsigned-1-00000000-0000-4000-8000-000000000000.pdf'))$$), '42501:invalid input', 'a path under the wrong type is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, jsonb_build_object('pdf', pg_temp.d(1) || '/PC1/payroll/../unsigned-1-00000000-0000-4000-8000-000000000000.pdf'))$$), '42501:invalid input', 'a path with .. is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, jsonb_build_object('pdf', pg_temp.d(1) || '/PC1/payroll/unsigned-1700000000000.pdf'))$$), '42501:invalid input', 'a path without the uuid is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"type": "billing", "supp": true}')$$), '42501:invalid input', 'a supplement path on billing is refused');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"n": 2, "items_n": 1}')$$), '42501:invalid input', 'line items that do not match the guards in render_props are refused');
select is((pg_temp.ndocs(1) || ',' || pg_temp.nitems(1) || ',' || pg_temp.naudit(1)), current_setting('pgtap.f0'), 'none of the refusals wrote a document, line item or audit row for S1');

-- ---- G. the save: stale (EWD01) ------------------------------------------------------------------------------------------------
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"fp": "not-the-fingerprint"}')$$), 'EWD01:stale', 'a wrong fingerprint is stale');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"start": "2026-11-03"}')$$), 'EWD01:stale', 'bounds that differ from the period row are stale');
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"period": "PC1B2"}')$$), 'EWD01:stale', 'a same-code period of another batch is stale');
-- 8 -> 12 -> 8: the PDF was built from the 12 h hours, the DTR is back at 8 when the save lands
reset role;
set local session_replication_role = replica;
update public.dtr_entries set hours_rendered = 12 where id = '27100000-0000-4000-8000-000000000601';
set local role service_role;
select set_config('pgtap.fp12', pg_temp.fp(1), true);
reset role;
update public.dtr_entries set hours_rendered = 8 where id = '27100000-0000-4000-8000-000000000601';
set local session_replication_role = origin;
set local role service_role;
select is(pg_temp.errm(format($$select pg_temp.save(1, 1, jsonb_build_object('type', 'billing', 'fp', %L))$$, current_setting('pgtap.fp12'))), 'EWD01:stale',
  '8 -> 12 -> 8: a fingerprint of the 12 h render is refused after the hours went back to 8');

-- the lock on the DTR rows is NOWAIT: a row another session has changed is stale, never a wait. A same-session stand-in cannot express two sessions
-- (that is proven with two real sessions in the PR), so this checks the other half: the save takes its share locks without error on free rows.
select lives_ok($$select pg_temp.save(1, 1, '{"type": "billing"}')$$, 'with the hours as rendered, S1 billing saves (and takes its row locks without error)');
-- a DTR row moved in place (date or store) takes the store's FOR KEY SHARE first, so it waits for a save's FOR UPDATE; two sessions are needed to
-- watch the wait (done in the PR), so this checks the trigger is installed on the right columns
select is((select count(*)::int from pg_trigger tg where tg.tgrelid = 'public.dtr_entries'::regclass and tg.tgname = 'dtr_entries_move_lock_trg'
            and tg.tgenabled = 'O' and pg_get_triggerdef(tg.oid) like '%BEFORE UPDATE OF work_date, detachment_id ON public.dtr_entries%'), 1,
  'the DTR move-lock trigger is installed (BEFORE UPDATE OF work_date, detachment_id)');

-- ---- H. the save: conflicts and all-or-nothing ----------------------------------------------------------------------------------------
-- an old payroll record under another client (the store moved clients): billing was fine, a payroll save is a conflict
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path)
values (pg_temp.d(1), '27100000-0000-4000-8000-0000000c0002', 'PC1', 'payroll', '2026-11-01', '2026-11-15', pg_temp.d(1) || '/PC1/payroll/unsigned-1.pdf');
select is(pg_temp.errm($$select pg_temp.save(1, 1)$$), '42501:conflict', 'an old payroll record of another client is a conflict, not a 23505 loop');
delete from public.dmc_documents where detachment_id = pg_temp.d(1) and period_code = 'PC1' and period_type = 'payroll';
-- an old SIGNED supplement of another client, no live payroll: the whole save is refused and nothing is written
insert into public.dmc_documents (id, detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, signed_at, sign_method)
values ('27100000-0000-4000-8000-000000000a09', pg_temp.d(1), '27100000-0000-4000-8000-0000000c0002', 'PC1', 'beyond_12h', '2026-11-01', '2026-11-15', pg_temp.d(1) || '/PC1/beyond_12h/unsigned-2.pdf', now(), 'paper');
select set_config('pgtap.before', (pg_temp.ndocs(1) || ',' || pg_temp.nitems(1) || ',' || pg_temp.naudit(1)), true);
select is(pg_temp.errm($$select pg_temp.save(1, 1, '{"supp": true}')$$), '42501:conflict', 'an incompatible live supplement refuses a payroll save that needs one');
select is((pg_temp.ndocs(1) || ',' || pg_temp.nitems(1) || ',' || pg_temp.naudit(1)), current_setting('pgtap.before'), '... and writes no document, line item or audit row');
select is((select count(*)::int from public.dmc_documents where id = '27100000-0000-4000-8000-000000000a09' and voided_at is null and signed_at is not null and client_id = '27100000-0000-4000-8000-0000000c0002'), 1,
  '... and leaves the old signed supplement exactly as it was');
delete from public.dmc_documents where id = '27100000-0000-4000-8000-000000000a09';
-- a failure after the document insert (the line-item FK) leaves nothing behind
select set_config('pgtap.before', (pg_temp.ndocs(1) || ',' || pg_temp.nitems(1) || ',' || pg_temp.naudit(1)), true);
select is(pg_temp.errc($$select pg_temp.save(1, 1, '{"supp": true, "bad_guard": true}')$$), '23503', 'a line item for a guard that does not exist fails');
select is((pg_temp.ndocs(1) || ',' || pg_temp.nitems(1) || ',' || pg_temp.naudit(1)), current_setting('pgtap.before'), '... and leaves no document, supplement, line item or audit row');
reset role;

select * from finish();
rollback;
