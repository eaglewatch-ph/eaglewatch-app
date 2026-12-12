-- Proof for the Detachment Inspection visit dates (migration 20261218100000_det_inspection_visit_dates), executed as the real session
-- roles (`set local role authenticated` + request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--
-- Under test, for BOTH sa_inspections_det and sa_inspections_planet_sports_det:
--   * CHECK det_visit_span_valid (every role): both dates NULL (undated) or a complete dated span of 1 min .. 12 h ending on
--     visit_date or the next day. Refused: 00:00 -> 23:59 over two dates, NULL time, 13 h, one-of-two dates (23514).
--   * the BEFORE INSERT OR UPDATE guard for a non-admin user session (the owner SA):
--       INSERT   visit_date in [today PHT - 7, today PHT] (23514) and no locked DMC (approved, or pending AND submitted; a draft or
--                denied DMC does not lock) for its period (42501); an undated insert is untouched; naming another SA hits RLS only
--       UPDATE   EVERY owner edit (remarks, detachment_id, a full-row PATCH ...) is refused past 7 days or in a locked period
--                (42501); the visit dates are frozen on a dated row and cannot be added; a relinked row (submitted_by = caller,
--                sa_id someone else's) gets the plain RLS refusal, no oracle
--   * the admin tier (super_admin) and service_role are exempt from the guard (the CHECK still binds them)
--   * inspected_at is generated (visit start for a dated row, submitted_at otherwise) and cannot be written
--   * #2327: the partial unique index uq_<table>_sa_visit_once (sa_id, detachment_id, visit_date, time_in, time_out) WHERE live AND dated refuses a
--     second live copy of one SA's visit; different SAs (joint visits), a trashed twin, other times, undated rows and NULL sites are untouched
--     (migration 20261225100100); the policies and the trigger function's ACL are unchanged
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(182);

-- ---- fixtures, created as the privileged connection (no JWT: the owner / visit guards treat it as trusted) ------------------
insert into auth.users (id, email, aud, role) values
  ('f1700000-0000-4000-8000-0000000000a1', 'pgtap-detvd-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f1700000-0000-4000-8000-0000000000a2', 'pgtap-detvd-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = 'f1700000-0000-4000-8000-0000000000a1';
-- profiles_elevated_implies_admin: super_admin must carry admin
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'f1700000-0000-4000-8000-0000000000a2';
-- a THIRD user, a second SA with her own employee record (E3): the cross-SA visit-index allow test files as her through RLS
insert into auth.users (id, email, aud, role) values ('f1700000-0000-4000-8000-0000000000a3', 'pgtap-detvd-sa2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = 'f1700000-0000-4000-8000-0000000000a3';
insert into public.employees (id, employee_type, user_id, linked_user_ids) values ('f1700000-0000-4000-8000-0000000000e3', 'sa', 'f1700000-0000-4000-8000-0000000000a3', '{}');
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('f1700000-0000-4000-8000-0000000000e1', 'sa', 'f1700000-0000-4000-8000-0000000000a1', '{}'),
  ('f1700000-0000-4000-8000-0000000000e2', 'sa', null, '{}');   -- E2: ANOTHER SA's record (not the caller's)
insert into public.detachments (id, name, area, city, start_date) values
  ('f1700000-0000-4000-8000-0000000000d1', 'pgTAP DET D1', 'NCR', 'Pgtap City', '2025-01-01'),
  ('f1700000-0000-4000-8000-0000000000d2', 'pgTAP DET D2', 'NCR', 'Pgtap City', '2025-01-01');

-- Four payroll periods around today (PHT), one DMC state each for E1 (day -7 belongs to no period):
--   P1 [-6,-5] approved (locked)   P2 [-4,-3] pending + submitted (locked)   P3 [-2,-1] denied (open)   P4 [0,+1] draft (open)
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day)
values ('f1700000-0000-4000-8000-0000000000b1', 9952, 1, 31, 1, 1);
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id)
select p.id, p.code, d.today + p.s, d.today + p.e, 'f1700000-0000-4000-8000-0000000000b1'
  from (select timezone('Asia/Manila', now())::date as today) d,
       (values ('f1700000-0000-4000-8000-0000000000c1'::uuid, 'DETVD-P1', -6, -5),
               ('f1700000-0000-4000-8000-0000000000c2'::uuid, 'DETVD-P2', -4, -3),
               ('f1700000-0000-4000-8000-0000000000c3'::uuid, 'DETVD-P3', -2, -1),
               ('f1700000-0000-4000-8000-0000000000c4'::uuid, 'DETVD-P4',  0,  1)) p(id, code, s, e);
insert into public.sa_payroll_dmcs (sa_id, payroll_period_id, review_status, submitted_at) values
  ('f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000c1', 'approved', now()),
  ('f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000c2', 'pending',  now()),
  ('f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000c3', 'denied',   now()),
  ('f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000c4', 'pending',  null),
  -- E2 (another SA): P2 submitted (locked), P4 draft (open) - the guard must not tell the two apart for the caller
  ('f1700000-0000-4000-8000-0000000000e2', 'f1700000-0000-4000-8000-0000000000c2', 'pending',  now()),
  ('f1700000-0000-4000-8000-0000000000e2', 'f1700000-0000-4000-8000-0000000000c4', 'pending',  null);

-- Seeded rows for the UPDATE arms, on both tables. DATED rows end 11:00 on the day offset shown and start 10:<row number> (10:00 for s18):
-- the visit index (#2327) makes same-SA rows at one site/date/times collide, so each fixture carries its own minute; sa = E1 unless noted.
--   s01 -1 open (remarks)      s02 -1 (change visit_date)   s03 -1 (change time_out)   s04 -1 (dated -> undated)
--   s05 UNDATED now (undated -> dated, and times editable)  s06 -8 EXPIRED (remarks)   s07 -7 boundary (remarks)
--   s08 -6 P1 APPROVED (remarks)   s09 -4 P2 SUBMITTED (remarks)   s10 -2 P3 DENIED (remarks)   s11 0 P4 DRAFT (remarks)
--   s12 UNDATED filed 8 d ago     s13 UNDATED filed 7 d ago      s14 UNDATED filed 6 d ago (P1 approved)
--   s15 -1 open (detachment_id)   s16 -8 expired (detachment_id) s17 -6 locked (detachment_id)  s18 -1 (full-row PATCH)
--   s19 -8 expired (admin)        s20 -6 locked (admin)          s21 -8 expired (service role soft delete)
--   s22 RELINKED, submitted_by = caller, sa = E2, -4 (E2's P2 is submitted)   s23 RELINKED, sa = E2, 0 (E2's P4 is a draft)
--   s24 -1 (admin changes time_out)  s25 UNDATED now (admin adds dates)
do $seed$
declare
  t text;
  d date := timezone('Asia/Manila', now())::date;
  r record;
begin
  foreach t in array array['sa_inspections_det', 'sa_inspections_planet_sports_det'] loop
    for r in select * from (values
        ('01', 'a1', 'e1', -1), ('02', 'a1', 'e1', -1), ('03', 'a1', 'e1', -1), ('04', 'a1', 'e1', -1),
        ('06', 'a1', 'e1', -8), ('07', 'a1', 'e1', -7), ('08', 'a1', 'e1', -6), ('09', 'a1', 'e1', -4),
        ('10', 'a1', 'e1', -2), ('11', 'a1', 'e1', 0),
        ('15', 'a1', 'e1', -1), ('16', 'a1', 'e1', -8), ('17', 'a1', 'e1', -6), ('18', 'a1', 'e1', -1),
        ('19', 'a1', 'e1', -8), ('20', 'a1', 'e1', -6), ('21', 'a1', 'e1', -8),
        ('22', 'a1', 'e2', -4), ('23', 'a1', 'e2', 0), ('24', 'a1', 'e1', -1)) v(n, u, e, off) loop
      execute format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out)
        values (%L, %L, %L, 'f1700000-0000-4000-8000-0000000000d1', %L, %L, %L, '11:00') $q$, t,
        'f1700000-0000-4000-8000-0000000001' || r.n, 'f1700000-0000-4000-8000-0000000000' || r.u, 'f1700000-0000-4000-8000-0000000000' || r.e,
        d + r.off, d + r.off, case when r.n = '18' then '10:00' else '10:' || lpad(r.n, 2, '0') end);
    end loop;
    -- undated rows; time_in / time_out as filed, submitted_at backdated by the privileged connection
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, time_in, time_out, submitted_at) values
      ('f1700000-0000-4000-8000-000000000105', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', '10:00', '11:00', now()),
      ('f1700000-0000-4000-8000-000000000112', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', '10:00', '11:00', now() - interval '8 days'),
      ('f1700000-0000-4000-8000-000000000113', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', '10:00', '11:00', now() - interval '7 days'),
      ('f1700000-0000-4000-8000-000000000114', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', '10:00', '11:00', now() - interval '6 days'),
      ('f1700000-0000-4000-8000-000000000125', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', '10:00', '11:00', now()) $q$, t);
  end loop;
end $seed$;

-- Row count by id, read as the privileged connection (call it only after `reset role`).
create function pg_temp.cnt(p_tbl text, p_id uuid) returns int language plpgsql as $f$
declare n int;
begin
  execute format('select count(*)::int from public.%I where id = %L', p_tbl, p_id) into n;
  return n;
end $f$;

-- ===== catalog =============================================================================================================
select is((select tgenabled::text from pg_trigger where tgrelid = ('public.' || v.tbl)::regclass and tgname = 'trg_' || v.tbl || '_visit_dates_guard'),
          'O', v.tbl || ' visit-dates guard exists and is enabled')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is((select count(*)::int from pg_constraint where conrelid = ('public.' || v.tbl)::regclass and conname = 'det_visit_span_valid' and contype = 'c'),
          1, v.tbl || ' has the det_visit_span_valid CHECK')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is((select count(*)::int from pg_indexes where schemaname = 'public' and tablename = v.tbl
             and indexname in ('idx_' || v.tbl || '_sa_visit_date', 'idx_' || v.tbl || '_inspected_at')),
          2, v.tbl || ' has the (sa_id, visit_date) and (inspected_at) indexes')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- joint visits are normal: the ONLY unique index on the visit leads with sa_id (never across SAs), on exactly the two det tables
select is((select count(*)::int from pg_indexes where schemaname = 'public' and tablename = v.tbl
             and indexdef ilike 'create unique%' and (indexdef ilike '%visit_date%' or indexdef ilike '%time_in%')),
          1, v.tbl || ' has exactly one unique index on the visit')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is((select regexp_replace(indexdef, '^.* USING btree ', '') from pg_indexes where schemaname = 'public' and tablename = v.tbl
             and indexname = 'uq_' || v.tbl || '_sa_visit_once'),
          '(sa_id, detachment_id, visit_date, time_in, time_out) WHERE ((deleted_at IS NULL) AND (visit_date IS NOT NULL))',
          v.tbl || ': uq_' || v.tbl || '_sa_visit_once has the exact key (sa_id first) and predicate')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- Catches: the inspection_time drop (20270101100000, #2422) being lost on replay (the column was never written; payroll keys on visit_date/time_in/time_out).
select is((select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = v.tbl and column_name = 'inspection_time'),
          0, v.tbl || ' no longer has the unused inspection_time column')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- policies unchanged: the four pre-migration policies, no more, no fewer
select is((select array_agg(policyname::text order by policyname::text) from pg_policies where schemaname = 'public' and tablename = v.tbl),
          array[v.tbl || ': admin update', v.tbl || ': owner update', v.tbl || ': read own or higher', v.tbl || ': sa insert'],
          v.tbl || ' keeps exactly its four existing policies')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select ok(not has_function_privilege('anon', 'public.det_inspection_visit_dates_guard()', 'execute')
          and not has_function_privilege('authenticated', 'public.det_inspection_visit_dates_guard()', 'execute')
          and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           where p.oid = 'public.det_inspection_visit_dates_guard()'::regprocedure and a.grantee = 0),
          'the guard function has no EXECUTE for PUBLIC, anon or authenticated');
select ok((select p.prosecdef and exists (select 1 from unnest(p.proconfig) cfg where cfg = 'search_path=""') from pg_proc p where p.oid = 'public.det_inspection_visit_dates_guard()'::regprocedure),
          'the guard function is SECURITY DEFINER with a pinned empty search_path');

-- ===== as the owner SA (a1, record E1): INSERTs ==============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1700000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- the CHECK: ids ...0201.. are refused
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000201', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '00:00', '23:59') $q$, v.tbl),
    '23514', null, v.tbl || ': 00:00 -> 23:59 over two dates (24 h) is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000202', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '10:00', null) $q$, v.tbl),
    '23514', null, v.tbl || ': a dated row with a NULL time out is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000203', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '08:00', '21:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a 13 h visit is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000204', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, null, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': visit_date without end_date is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000205', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            null, timezone('Asia/Manila', now())::date, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': end_date without visit_date is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000206', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '11:00', '10:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a same-day visit that ends before it starts is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- 24:00 is a valid Postgres time but would credit the NEXT day's period while the lock is checked on visit_date (a 60 min span on paper).
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000207', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '24:00', '01:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a 24:00 start (really the next day) is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000208', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '23:00', '24:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a 24:00 end is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- the guard window: ...0301..
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000301', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 8, timezone('Asia/Manila', now())::date - 8, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a visit dated 8 days ago is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000302', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date + 1, timezone('Asia/Manila', now())::date + 1, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a visit dated tomorrow is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000303', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 6, timezone('Asia/Manila', now())::date - 6, '10:00', '11:00') $q$, v.tbl),
    '42501', null, v.tbl || ': a visit in a period with an APPROVED DMC is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000304', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 4, timezone('Asia/Manila', now())::date - 4, '10:00', '11:00') $q$, v.tbl),
    '42501', null, v.tbl || ': a visit in a period with a SUBMITTED (pending) DMC is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- accepted: ...0401..
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000401', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '23:30', '00:30') $q$, v.tbl),
    v.tbl || ': a valid overnight visit 23:30 -> 00:30 (denied/draft DMC periods) is accepted')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000402', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 2, timezone('Asia/Manila', now())::date - 2, '09:00', '21:00') $q$, v.tbl),
    v.tbl || ': a 12 h visit in a DENIED-DMC period is accepted (denied does not lock)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000403', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', '10:00', '09:00') $q$, v.tbl),
    v.tbl || ': an undated insert (no dates, times as posted) is accepted')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000404', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 7, timezone('Asia/Manila', now())::date - 7, '10:00', '11:00') $q$, v.tbl),
    v.tbl || ': a visit dated exactly 7 days ago (no DMC period) is accepted')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000405', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '10:00', '11:00') $q$, v.tbl),
    v.tbl || ': a visit dated today (draft DMC) is accepted')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- an insert naming ANOTHER SA's record is refused by RLS whatever that SA's DMC state is (ids ...0701/0702). The BEFORE ROW guard fires
