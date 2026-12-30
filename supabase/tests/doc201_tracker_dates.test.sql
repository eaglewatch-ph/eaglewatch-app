-- Proof for doc201_tracker_dates / doc201_mark_tracker_dates and the one-off backfill (migration 20270322100100_doc201_tracker_dates.sql).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (fixed UUIDs).
--
-- Under test: a tracker-sheet import marks the dates it wrote (so an old-system file cannot undo them), under the same
-- batch fence as the writer; no signed-in session reaches the table or the function.
--
-- The backfill's DO body is COPIED below into pg_temp.backfill(): on a replay the migration returns before its first
-- statement, so this is the only place that SQL runs before production.
begin;
create extension if not exists pgtap with schema extensions;
select plan(32);

-- ---- fixtures ---------------------------------------------------------------------------------------------------------
insert into public.clients (id, name) values ('d0c59300-0000-4000-8000-0000000000d1', 'pgTAP TRK Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c59300-0000-4000-8000-000000000001', 'pgTAP TRK D1', 'NCR', 'Pgtap City', 'd0c59300-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label, hr_only) values
  ('d0c59300-0000-4000-8000-00000000a001', 'pgtap_trk_a', 'pgTAP TRK A', false);

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c59300-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.bid(n int) returns uuid language sql immutable as
  $$ select ('d0c59300-0000-4000-8000-00000000b' || lpad(to_hex(n), 3, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c59300-0000-4000-8000-00000000a001'::uuid $$;

-- Employees 1..20 (the function) and 1001..1500 (the backfill).
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c59300-0000-4000-8000-000000000001'::uuid, 'pgtap', 'trk-' || n
  from generate_series(1, 20) n
union all
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c59300-0000-4000-8000-000000000001'::uuid, 'pgtap', 'trk-' || n
  from generate_series(1001, 1500) n;

-- A staged plan: 1 record holds the planned date, 2 was changed after staging, 3 is an insert, 4 has no record.
create function pg_temp.w(emp int, expiry date, prev date) returns jsonb language sql as $$
  select jsonb_build_object('employeeId', pg_temp.eid(emp), 'documentTypeId', pg_temp.ta(), 'expiry', expiry, 'op',
                            case when prev is null then 'insert' else 'update' end)
         || case when prev is null then '{}'::jsonb else jsonb_build_object('prevExpiry', prev) end
$$;
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values
  (pg_temp.eid(1), pg_temp.ta(), '2027-05-01'),
  (pg_temp.eid(2), pg_temp.ta(), '2027-09-09'),
  (pg_temp.eid(3), pg_temp.ta(), '2027-05-03');
create function pg_temp.plan_a() returns jsonb language sql as $$
  select jsonb_build_object('recordWrites', jsonb_build_array(
    pg_temp.w(1, '2027-05-01', '2026-05-01'), pg_temp.w(2, '2027-05-02', '2026-05-02'),
    pg_temp.w(3, '2027-05-03', null), pg_temp.w(4, '2027-05-04', '2026-05-04')))
$$;

-- b1 tracker (claimed + staged), b2 old system (claimed + staged), b3 tracker never staged, b4 committed.
insert into public.doc201_import_batches (id, status, source, commit_plan, commit_started_at) values
  (pg_temp.bid(1), 'preview', 'tracker_sheet', pg_temp.plan_a(), '2026-10-30 10:00:00+00'),
  (pg_temp.bid(3), 'preview', 'tracker_sheet', null, '2026-10-30 10:00:00+00'),
  (pg_temp.bid(4), 'committed', 'tracker_sheet', null, '2026-10-30 10:00:00+00');
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at) values
  (pg_temp.bid(2), 'preview', pg_temp.plan_a(), '2026-10-30 10:00:00+00');

create function pg_temp.marks() returns bigint language sql as
  $$ select count(*) from public.doc201_tracker_dates where document_type_id = pg_temp.ta() $$;
create function pg_temp.mark(emp int) returns text language sql as
  $$ select expiry || ' replaced ' || coalesce(replaced_expiry::text, 'nothing') from public.doc201_tracker_dates
      where employee_id = pg_temp.eid(emp) and document_type_id = pg_temp.ta() $$;
create function pg_temp.call(batch int, claimed timestamptz) returns text language sql as
  $$ select format('select public.doc201_mark_tracker_dates(%L, %L)', pg_temp.bid(batch), claimed) $$;

-- ---- 1. grants + definition ---------------------------------------------------------------------------------------------
select is((select source from public.doc201_import_batches where id = pg_temp.bid(2)), 'old_system', '1a. a batch inserted without a source is old_system');
select throws_ok($$ update public.doc201_import_batches set source = 'other' where id = pg_temp.bid(2) $$, '23514', null, '1b. no other source is accepted');
select ok((select relrowsecurity from pg_class where oid = 'public.doc201_tracker_dates'::regclass)
          and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'doc201_tracker_dates'),
          '1c. the table has RLS on and no policy');
select ok(not has_table_privilege('anon', 'public.doc201_tracker_dates', 'SELECT, INSERT, UPDATE, DELETE'), '1d. anon has no privilege on the table');
select ok(not has_table_privilege('authenticated', 'public.doc201_tracker_dates', 'SELECT, INSERT, UPDATE, DELETE'), '1e. authenticated has no privilege on the table');
select ok(not has_function_privilege('anon', 'public.doc201_mark_tracker_dates(uuid, timestamptz)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_mark_tracker_dates(uuid, timestamptz)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                           where p.oid = 'public.doc201_mark_tracker_dates(uuid, timestamptz)'::regprocedure and a.grantee = 0),
          '1f. anon, authenticated and PUBLIC cannot execute the mark function');
select ok((select prosecdef and proconfig = array['search_path=public'] from pg_proc
            where oid = 'public.doc201_mark_tracker_dates(uuid, timestamptz)'::regprocedure),
          '1g. the mark function is SECURITY DEFINER with search_path = public');
set local role anon;
select throws_ok($$ select 1 from public.doc201_tracker_dates $$, '42501', null, '1h. anon cannot read the table');
select throws_ok($$ select public.doc201_mark_tracker_dates(null, now()) $$, '42501', null, '1i. anon cannot call the function');
reset role;
set local role authenticated;
select throws_ok($$ select 1 from public.doc201_tracker_dates $$, '42501', null, '1j. authenticated cannot read the table');
select throws_ok($$ select public.doc201_mark_tracker_dates(null, now()) $$, '42501', null, '1k. authenticated cannot call the function');
reset role;

-- ---- 2. the fence: refusals write nothing ------------------------------------------------------------------------------
select throws_ok(pg_temp.call(1, '2026-10-30 10:00:01+00'), 'P0001', 'doc201_claim_lost', '2a. a different claim stamp');
select throws_ok(pg_temp.call(3, '2026-10-30 10:00:00+00'), 'P0001', 'doc201_claim_lost', '2b. no staged plan');
select throws_ok(pg_temp.call(9, '2026-10-30 10:00:00+00'), 'P0001', 'doc201_claim_lost', '2c. no such batch');
select throws_ok(pg_temp.call(4, '2026-10-30 10:00:00+00'), 'P0001', 'doc201_batch_committed', '2d. a committed batch');
select is(pg_temp.marks(), 0::bigint, '2e. nothing was marked by a refused call');

-- ---- 3. marking -----------------------------------------------------------------------------------------------------------
set local role service_role;
select is(public.doc201_mark_tracker_dates(pg_temp.bid(2), '2026-10-30 10:00:00+00'), 0, '3a. an old-system batch marks nothing');
select is(public.doc201_mark_tracker_dates(pg_temp.bid(1), '2026-10-30 10:00:00+00'), 2, '3b. service_role: a tracker batch marks the two dates that are held');
reset role;
select is(pg_temp.mark(1), '2027-05-01 replaced 2026-05-01', '3c. an update keeps what it replaced');
select is(pg_temp.mark(3), '2027-05-03 replaced nothing', '3d. an insert replaced nothing');
select ok(pg_temp.mark(2) is null and pg_temp.mark(4) is null, '3e. a record changed after staging, or absent, is not marked');
select is(public.doc201_mark_tracker_dates(pg_temp.bid(1), '2026-10-30 10:00:00+00'), 2, '3f. a Finish replay succeeds');
select is(pg_temp.marks(), 2::bigint, '3g. and adds no row');
update public.employee_document_records set expiry_date = '2028-01-01' where employee_id = pg_temp.eid(1) and document_type_id = pg_temp.ta();
update public.doc201_import_batches
   set commit_plan = jsonb_build_object('recordWrites', jsonb_build_array(pg_temp.w(1, '2028-01-01', '2027-05-01')))
 where id = pg_temp.bid(1);
select is(public.doc201_mark_tracker_dates(pg_temp.bid(1), '2026-10-30 10:00:00+00'), 1, '3h. a later correction of the same record');
select is(pg_temp.mark(1), '2028-01-01 replaced 2027-05-01', '3i. replaces the mark');

-- ---- 4. the backfill --------------------------------------------------------------------------------------------------------
create function pg_temp.backfill() returns void language plpgsql as $mig$
DECLARE
  v_batch constant uuid := '74ffbc04-64a8-4d61-be38-e46f0f9e210f';
  v_from  timestamptz;
  v_to    timestamptz;
  v_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.doc201_import_batches WHERE id = v_batch) THEN
    RAISE NOTICE 'doc201 tracker backfill: batch not present, not the production database, skipping';
    RETURN;
  END IF;
  SELECT b.commit_started_at, b.imported_at INTO v_from, v_to FROM public.doc201_import_batches b WHERE b.id = v_batch;

  SELECT count(*) INTO v_count
    FROM public.employee_document_records_audit a
   WHERE a.changed_at BETWEEN v_from AND v_to
     AND a.new_row->>'expiry_date' IS NOT NULL
     AND (a.op = 'insert' OR (a.op = 'update' AND a.old_row->>'expiry_date' IS DISTINCT FROM a.new_row->>'expiry_date'));
  IF v_count <> 497 THEN
    RAISE EXCEPTION 'doc201 tracker backfill: expected 497 changed dates, found %', v_count;
  END IF;

  UPDATE public.doc201_import_batches SET source = 'tracker_sheet' WHERE id = v_batch;

  INSERT INTO public.doc201_tracker_dates (employee_id, document_type_id, expiry, replaced_expiry, batch_id)
  SELECT a.employee_id, (a.new_row->>'document_type_id')::uuid, (a.new_row->>'expiry_date')::date,
         (a.old_row->>'expiry_date')::date, v_batch
    FROM public.employee_document_records_audit a
    JOIN public.employees e ON e.id = a.employee_id
   WHERE a.changed_at BETWEEN v_from AND v_to
     AND a.new_row->>'expiry_date' IS NOT NULL
     AND (a.op = 'insert' OR (a.op = 'update' AND a.old_row->>'expiry_date' IS DISTINCT FROM a.new_row->>'expiry_date'))
  ON CONFLICT (employee_id, document_type_id) DO NOTHING;
END
$mig$;

select lives_ok($$ select pg_temp.backfill() $$, '4a. without the batch it is a no-op, before any assertion');
insert into public.doc201_import_batches (id, status, commit_started_at, imported_at) values
  ('74ffbc04-64a8-4d61-be38-e46f0f9e210f', 'committed', '2001-01-01 10:00:00+00', '2001-01-01 10:05:00+00');
-- one audit row per record: 491 updates (1001..1491) and 6 inserts (1492..1497) inside the window ...
create function pg_temp.aud(emp int, op text, at timestamptz, old_exp date, new_exp date) returns void language sql as $$
  insert into public.employee_document_records_audit (document_record_id, employee_id, op, changed_at, old_row, new_row)
  values (gen_random_uuid(), pg_temp.eid(emp), op, at,
          case when op = 'update' then jsonb_build_object('document_type_id', pg_temp.ta(), 'expiry_date', old_exp) end,
          jsonb_build_object('document_type_id', pg_temp.ta(), 'expiry_date', new_exp))
$$;
select pg_temp.aud(n, 'update', '2001-01-01 10:01:00+00', '2026-01-01', '2027-01-01') from generate_series(1001, 1491) n;
select pg_temp.aud(n, 'insert', '2001-01-01 10:01:00+00', null, '2027-02-02') from generate_series(1492, 1497) n;
-- ... plus what must not count: a same-date update, a change before and after the window, an insert with no date
select pg_temp.aud(1498, 'update', '2001-01-01 10:02:00+00', '2026-01-01', '2026-01-01');
select pg_temp.aud(1499, 'update', '2001-01-01 09:59:00+00', '2026-01-01', '2027-01-01');
select pg_temp.aud(1499, 'update', '2001-01-01 10:06:00+00', '2026-01-01', '2027-01-01');
select pg_temp.aud(1500, 'insert', '2001-01-01 10:02:00+00', null, null);

select lives_ok($$ select pg_temp.backfill() $$, '4b. with 497 changed dates it runs');
select is((select source from public.doc201_import_batches where id = '74ffbc04-64a8-4d61-be38-e46f0f9e210f'), 'tracker_sheet', '4c. the batch is a tracker load');
select is((select count(*) from public.doc201_tracker_dates where batch_id = '74ffbc04-64a8-4d61-be38-e46f0f9e210f'), 497::bigint, '4d. one mark per changed date');
select is(pg_temp.mark(1001) || ' / ' || pg_temp.mark(1492), '2027-01-01 replaced 2026-01-01 / 2027-02-02 replaced nothing', '4e. new date kept, old date remembered');
select lives_ok($$ select pg_temp.backfill() $$, '4f. a re-run is harmless');
select pg_temp.aud(1500, 'update', '2001-01-01 10:03:00+00', '2026-01-01', '2027-01-01');
select throws_ok($$ select pg_temp.backfill() $$, 'P0001', 'doc201 tracker backfill: expected 497 changed dates, found 498', '4g. any other count stops it');

select * from finish();
rollback;
