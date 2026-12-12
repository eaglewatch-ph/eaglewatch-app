-- Proof for sa_inspections_*.inspected_at and the readers that use it (migration 20261105100000_sp_inspected_at). Run by `supabase test db`.
--
-- inspected_at = the visit START (visit_date + start_time read as Asia/Manila wall time) for a DATED row, submitted_at for a LEGACY
-- row. It is GENERATED ALWAYS ... STORED, so it cannot be written. Under test, for BOTH sa_inspections_sp and
-- sa_inspections_planet_sports_sp:
--   * values: legacy -> submitted_at; dated -> visit start; overnight dated (23:30 -> 00:30 next day) -> the 23:30 start;
--     late-filed dated row (visit 3 days before submit) -> the visit start
--   * last_inspection_at_detachment / last_inspection_at_planet_sports_detachment order by visit, not by submit, ignore soft-deleted
--     rows, and break exact ties by id
--   * INSERT / UPDATE naming inspected_at is refused (428C9)
--   * snapshot_kpis_for_date / snapshot_kpis_for_today count a McDonald's store overdue by visit start, not by submit time
--   * the function bodies changed only where intended, and the ACLs are unchanged
-- Rows are inserted by the privileged connection (no JWT), which the visit-dates guard treats as trusted. Synthetic fixtures only
-- (.invalid address, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

insert into auth.users (id, email, aud, role) values
  ('f1510000-0000-4000-8000-0000000000a1', 'pgtap-spia@pgtap.invalid', 'authenticated', 'authenticated');

-- ---- helpers (privileged connection) ----------------------------------------------------------------------------------------
-- Insert one inspection row. p_visit NULL = legacy. end date = p_visit + p_overnight.
create function pg_temp.ins(p_tbl text, p_id text, p_store uuid, p_visit date, p_start time, p_end time, p_overnight int, p_submitted timestamptz)
returns void language plpgsql as $f$
begin
  execute format($q$ insert into public.%I (id, submitted_by, store_id, visit_date, end_date, start_time, end_time, submitted_at)
                     values (%L, 'f1510000-0000-4000-8000-0000000000a1', %L, %L, %L, %L, %L, %L) $q$,
    p_tbl, p_id, p_store, p_visit, case when p_visit is null then null else p_visit + p_overnight end, p_start, p_end, p_submitted);
end $f$;
create function pg_temp.ia(p_tbl text, p_id text) returns timestamptz language plpgsql as $f$
declare v timestamptz;
begin
  execute format('select inspected_at from public.%I where id = %L', p_tbl, p_id) into v;
  return v;
end $f$;
-- The id the table's own "last inspection" RPC returns for a store (NULL when none).
create function pg_temp.rpc_id(p_tbl text, p_store uuid) returns uuid language plpgsql as $f$
declare v uuid;
begin
  if p_tbl = 'sa_inspections_sp' then
    select last_inspection_id into v from public.last_inspection_at_detachment(p_store);
  else
    select last_inspection_id into v from public.last_inspection_at_planet_sports_detachment(p_store);
  end if;
  return v;
end $f$;
create function pg_temp.rpc_at(p_tbl text, p_store uuid) returns timestamptz language plpgsql as $f$
declare v timestamptz;
begin
  if p_tbl = 'sa_inspections_sp' then
    select last_inspection_at into v from public.last_inspection_at_detachment(p_store);
  else
    select last_inspection_at into v from public.last_inspection_at_planet_sports_detachment(p_store);
  end if;
  return v;
end $f$;

-- ===== catalog =====================================================================================================================
select is((select a.attgenerated::text from pg_attribute a where a.attrelid = ('public.' || v.tbl)::regclass and a.attname = 'inspected_at' and not a.attisdropped),
          's', v.tbl || '.inspected_at is a STORED generated column')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select is((select count(*)::int from pg_indexes where schemaname = 'public' and tablename = v.tbl and indexname = 'idx_' || v.tbl || '_store_inspected_at'
            and indexdef like '%(store_id, inspected_at DESC)%' and indexdef like '%deleted_at IS NULL%'),
          1, v.tbl || ' has the partial (store_id, inspected_at DESC) index')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- ===== values ======================================================================================================================
-- Stores for the RPC arms (one per table). Detachments need name / area / city.
insert into public.detachments (id, name, area, city) values
  ('f1510000-0000-4000-8000-0000000000d1', 'PGTAP-SPIA store sp', 'NCR', 'Manila'),
  ('f1510000-0000-4000-8000-0000000000d2', 'PGTAP-SPIA store ps', 'NCR', 'Manila');

select pg_temp.ins('sa_inspections_sp',                'f1510000-0000-4000-8000-000000000201', null, null,         null,    null,    0, '2026-11-01 08:00+08');
select pg_temp.ins('sa_inspections_sp',                'f1510000-0000-4000-8000-000000000202', null, '2026-11-03', '09:00', '10:00', 0, '2026-11-03 12:00+08');
select pg_temp.ins('sa_inspections_sp',                'f1510000-0000-4000-8000-000000000203', null, '2026-11-03', '23:30', '00:30', 1, '2026-11-04 09:00+08');
select pg_temp.ins('sa_inspections_sp',                'f1510000-0000-4000-8000-000000000204', null, '2026-11-02', '08:00', '09:00', 0, '2026-11-05 12:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp',  'f1510000-0000-4000-8000-000000000301', null, null,         null,    null,    0, '2026-11-01 08:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp',  'f1510000-0000-4000-8000-000000000302', null, '2026-11-03', '09:00', '10:00', 0, '2026-11-03 12:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp',  'f1510000-0000-4000-8000-000000000303', null, '2026-11-03', '23:30', '00:30', 1, '2026-11-04 09:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp',  'f1510000-0000-4000-8000-000000000304', null, '2026-11-02', '08:00', '09:00', 0, '2026-11-05 12:00+08');

select is(pg_temp.ia(v.tbl, v.pfx || '01'), '2026-11-01 08:00+08'::timestamptz, v.tbl || ': legacy row -> inspected_at = submitted_at')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000002'), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000003')) v(tbl, pfx);
select is(pg_temp.ia(v.tbl, v.pfx || '02'), '2026-11-03 01:00:00+00'::timestamptz, v.tbl || ': dated 2026-11-03 09:00 PHT -> 2026-11-03 01:00Z (not submitted_at)')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000002'), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000003')) v(tbl, pfx);
select is(pg_temp.ia(v.tbl, v.pfx || '03'), '2026-11-03 15:30:00+00'::timestamptz, v.tbl || ': overnight 23:30 -> 00:30 -> the 23:30 start, 2026-11-03 15:30Z')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000002'), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000003')) v(tbl, pfx);
select is(pg_temp.ia(v.tbl, v.pfx || '04'), '2026-11-02 00:00:00+00'::timestamptz, v.tbl || ': filed 3 days late -> the visit start 2026-11-02 08:00 PHT')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000002'), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000003')) v(tbl, pfx);