-- before RLS WITH CHECK, so it must not run the DMC lookup for a non-owner. enforce_inspection_owner_columns (trg_*_owner_column_guard)
-- also refuses a foreign sa_id and sorts BEFORE this guard, which would mask it; it is switched off (rolled back with the test) so the
-- visit-dates guard is exercised on its own and RLS is the refusing layer.
reset role;
alter table public.sa_inspections_det disable trigger trg_sa_inspections_det_owner_column_guard;
alter table public.sa_inspections_planet_sports_det disable trigger trg_sa_inspections_planet_sports_det_owner_column_guard;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1700000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000701', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e2',
            timezone('Asia/Manila', now())::date - 4, timezone('Asia/Manila', now())::date - 4, '10:00', '11:00') $q$, v.tbl),
    '42501', format('new row violates row-level security policy for table "%s"', v.tbl),
    v.tbl || ': a dated visit naming ANOTHER SA whose DMC is SUBMITTED gets the plain RLS refusal (no DMC oracle)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000702', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e2',
            timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '10:00', '11:00') $q$, v.tbl),
    '42501', format('new row violates row-level security policy for table "%s"', v.tbl),
    v.tbl || ': a dated visit naming ANOTHER SA whose DMC is a DRAFT gets the same RLS refusal')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
reset role;
alter table public.sa_inspections_det enable trigger trg_sa_inspections_det_owner_column_guard;
alter table public.sa_inspections_planet_sports_det enable trigger trg_sa_inspections_planet_sports_det_owner_column_guard;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1700000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- ===== as the owner SA: UPDATEs, EVERY column is gated by the window and the lock =============================================
-- (a) EXPIRED: a dated row 8 days back and an undated row filed 8 days ago -> refused; the same at 7 days -> passes
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000106' $q$, v.tbl),
    '42501', 'This inspection is more than 7 days old. Ask an admin to change it.', v.tbl || ': remarks on a DATED row 8 days back is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000112' $q$, v.tbl),
    '42501', 'This inspection is more than 7 days old. Ask an admin to change it.', v.tbl || ': remarks on an UNDATED row filed 8 days ago is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000107' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': remarks on a DATED row exactly 7 days back passes (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000113' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': remarks on an UNDATED row filed exactly 7 days ago passes (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- (b) LOCKED: approved / submitted refuse, denied / draft pass
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000108' $q$, v.tbl),
    '42501', 'This inspection is in a payroll period that is already submitted or approved. Ask an admin to change it.',
    v.tbl || ': remarks on a row in an APPROVED-DMC period is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000109' $q$, v.tbl),
    '42501', 'This inspection is in a payroll period that is already submitted or approved. Ask an admin to change it.',
    v.tbl || ': remarks on a row in a SUBMITTED-DMC period is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000114' $q$, v.tbl),
    '42501', 'This inspection is in a payroll period that is already submitted or approved. Ask an admin to change it.',
    v.tbl || ': remarks on an UNDATED row filed in an APPROVED-DMC period is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000110' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': remarks on a row in a DENIED-DMC period passes (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000111' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': remarks on a row in a DRAFT-DMC period passes (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- (c) detachment_id is gated like everything else
select throws_ok(format($q$ update public.%I set detachment_id = 'f1700000-0000-4000-8000-0000000000d2' where id = 'f1700000-0000-4000-8000-000000000116' $q$, v.tbl),
    '42501', null, v.tbl || ': changing detachment_id on an EXPIRED row is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set detachment_id = 'f1700000-0000-4000-8000-0000000000d2' where id = 'f1700000-0000-4000-8000-000000000117' $q$, v.tbl),
    '42501', null, v.tbl || ': changing detachment_id on a LOCKED-period row is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set detachment_id = 'f1700000-0000-4000-8000-0000000000d2' where id = 'f1700000-0000-4000-8000-000000000115' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': changing detachment_id on a recent open row passes (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- (d) a direct PostgREST-style full-row PATCH re-sending unchanged values on an expired row is refused; on an open row it passes
select throws_ok(format($q$ update public.%I set visit_date = visit_date, end_date = end_date, time_in = time_in, time_out = time_out, remarks = 'y'
    where id = 'f1700000-0000-4000-8000-000000000119' $q$, v.tbl),
    '42501', null, v.tbl || ': a full-row PATCH on an expired row is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set visit_date = visit_date, end_date = end_date, time_in = '10:00', time_out = '11:00', remarks = 'y'
    where id = 'f1700000-0000-4000-8000-000000000118' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': a full-row PATCH re-sending the unchanged dates and times passes on an open row (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- (e) frozen columns on a recent open row
select throws_ok(format($q$ update public.%I set visit_date = timezone('Asia/Manila', now())::date - 2, end_date = timezone('Asia/Manila', now())::date - 2
    where id = 'f1700000-0000-4000-8000-000000000102' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot move the dates of a dated row')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set time_out = '11:30' where id = 'f1700000-0000-4000-8000-000000000103' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot change time_out on a dated row')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set visit_date = null, end_date = null where id = 'f1700000-0000-4000-8000-000000000104' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot turn a dated row back into an undated one')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set visit_date = timezone('Asia/Manila', now())::date, end_date = timezone('Asia/Manila', now())::date
    where id = 'f1700000-0000-4000-8000-000000000105' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot give an undated row its dates')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set time_in = '08:00', time_out = '09:00' where id = 'f1700000-0000-4000-8000-000000000105' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the SA still corrects the times of a recent UNDATED row (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set cellphone_policy_ok = true where id = 'f1700000-0000-4000-8000-000000000101' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': a checklist flag on a recent open dated row passes (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- (f) RELINKED row: submitted_by = caller, sa_id = E2. The guard treats the caller as a non-owner (RETURN NEW, no lock lookup), so the
--     refusal is the UPDATE policy's WITH CHECK for BOTH a submitted-DMC period (s22, E2's P2) and a draft one (s23, E2's P4): no oracle.
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000122' $q$, v.tbl),
    '42501', format('new row violates row-level security policy for table "%s"', v.tbl),
    v.tbl || ': a relinked row in a SUBMITTED-DMC period gets the plain RLS refusal')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set remarks = 'x' where id = 'f1700000-0000-4000-8000-000000000123' $q$, v.tbl),
    '42501', format('new row violates row-level security policy for table "%s"', v.tbl),
    v.tbl || ': a relinked row in a DRAFT-DMC period gets the same plain RLS refusal')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- ===== as the admin tier (super_admin): exempt from the window, the lock and the frozen dates ================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1700000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq(format($q$ with u as (update public.%I set remarks = 'admin' where id = 'f1700000-0000-4000-8000-000000000119' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the admin tier edits an EXPIRED row (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set remarks = 'admin' where id = 'f1700000-0000-4000-8000-000000000120' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the admin tier edits a row in a LOCKED period (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set time_out = '11:45' where id = 'f1700000-0000-4000-8000-000000000124' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the admin tier changes time_out on a dated row (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set visit_date = timezone('Asia/Manila', now())::date - 1, end_date = timezone('Asia/Manila', now())::date - 1
    where id = 'f1700000-0000-4000-8000-000000000125' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the admin tier gives an undated row its dates (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000501', 'f1700000-0000-4000-8000-0000000000a2', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 4, timezone('Asia/Manila', now())::date - 4, '10:00', '11:00') $q$, v.tbl),
    v.tbl || ': the admin tier records a visit in a locked period (no window / lock for admins)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ update public.%I set time_out = '23:30' where id = 'f1700000-0000-4000-8000-000000000124' $q$, v.tbl),
    '23514', null, v.tbl || ': even the admin tier cannot break the span CHECK (13 h)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- ===== as service_role =====================================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(format($q$ with u as (update public.%I set deleted_at = now() where id = 'f1700000-0000-4000-8000-000000000121' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': service role soft-deletes an expired row (1 row)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000601', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 20, timezone('Asia/Manila', now())::date - 20, '10:00', '11:00') $q$, v.tbl),
    v.tbl || ': service role inserts a visit dated 20 days ago')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
    values ('f1700000-0000-4000-8000-000000000602', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '00:00', '23:59') $q$, v.tbl),
    '23514', null, v.tbl || ': the span CHECK binds the service role too')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- ===== privileged: inspected_at, joint visits, read-backs ====================================================================
reset role;
select is((select inspected_at from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000101'),
          (select (visit_date + time_in) at time zone 'Asia/Manila' from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000101'),
          'sa_inspections_det: inspected_at of a dated row = visit_date + time_in read as Manila time');
select is((select inspected_at from public.sa_inspections_planet_sports_det where id = 'f1700000-0000-4000-8000-000000000101'),
          (select (visit_date + time_in) at time zone 'Asia/Manila' from public.sa_inspections_planet_sports_det where id = 'f1700000-0000-4000-8000-000000000101'),
          'sa_inspections_planet_sports_det: inspected_at of a dated row = visit_date + time_in read as Manila time');
select is((select inspected_at from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000112'),
          (select submitted_at from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000112'),
          'sa_inspections_det: inspected_at of an undated row = submitted_at');
select is((select inspected_at from public.sa_inspections_planet_sports_det where id = 'f1700000-0000-4000-8000-000000000112'),
          (select submitted_at from public.sa_inspections_planet_sports_det where id = 'f1700000-0000-4000-8000-000000000112'),
          'sa_inspections_planet_sports_det: inspected_at of an undated row = submitted_at');
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, inspected_at)
    values ('f1700000-0000-4000-8000-000000000801', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', now()) $q$, v.tbl),
    '428C9', null, v.tbl || ': an INSERT naming the generated inspected_at is refused')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

-- ===== #2327 visit index uq_<t>_sa_visit_once: deny + allow ==============================================================================
-- Deny (privileged connection; the index binds every writer): the same SA, site, date and times twice, DISTINCT ids (a reused id would pass on
-- HEAD through the primary key). Catches: a double-tap / replay filing a second live copy of one visit.
reset role;
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values ('f1700000-0000-4000-8000-00000000b001', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:30') $q$, v.tbl),
    v.tbl || ': the first copy of a visit lands') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select throws_like(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values ('f1700000-0000-4000-8000-00000000b002', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:30') $q$, v.tbl),
    '%_sa_visit_once%', v.tbl || ': the same SA, site, date and times a second time is refused by the visit index') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- Allow arms (each names what an over-broad index would break)
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values ('f1700000-0000-4000-8000-00000000b003', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:45') $q$, v.tbl),
    v.tbl || ': the same SA and site at the same date and start with a different time_out is a different visit') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
do $r$ declare t text; begin
  foreach t in array array['sa_inspections_det', 'sa_inspections_planet_sports_det'] loop
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values ('f1700000-0000-4000-8000-00000000b004', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', timezone('Asia/Manila', now())::date - 22, timezone('Asia/Manila', now())::date - 22, '09:00', '09:30') $q$, t);
    execute format($q$ update public.%I set deleted_at = now() where id = 'f1700000-0000-4000-8000-00000000b004' $q$, t);
  end loop;
end $r$;
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values ('f1700000-0000-4000-8000-00000000b005', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', timezone('Asia/Manila', now())::date - 22, timezone('Asia/Manila', now())::date - 22, '09:00', '09:30') $q$, v.tbl),
    v.tbl || ': a visit re-filed after its twin was trashed lands (trashed rows are outside the index)') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, time_in, time_out) values
    ('f1700000-0000-4000-8000-00000000b006', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', '09:00', '09:30'), ('f1700000-0000-4000-8000-00000000b007', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d1', '09:00', '09:30') $q$, v.tbl),
    v.tbl || ': two UNDATED rows with the same SA, site and times both land') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values ('f1700000-0000-4000-8000-00000000b008', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', null, timezone('Asia/Manila', now())::date - 23, timezone('Asia/Manila', now())::date - 23, '09:00', '09:30'), ('f1700000-0000-4000-8000-00000000b009', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', null, timezone('Asia/Manila', now())::date - 23, timezone('Asia/Manila', now())::date - 23, '09:00', '09:30') $q$, v.tbl),
    v.tbl || ': two rows with a NULL detachment never collapse (NULLs are distinct)') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
-- Cross-SA (joint visit) through RLS, each SA as her own authenticated owner on an open PHT date (today, a draft/no-DMC period)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1700000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values
    ('f1700000-0000-4000-8000-00000000b011', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d2', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '12:00', '13:00') $q$, v.tbl),
    v.tbl || ': SA 1 files a joint visit as her own owner') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select set_config('request.jwt.claims', '{"sub":"f1700000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values
    ('f1700000-0000-4000-8000-00000000b012', 'f1700000-0000-4000-8000-0000000000a3', 'f1700000-0000-4000-8000-0000000000e3', 'f1700000-0000-4000-8000-0000000000d2', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '12:00', '13:00') $q$, v.tbl),
    v.tbl || ': SA 2 files the identical visit as her own owner (no cross-SA dedupe)') from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
reset role;
-- back to the trusted (no user JWT) claims the privileged read-backs below rely on
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- joint visit: two different SAs, same detachment, same date and minutes: both rows are accepted (no cross-SA uniqueness)
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, detachment_id, visit_date, end_date, time_in, time_out) values
    ('f1700000-0000-4000-8000-000000000901', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1', 'f1700000-0000-4000-8000-0000000000d2',
     timezone('Asia/Manila', now())::date - 20, timezone('Asia/Manila', now())::date - 20, '09:00', '10:00'),
    ('f1700000-0000-4000-8000-000000000902', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e2', 'f1700000-0000-4000-8000-0000000000d2',
     timezone('Asia/Manila', now())::date - 20, timezone('Asia/Manila', now())::date - 20, '09:00', '10:00') $q$, v.tbl),
    v.tbl || ': two SAs filing the same detachment visit minutes apart both land')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);

select is((select sum(pg_temp.cnt(v.tbl, i.id))::int
             from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl),
                  (values ('f1700000-0000-4000-8000-000000000401'::uuid), ('f1700000-0000-4000-8000-000000000402'::uuid),
                          ('f1700000-0000-4000-8000-000000000403'::uuid), ('f1700000-0000-4000-8000-000000000404'::uuid),
                          ('f1700000-0000-4000-8000-000000000405'::uuid), ('f1700000-0000-4000-8000-000000000501'::uuid),
                          ('f1700000-0000-4000-8000-000000000601'::uuid)) i(id)),
          14, 'the seven accepted inserts landed on both tables');