-- ===== the generated column cannot be written =======================================================================================
select throws_ok(format($q$ insert into public.%I (id, submitted_by, inspected_at)
    values ('f1510000-0000-4000-8000-000000000901', 'f1510000-0000-4000-8000-0000000000a1', now()) $q$, v.tbl),
    '428C9', null, v.tbl || ': INSERT naming inspected_at is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ update public.%I set inspected_at = now() where id = %L $q$, v.tbl, v.id),
    '428C9', null, v.tbl || ': UPDATE naming inspected_at is refused')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-000000000201'), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000301')) v(tbl, id);
-- changing the inputs moves it: submit time for legacy; an admin-edited start time for dated
update public.sa_inspections_sp set submitted_at = '2026-11-02 10:00+08' where id = 'f1510000-0000-4000-8000-000000000201';
select is(pg_temp.ia('sa_inspections_sp', 'f1510000-0000-4000-8000-000000000201'), '2026-11-02 02:00:00+00'::timestamptz,
          'sa_inspections_sp: a legacy row follows an edited submitted_at');
update public.sa_inspections_sp set start_time = '08:30', end_time = '10:00' where id = 'f1510000-0000-4000-8000-000000000202';
select is(pg_temp.ia('sa_inspections_sp', 'f1510000-0000-4000-8000-000000000202'), '2026-11-03 00:30:00+00'::timestamptz,
          'sa_inspections_sp: a dated row follows an edited start_time');
update public.sa_inspections_sp set start_time = '09:00', end_time = '10:00' where id = 'f1510000-0000-4000-8000-000000000202';
update public.sa_inspections_sp set submitted_at = '2026-11-01 08:00+08' where id = 'f1510000-0000-4000-8000-000000000201';

-- ===== the RPCs: order by visit, not by submit =====================================================================================
-- One store per table. Rows (inspected_at / submitted_at):
--   r1 late-filed dated: visit 11-02 00:00Z / submitted 11-05
select pg_temp.ins('sa_inspections_sp',               'f1510000-0000-4000-8000-000000000401', 'f1510000-0000-4000-8000-0000000000d1', '2026-11-02', '08:00', '09:00', 0, '2026-11-05 12:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000501', 'f1510000-0000-4000-8000-0000000000d2', '2026-11-02', '08:00', '09:00', 0, '2026-11-05 12:00+08');
select is(pg_temp.rpc_id(v.tbl, v.store), v.r1::uuid, v.tbl || ': RPC returns the only row')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid, 'f1510000-0000-4000-8000-000000000401'),
               ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid, 'f1510000-0000-4000-8000-000000000501')) v(tbl, store, r1);
select is(pg_temp.rpc_at(v.tbl, v.store), '2026-11-02 00:00:00+00'::timestamptz, v.tbl || ': RPC reports the visit start of the late-filed row, not its submit time')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid)) v(tbl, store);

--   r2 legacy submitted 11-03 10:00 PHT: older SUBMIT than r1, newer VISIT -> must win
select pg_temp.ins('sa_inspections_sp',               'f1510000-0000-4000-8000-000000000402', 'f1510000-0000-4000-8000-0000000000d1', null, null, null, 0, '2026-11-03 10:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000502', 'f1510000-0000-4000-8000-0000000000d2', null, null, null, 0, '2026-11-03 10:00+08');
select is(pg_temp.rpc_id(v.tbl, v.store), v.r2::uuid, v.tbl || ': a NEWER legacy row beats a late-filed dated row that was submitted later')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid, 'f1510000-0000-4000-8000-000000000402'),
               ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid, 'f1510000-0000-4000-8000-000000000502')) v(tbl, store, r2);

--   r3 dated visit 11-04 09:00 PHT submitted 11-04 09:30 PHT: newest visit -> wins; submitted BEFORE r1 (11-05) so submit order would pick r1
select pg_temp.ins('sa_inspections_sp',               'f1510000-0000-4000-8000-000000000403', 'f1510000-0000-4000-8000-0000000000d1', '2026-11-04', '09:00', '10:00', 0, '2026-11-04 09:30+08');
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000503', 'f1510000-0000-4000-8000-0000000000d2', '2026-11-04', '09:00', '10:00', 0, '2026-11-04 09:30+08');
select is(pg_temp.rpc_id(v.tbl, v.store), v.r3::uuid, v.tbl || ': a NEWER dated visit beats both older visits, whatever their submit order')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid, 'f1510000-0000-4000-8000-000000000403'),
               ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid, 'f1510000-0000-4000-8000-000000000503')) v(tbl, store, r3);
select is(pg_temp.rpc_at(v.tbl, v.store), '2026-11-04 01:00:00+00'::timestamptz, v.tbl || ': RPC timestamp is the winning visit start')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid), ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid)) v(tbl, store);

--   soft-delete r3 -> r2 is back on top
update public.sa_inspections_sp               set deleted_at = now() where id = 'f1510000-0000-4000-8000-000000000403';
update public.sa_inspections_planet_sports_sp set deleted_at = now() where id = 'f1510000-0000-4000-8000-000000000503';
select is(pg_temp.rpc_id(v.tbl, v.store), v.r2::uuid, v.tbl || ': a soft-deleted newest visit is ignored')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid, 'f1510000-0000-4000-8000-000000000402'),
               ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid, 'f1510000-0000-4000-8000-000000000502')) v(tbl, store, r2);

--   exact tie on inspected_at: the higher id wins (deterministic)
select pg_temp.ins('sa_inspections_sp',               'f1510000-0000-4000-8000-000000000404', 'f1510000-0000-4000-8000-0000000000d1', null, null, null, 0, '2026-11-03 10:00+08');
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000504', 'f1510000-0000-4000-8000-0000000000d2', null, null, null, 0, '2026-11-03 10:00+08');
select is(pg_temp.rpc_id(v.tbl, v.store), v.hi::uuid, v.tbl || ': equal inspected_at is broken by the higher id')
  from (values ('sa_inspections_sp', 'f1510000-0000-4000-8000-0000000000d1'::uuid, 'f1510000-0000-4000-8000-000000000404'),
               ('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-0000000000d2'::uuid, 'f1510000-0000-4000-8000-000000000504')) v(tbl, store, hi);

--   a store with no live rows -> empty
select is((select count(*)::int from public.last_inspection_at_detachment('f1510000-0000-4000-8000-0000000000ff')), 0, 'last_inspection_at_detachment: unknown store -> no row');
select is((select count(*)::int from public.last_inspection_at_planet_sports_detachment('f1510000-0000-4000-8000-0000000000ff')), 0, 'last_inspection_at_planet_sports_detachment: unknown store -> no row');