select is((select sum(pg_temp.cnt(v.tbl, i.id))::int
             from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl),
                  (values ('f1700000-0000-4000-8000-000000000201'::uuid), ('f1700000-0000-4000-8000-000000000202'::uuid),
                          ('f1700000-0000-4000-8000-000000000203'::uuid), ('f1700000-0000-4000-8000-000000000204'::uuid),
                          ('f1700000-0000-4000-8000-000000000205'::uuid), ('f1700000-0000-4000-8000-000000000206'::uuid),
                          ('f1700000-0000-4000-8000-000000000301'::uuid), ('f1700000-0000-4000-8000-000000000302'::uuid),
                          ('f1700000-0000-4000-8000-000000000303'::uuid), ('f1700000-0000-4000-8000-000000000304'::uuid),
                          ('f1700000-0000-4000-8000-000000000701'::uuid), ('f1700000-0000-4000-8000-000000000702'::uuid),
                          ('f1700000-0000-4000-8000-000000000602'::uuid), ('f1700000-0000-4000-8000-000000000801'::uuid)) i(id)),
          0, 'none of the refused inserts landed');
select is((select count(*)::int from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000103' and time_out = '11:00'),
          1, 'the refused SA edit left the dated row (s03) untouched');
select is((select count(*)::int from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000106' and remarks is null),
          1, 'the refused SA edit left the expired row (s06) untouched');
select is((select count(*)::int from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000108' and remarks is null),
          1, 'the refused SA edit left the locked-period row (s08) untouched');
select is((select count(*)::int from public.sa_inspections_det where id = 'f1700000-0000-4000-8000-000000000121' and deleted_at is not null),
          1, 'the service-role soft delete of the expired row landed');

-- the dated-INSERT and owner-UPDATE lock lookups run under the SAME per-SA advisory lock as submit_sa_payroll_dmc (the two-session proof
-- is scripts/sql-arms/20261218100000-det-inspection-visit-dates-lock.mjs; this pins the calls so a rewrite cannot drop them).
select is((select (length(p.prosrc) - length(replace(p.prosrc, 'pg_advisory_xact_lock(hashtext(''sa_payroll_sa:'' || ', ''))) / length('pg_advisory_xact_lock(hashtext(''sa_payroll_sa:'' || ')
             from pg_proc p where p.oid = 'public.det_inspection_visit_dates_guard()'::regprocedure),
          2, 'the guard takes the per-SA payroll advisory lock before reading the DMC, on both the INSERT and the UPDATE branch');

-- ===== trash_own_sa_inspections_guarded (R1-B2): an SA's own Trash is refused for a settled credited day and moves rows otherwise ======
-- Production failure caught: the Trash read the settled windows and then did a plain service-role UPDATE (the guard exempts service_role),
-- so an SA could Trash an inspection a submitted payroll was built from. Run as the privileged connection (no JWT; the function is
-- SECURITY DEFINER) - the deny side is the privilege checks below.
reset role;
-- legacy SP rows (no visit_date), E1's, filed just after midnight PHT. A: filed day 0 00:20, 60 min -> START day -1 (P3, submitted)
-- although the filing day 0 is P4 (open). B: filed day -6 00:20, time spent missing (60) -> START day -7 (no period) although the filing
-- day -6 is P1 (approved). C: filed day -6 00:20, 10 min -> START day -6 (P1, approved).
insert into public.sa_inspections_sp (id, submitted_by, sa_id, submitted_at, time_spent_mins) values
  ('f1700000-0000-4000-8000-000000000a01', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
   timezone('Asia/Manila', now())::date::timestamp at time zone 'Asia/Manila' + interval '20 minutes', 60),
  ('f1700000-0000-4000-8000-000000000a02', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
   (timezone('Asia/Manila', now())::date - 6)::timestamp at time zone 'Asia/Manila' + interval '20 minutes', null),
  ('f1700000-0000-4000-8000-000000000a03', 'f1700000-0000-4000-8000-0000000000a1', 'f1700000-0000-4000-8000-0000000000e1',
   (timezone('Asia/Manila', now())::date - 6)::timestamp at time zone 'Asia/Manila' + interval '20 minutes', 10);
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id, submitted_at, time_spent_mins)
select id, submitted_by, sa_id, submitted_at, time_spent_mins from public.sa_inspections_sp where id::text like 'f1700000-0000-4000-8000-000000000a0%';

create function pg_temp.live(p_tbl text, p_id uuid) returns boolean language plpgsql as $f$
declare n int;
begin
  execute format('select count(*)::int from public.%I where id = %L and deleted_at is null', p_tbl, p_id) into n;
  return n = 1;
end $f$;
create function pg_temp.trash(p_actor uuid, p_tbl text, p_ids uuid[]) returns text language sql as $f$
  select r->>'status' || ':' || coalesce(r->>'count', (r->'periods')::text)
    from (select public.trash_own_sa_inspections_guarded(p_actor, p_tbl, p_ids) r) x
$f$;

-- det tables
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a1', v.tbl, array['f1700000-0000-4000-8000-000000000109'::uuid]),
          'submitted_window:["DETVD-P2"]', v.tbl || ': a dated visit inside a submitted period is refused, naming the period')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select ok(pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000109'), v.tbl || ': the refused row is still live')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a1', v.tbl, array['f1700000-0000-4000-8000-000000000111'::uuid, 'f1700000-0000-4000-8000-000000000109'::uuid]),
          'submitted_window:["DETVD-P2"]', v.tbl || ': one settled row in a batch refuses the whole batch')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select ok(pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000111'), v.tbl || ': the open-period row of the refused batch is still live')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a2', v.tbl, array['f1700000-0000-4000-8000-000000000101'::uuid]),
          'trashed:0', v.tbl || ': another user''s row is never moved (own rows only)')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select ok(pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000101'), v.tbl || ': the other user''s row is still live')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a1', v.tbl, array['f1700000-0000-4000-8000-000000000111'::uuid, 'f1700000-0000-4000-8000-000000000105'::uuid]),
          'trashed:2', v.tbl || ': an open-period dated visit and an undated row (exempt) are moved to Trash')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select ok(not pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000111') and not pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000105'),
          v.tbl || ': both rows now carry deleted_at')
  from (values ('sa_inspections_det'), ('sa_inspections_planet_sports_det')) v(tbl);