-- ===== KPI sa_stores_overdue_count: overdue by visit start ==========================================================================
-- Each fixture store is a single_post McDonalds store; the KPI counts ALL such stores, so every arm is a DELTA against the value
-- just before the store was added. A: one dated visit 20 days ago, SUBMITTED today. B: one dated visit 2 days ago, SUBMITTED 30 days ago.
--   today / date(today):   A overdue (+1; the old submitted_at rule said fresh), B fresh (+0; the old rule said overdue)
--   date(today - 10):      A fresh (+0; its visit is 10 days before then), B has no visit yet (+1)
insert into public.clients (id, name) values ('f1510000-0000-4000-8000-0000000000c1', 'McDonalds');
create temp table kb (label text primary key, v numeric);
create function pg_temp.kpi(p_label text) returns numeric language plpgsql as $f$
declare v numeric; v_today date := (now() at time zone 'Asia/Manila')::date;
begin
  if p_label = 'today' then perform public.snapshot_kpis_for_today(); v := (select value from public.kpi_daily_snapshots where kpi_key = 'sa_stores_overdue_count' and day = v_today);
  elsif p_label = 'date0' then perform public.snapshot_kpis_for_date(v_today); v := (select value from public.kpi_daily_snapshots where kpi_key = 'sa_stores_overdue_count' and day = v_today);
  else perform public.snapshot_kpis_for_date(v_today - 10); v := (select value from public.kpi_daily_snapshots where kpi_key = 'sa_stores_overdue_count' and day = v_today - 10);
  end if;
  return v;
end $f$;
insert into kb select l, pg_temp.kpi(l) from (values ('today'), ('date0'), ('date-10')) v(l);

-- round 1: A in sa_inspections_sp
insert into public.detachments (id, name, area, city, status, client_id) values
  ('f1510000-0000-4000-8000-0000000000a5', 'PGTAP-SPIA A sp', 'NCR', 'Manila', 'single_post', 'f1510000-0000-4000-8000-0000000000c1');
select pg_temp.ins('sa_inspections_sp', 'f1510000-0000-4000-8000-000000000601', 'f1510000-0000-4000-8000-0000000000a5',
                   (now() at time zone 'Asia/Manila')::date - 20, '10:00', '11:00', 0, now());
select is(pg_temp.kpi(v.l) - (select kb.v from kb where kb.label = v.l), v.exp, 'A in sa_inspections_sp, ' || v.l || ': ' || v.msg)
  from (values ('today', 1::numeric, 'visited 20 days ago but submitted today IS overdue'),
               ('date0', 1::numeric, 'visited 20 days ago but submitted today IS overdue'),
               ('date-10', 0::numeric, 'visited 20 days ago, as of 10 days ago that is 10 days: not overdue')) v(l, exp, msg);
update kb set v = pg_temp.kpi(label);

-- round 2: B in sa_inspections_planet_sports_sp
insert into public.detachments (id, name, area, city, status, client_id) values
  ('f1510000-0000-4000-8000-0000000000b5', 'PGTAP-SPIA B ps', 'NCR', 'Manila', 'single_post', 'f1510000-0000-4000-8000-0000000000c1');
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000701', 'f1510000-0000-4000-8000-0000000000b5',
                   (now() at time zone 'Asia/Manila')::date - 2, '10:00', '11:00', 0, now() - interval '30 days');
select is(pg_temp.kpi(v.l) - (select kb.v from kb where kb.label = v.l), v.exp, 'B in sa_inspections_planet_sports_sp, ' || v.l || ': ' || v.msg)
  from (values ('today', 0::numeric, 'visited 2 days ago (submitted 30 days ago) is NOT overdue'),
               ('date0', 0::numeric, 'visited 2 days ago (submitted 30 days ago) is NOT overdue'),
               ('date-10', 1::numeric, 'not visited yet as of 10 days ago: overdue')) v(l, exp, msg);
update kb set v = pg_temp.kpi(label);

-- round 3: A in sa_inspections_planet_sports_sp
insert into public.detachments (id, name, area, city, status, client_id) values
  ('f1510000-0000-4000-8000-0000000000a6', 'PGTAP-SPIA A ps', 'NCR', 'Manila', 'single_post', 'f1510000-0000-4000-8000-0000000000c1');
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1510000-0000-4000-8000-000000000702', 'f1510000-0000-4000-8000-0000000000a6',
                   (now() at time zone 'Asia/Manila')::date - 20, '10:00', '11:00', 0, now());
select is(pg_temp.kpi(v.l) - (select kb.v from kb where kb.label = v.l), v.exp, 'A in sa_inspections_planet_sports_sp, ' || v.l || ': ' || v.msg)
  from (values ('today', 1::numeric, 'visited 20 days ago but submitted today IS overdue'),
               ('date0', 1::numeric, 'visited 20 days ago but submitted today IS overdue'),
               ('date-10', 0::numeric, 'visited 20 days ago, as of 10 days ago that is 10 days: not overdue')) v(l, exp, msg);
update kb set v = pg_temp.kpi(label);

-- round 4: B in sa_inspections_sp
insert into public.detachments (id, name, area, city, status, client_id) values
  ('f1510000-0000-4000-8000-0000000000b6', 'PGTAP-SPIA B sp', 'NCR', 'Manila', 'single_post', 'f1510000-0000-4000-8000-0000000000c1');
select pg_temp.ins('sa_inspections_sp', 'f1510000-0000-4000-8000-000000000602', 'f1510000-0000-4000-8000-0000000000b6',
                   (now() at time zone 'Asia/Manila')::date - 2, '10:00', '11:00', 0, now() - interval '30 days');
select is(pg_temp.kpi(v.l) - (select kb.v from kb where kb.label = v.l), v.exp, 'B in sa_inspections_sp, ' || v.l || ': ' || v.msg)
  from (values ('today', 0::numeric, 'visited 2 days ago (submitted 30 days ago) is NOT overdue'),
               ('date0', 0::numeric, 'visited 2 days ago (submitted 30 days ago) is NOT overdue'),
               ('date-10', 1::numeric, 'not visited yet as of 10 days ago: overdue')) v(l, exp, msg);

-- ===== the KPI bodies changed only where intended ====================================================================================
select is((select position('max(inspected_at) as last_at' in prosrc) > 0 and position('max(submitted_at)' in prosrc) = 0
                  and position('select store_id, inspected_at from sa_inspections_sp' in prosrc) > 0
                  and position('select store_id, inspected_at from sa_inspections_planet_sports_sp' in prosrc) > 0
           from pg_proc where oid = v.fn::regprocedure), true, v.fn || ': last_insp CTEs read inspected_at, no max(submitted_at) left')
  from (values ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);
select is((select position('(inspected_at at time zone ''Asia/Manila'')::date <= d' in prosrc) > 0 from pg_proc where oid = 'public.snapshot_kpis_for_date(date)'::regprocedure),
          true, 'snapshot_kpis_for_date keeps its PHT-date "<= d" filter, now on inspected_at');
select is((select position('soundoff_starts_vs_posts' in prosrc) > 0 from pg_proc where oid = 'public.snapshot_kpis_for_date(date)'::regprocedure),
          true, 'snapshot_kpis_for_date reads the soundoff KPI through soundoff_starts_vs_posts (20261107100000; the deleted_at filter lives inside it)');
select is((select prosecdef and proconfig = array['search_path=public'] from pg_proc where oid = v.fn::regprocedure), true, v.fn || ' is still SECURITY DEFINER with search_path=public')
  from (values ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);
select is((select not prosecdef and provolatile = 's' and proconfig = array['search_path=public, extensions, pg_temp'] from pg_proc where oid = v.fn::regprocedure), true,
          v.fn || ' is still an INVOKER STABLE function with its search_path')
  from (values ('public.last_inspection_at_detachment(uuid)'), ('public.last_inspection_at_planet_sports_detachment(uuid)')) v(fn);

-- ===== grants unchanged ============================================================================================================
select is((select array[has_function_privilege('anon', v.fn, 'execute'), has_function_privilege('authenticated', v.fn, 'execute'), has_function_privilege('service_role', v.fn, 'execute')]),
          array[false, true, true], v.fn || ': EXECUTE = authenticated + service_role, not anon')
  from (values ('public.last_inspection_at_detachment(uuid)'), ('public.last_inspection_at_planet_sports_detachment(uuid)')) v(fn);
select is((select array[has_function_privilege('anon', v.fn, 'execute'), has_function_privilege('authenticated', v.fn, 'execute'), has_function_privilege('service_role', v.fn, 'execute')]),
          array[false, false, true], v.fn || ': EXECUTE = service_role only')
  from (values ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = v.fn::regprocedure and a.grantee = 0), 0, v.fn || ': no PUBLIC grant')
  from (values ('public.last_inspection_at_detachment(uuid)'), ('public.last_inspection_at_planet_sports_detachment(uuid)'),
               ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);

select * from finish();
rollback;