select is((select count(*)::int from public.sa_inspections_det where id in ('f1700000-0000-4000-8000-000000000111', 'f1700000-0000-4000-8000-000000000105') and deleted_by = 'f1700000-0000-4000-8000-0000000000a1'),
          2, 'deleted_by is the actor');

-- SP tables: a legacy row is keyed on its START (filed minus time spent, 60 when missing), as the ledger credits it
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a1', v.tbl, array['f1700000-0000-4000-8000-000000000a01'::uuid]),
          'submitted_window:["DETVD-P3"]', v.tbl || ': a legacy row filed in an open period but STARTED in a submitted one is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a1', v.tbl, array['f1700000-0000-4000-8000-000000000a03'::uuid]),
          'submitted_window:["DETVD-P1"]', v.tbl || ': a legacy row with 10 min spent still starts in the approved period: refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select ok(pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000a01') and pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000a03'),
          v.tbl || ': the refused legacy rows are still live')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select is(pg_temp.trash('f1700000-0000-4000-8000-0000000000a1', v.tbl, array['f1700000-0000-4000-8000-000000000a02'::uuid]),
          'trashed:1', v.tbl || ': a legacy row filed in a settled period but STARTED before any period (60 min fallback) is moved')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select ok(not pg_temp.live(v.tbl, 'f1700000-0000-4000-8000-000000000a02'), v.tbl || ': that legacy row now carries deleted_at')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- input and privileges
select throws_ok($q$ select public.trash_own_sa_inspections_guarded('f1700000-0000-4000-8000-0000000000a1', 'sa_soundoffs', array['f1700000-0000-4000-8000-000000000109'::uuid]) $q$,
                 '22023', null, 'a table outside the four inspection tables is refused');
select throws_ok($q$ select public.trash_own_sa_inspections_guarded('f1700000-0000-4000-8000-0000000000a1', 'sa_inspections_det', array[]::uuid[]) $q$,
                 '22023', null, 'an empty id list is refused');
select ok(has_function_privilege('service_role', 'public.trash_own_sa_inspections_guarded(uuid, text, uuid[])', 'execute'), 'service_role can execute the guarded inspection Trash');
select ok(not has_function_privilege('authenticated', 'public.trash_own_sa_inspections_guarded(uuid, text, uuid[])', 'execute'), 'authenticated cannot execute it');
select ok(not has_function_privilege('anon', 'public.trash_own_sa_inspections_guarded(uuid, text, uuid[])', 'execute'), 'anon cannot execute it');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.trash_own_sa_inspections_guarded(uuid, text, uuid[])'::regprocedure and a.grantee = 0),
          'PUBLIC has no EXECUTE on it');
select is((select p.prosecdef and exists (select 1 from unnest(p.proconfig) cfg where cfg = 'search_path=""') from pg_proc p where p.oid = 'public.trash_own_sa_inspections_guarded(uuid, text, uuid[])'::regprocedure),
          true, 'it is SECURITY DEFINER with a pinned empty search_path');
-- the per-SA payroll advisory lock is taken before the settled-period read (the two-session proof of the same lock key is the det guard's
-- sql-arms script; this pins the call so a rewrite cannot drop it)
select is((select position('pg_advisory_xact_lock(hashtext(''sa_payroll_sa:'' || v_sa::text))' in p.prosrc) > 0
                  and position('pg_advisory_xact_lock' in p.prosrc) < position('sa_payroll_dmcs' in p.prosrc)
             from pg_proc p where p.oid = 'public.trash_own_sa_inspections_guarded(uuid, text, uuid[])'::regprocedure),
          true, 'it takes the per-SA payroll advisory lock before it reads the DMCs');

select * from finish();
rollback;
