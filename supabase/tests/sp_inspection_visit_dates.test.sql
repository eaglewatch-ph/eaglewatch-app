-- Proof for the SP inspection visit dates (migration 20261104120000_sp_inspection_visit_dates), executed as the real session roles
-- (`set local role authenticated` + request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--
-- Under test, for BOTH sa_inspections_sp and sa_inspections_planet_sports_sp:
--   * CHECK sp_visit_span_valid (applies to every role): both dates NULL (legacy) or a complete dated span of 1 min .. 12 h that
--     ends on visit_date or the next day. Refused: 00:00 -> 23:59 over two dates, NULL time, 13 h, one-of-two dates, a 24:00 start or
--     end on a dated OR undated row (23514, #2332; migration 20261225100100).
--   * the BEFORE INSERT OR UPDATE guard for a non-admin user session (the owner SA):
--       INSERT   dated visit_date must be in [today PHT - 7, today PHT] (23514) and its payroll period must not hold a locked DMC
--                (approved, or pending AND submitted; a draft or denied DMC does not lock) (42501); a legacy insert is untouched
--       UPDATE   legacy <-> dated is refused both ways; on a dated row visit_date / end_date / start_time / end_time may not change
--                (owner decision D1) while ratings etc. may, and a full-row PATCH re-sending unchanged values passes
--   * the admin tier (super_admin) and service_role are exempt from the guard (the CHECK still binds service_role)
--   * the dated-needs-store rules (20270101100000, kept by the store-client trigger of 20270102100100): an authenticated SA may not file a
--     dated row with no store, clear a dated row's store or date a store-less row; the FK's ON DELETE SET NULL cascade is exempt
--   * the store-client trigger (20270102100100, replaces 20270101100000's trigger + function): an authenticated SA, admin included, may file /
--     re-point only this table's client's single_post store; an update that keeps a store later moved to another client still passes;
--     service_role is trusted; the client is the earliest row of its name by (created_at, id); the Part A objects are gone
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(162);

-- ---- fixtures, created as the privileged connection (no JWT: the owner / visit guards treat it as trusted) ------------------
insert into auth.users (id, email, aud, role) values
  ('f1500000-0000-4000-8000-0000000000a1', 'pgtap-spvd-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f1500000-0000-4000-8000-0000000000a2', 'pgtap-spvd-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = 'f1500000-0000-4000-8000-0000000000a1';
-- a THIRD user, a second SA with her own employee record (E3) and two stores, for the #2429 visit-index arms
insert into auth.users (id, email, aud, role) values ('f1500000-0000-4000-8000-0000000000a3', 'pgtap-spvd-sa2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = 'f1500000-0000-4000-8000-0000000000a3';
-- Each table gets two stores of its own client (d1/d2 McDonalds, d7/d8 Planet Sports), picked per table with pg_temp.st(tbl, n).
insert into public.clients (id, name) values
  ('f1500000-0000-4000-8000-0000000000f1', 'McDonalds'), ('f1500000-0000-4000-8000-0000000000f2', 'Planet Sports');
insert into public.detachments (id, name, area, city, start_date, client_id, status) values
  ('f1500000-0000-4000-8000-0000000000d1', 'pgTAP SPVD D1', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000d2', 'pgTAP SPVD D2', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000d7', 'pgTAP SPVD D7', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000d8', 'pgTAP SPVD D8', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'single_post');
create function pg_temp.st(p_tbl text, p_n int) returns uuid language sql immutable as $f$
  select (case when p_tbl = 'sa_inspections_sp'
               then array['f1500000-0000-4000-8000-0000000000d1', 'f1500000-0000-4000-8000-0000000000d2']
               else array['f1500000-0000-4000-8000-0000000000d7', 'f1500000-0000-4000-8000-0000000000d8'] end)[p_n]::uuid
$f$;
grant execute on function pg_temp.st(text, int) to public;
-- profiles_elevated_implies_admin: super_admin must carry admin
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'f1500000-0000-4000-8000-0000000000a2';
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('f1500000-0000-4000-8000-0000000000e1', 'sa', 'f1500000-0000-4000-8000-0000000000a1', '{}'),
  ('f1500000-0000-4000-8000-0000000000e2', 'sa', null, '{}'),   -- E2: ANOTHER SA's record (not the caller's), for the foreign-sa_id arms
  ('f1500000-0000-4000-8000-0000000000e3', 'sa', 'f1500000-0000-4000-8000-0000000000a3', '{}');

-- Four payroll periods around today (PHT), one DMC state each for E1:
--   P1 [-7,-6] approved (locked)   P2 [-5,-4] pending + submitted (locked)   P3 [-3,-2] denied (open)   P4 [-1,+1] draft (open)
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day)
values ('f1500000-0000-4000-8000-0000000000b1', 9951, 1, 31, 1, 1);
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id)
select p.id, p.code, d.today + p.s, d.today + p.e, 'f1500000-0000-4000-8000-0000000000b1'
  from (select timezone('Asia/Manila', now())::date as today) d,
       (values ('f1500000-0000-4000-8000-0000000000c1'::uuid, 'SPVD-P1', -7, -6),
               ('f1500000-0000-4000-8000-0000000000c2'::uuid, 'SPVD-P2', -5, -4),
               ('f1500000-0000-4000-8000-0000000000c3'::uuid, 'SPVD-P3', -3, -2),
               ('f1500000-0000-4000-8000-0000000000c4'::uuid, 'SPVD-P4', -1, 1)) p(id, code, s, e);
insert into public.sa_payroll_dmcs (sa_id, payroll_period_id, review_status, submitted_at) values
  ('f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000c1', 'approved', now()),
  ('f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000c2', 'pending',  now()),
  ('f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000c3', 'denied',   now()),
  ('f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000c4', 'pending',  null),
  -- E2 (another SA): P2 submitted (locked), P4 draft (open) - the guard must not tell the two apart for the caller (R2-F1)
  ('f1500000-0000-4000-8000-0000000000e2', 'f1500000-0000-4000-8000-0000000000c2', 'pending',  now()),
  ('f1500000-0000-4000-8000-0000000000e2', 'f1500000-0000-4000-8000-0000000000c4', 'pending',  null);

-- Seeded rows for the UPDATE arms, on both tables (ids end in L1.. legacy, D1.. dated):
--   L1 legacy (SA legacy->dated)  L2 legacy (admin legacy->dated)  L3 legacy (service role legacy->dated)
--   D1 dated (SA dated->legacy)   D2 dated (SA end_time)  D3 dated (SA rating + no-op PATCH)  D4 dated (admin end_time)
do $seed$
declare t text;
begin
  foreach t in array array['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] loop
    -- L1/L2 carry a store: an authenticated caller may not date a store-less row (R4-B1), and these arms test the visit-dates
    -- guard / admin path, not that rule. L3 stays store-less: the service role is trusted by the store trigger.
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, store_id) values
      ('f1500000-0000-4000-8000-0000000001a1', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L),
      ('f1500000-0000-4000-8000-0000000001a2', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L),
      ('f1500000-0000-4000-8000-0000000001a3', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', null) $q$,
      t, pg_temp.st(t, 1), pg_temp.st(t, 2));
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, visit_date, end_date, start_time, end_time)
      select v.id::uuid, 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1',
             timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '10:00', '11:00'
        from (values ('f1500000-0000-4000-8000-0000000001d1'), ('f1500000-0000-4000-8000-0000000001d2'),
                     ('f1500000-0000-4000-8000-0000000001d3'), ('f1500000-0000-4000-8000-0000000001d4')) v(id) $q$, t);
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
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select is((select count(*)::int from pg_constraint where conrelid = ('public.' || v.tbl)::regclass and conname = 'sp_visit_span_valid' and contype = 'c'),
          1, v.tbl || ' has the sp_visit_span_valid CHECK')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- ===== as the owner SA (a1, record E1): INSERTs ==============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- the CHECK: ids ...02xx are refused
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000201', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '00:00', '23:59') $q$, v.tbl),
    '23514', null, v.tbl || ': 00:00 -> 23:59 over two dates (24 h) is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000202', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '10:00', null) $q$, v.tbl),
    '23514', null, v.tbl || ': a dated row with a NULL end time is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000203', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '08:00', '21:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a 13 h visit is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000204', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, null, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': visit_date without end_date is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000205', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            null, timezone('Asia/Manila', now())::date, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': end_date without visit_date is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000206', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '11:00', '10:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a same-day visit that ends before it starts is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- 24:00 is a valid Postgres time that reads as the NEXT day's midnight (#2332). The legacy (both dates NULL) arm has no time bounds, so an undated
-- row could carry it, and a dated 23:00 -> 24:00 (end on visit_date) or overnight 24:00 -> 01:00 span reads as a plain 60 min. Each input below is
-- ACCEPTED by the pre-#2332 CHECK (a next-day 24:00 end would already break the 12 h cap), so these only fail once the bounds exist.
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000209', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '23:00', '24:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a dated 23:00 -> 24:00 end (same day) is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000210', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '24:00', '01:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a dated overnight 24:00 -> 01:00 start is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000211', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            null, null, '24:00', '10:00') $q$, v.tbl),
    '23514', null, v.tbl || ': an undated row with a 24:00 start is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000212', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            null, null, '10:00', '24:00') $q$, v.tbl),
    '23514', null, v.tbl || ': an undated row with a 24:00 end is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- the guard window: ...03xx
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000301', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 8, timezone('Asia/Manila', now())::date - 8, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a visit dated 8 days ago is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000302', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date + 1, timezone('Asia/Manila', now())::date + 1, '10:00', '11:00') $q$, v.tbl),
    '23514', null, v.tbl || ': a visit dated tomorrow is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- locked DMC periods (42501): P1 approved (day -7 is inside the 7-day window, so only the lock refuses it), P2 submitted
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000303', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 7, timezone('Asia/Manila', now())::date - 7, '10:00', '11:00') $q$, v.tbl),
    '42501', null, v.tbl || ': a visit in a period with an APPROVED DMC is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000304', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 5, timezone('Asia/Manila', now())::date - 5, '10:00', '11:00') $q$, v.tbl),
    '42501', null, v.tbl || ': a visit in a period with a SUBMITTED (pending) DMC is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- accepted: ...04xx
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000401', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '23:30', '00:30') $q$, v.tbl),
    v.tbl || ': a valid overnight visit 23:30 -> 00:30 (draft-DMC period) is accepted')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000402', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 3, timezone('Asia/Manila', now())::date - 3, '09:00', '21:00') $q$, v.tbl),
    v.tbl || ': a 12 h visit in a DENIED-DMC period is accepted (denied does not lock)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000403', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', '10:00', '09:00') $q$, v.tbl),
    v.tbl || ': a legacy insert (no dates, times as before) is accepted')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- over-broad bound guards: 23:59 is still a valid end (the bound is < 24:00), and a legacy row with NO times at all stays valid
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000406', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '23:00', '23:59') $q$, v.tbl),
    v.tbl || ': a dated end at 23:59 is accepted')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000407', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            null, null, null, null) $q$, v.tbl),
    v.tbl || ': a legacy row with NULL times is accepted')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- R2-F1: a dated insert naming ANOTHER SA's record is refused by RLS whatever that SA's DMC state is. The BEFORE ROW guard fires before
-- RLS WITH CHECK, so it must not run the DMC lookup for a non-owner (else "already submitted" vs the RLS refusal is an oracle on
-- another SA's payroll state). ids ...07xx; the SAME SQLSTATE and message for a submitted-DMC period (P2) and a draft-DMC period (P4).
-- enforce_inspection_owner_columns (trg_*_owner_column_guard, 20261006100200) also refuses a foreign sa_id and sorts BEFORE the visit-dates
-- guard, which would mask it; it is switched off (rolled back with the test) so the visit-dates guard is exercised on its own and RLS is
-- the refusing layer - the property must not depend on trigger firing order.
reset role;
alter table public.sa_inspections_sp disable trigger trg_sa_inspections_sp_owner_column_guard;
alter table public.sa_inspections_planet_sports_sp disable trigger trg_sa_inspections_planet_sports_sp_owner_column_guard;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000701', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e2', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 5, timezone('Asia/Manila', now())::date - 5, '10:00', '11:00') $q$, v.tbl),
    '42501', format('new row violates row-level security policy for table "%s"', v.tbl),
    v.tbl || ': a dated visit naming ANOTHER SA whose DMC is SUBMITTED gets the plain RLS refusal (no DMC oracle)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000702', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e2', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date - 1, '10:00', '11:00') $q$, v.tbl),
    '42501', format('new row violates row-level security policy for table "%s"', v.tbl),
    v.tbl || ': a dated visit naming ANOTHER SA whose DMC is a DRAFT gets the same RLS refusal')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

reset role;
alter table public.sa_inspections_sp enable trigger trg_sa_inspections_sp_owner_column_guard;
alter table public.sa_inspections_planet_sports_sp enable trigger trg_sa_inspections_planet_sports_sp_owner_column_guard;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- ===== as the owner SA: UPDATEs =============================================================================================
select throws_ok(format($q$ update public.%I set visit_date = timezone('Asia/Manila', now())::date - 1, end_date = timezone('Asia/Manila', now())::date - 1,
    start_time = '10:00', end_time = '11:00' where id = 'f1500000-0000-4000-8000-0000000001a1' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot turn a legacy row into a dated one')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ update public.%I set visit_date = null, end_date = null where id = 'f1500000-0000-4000-8000-0000000001d1' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot turn a dated row back into a legacy one')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ update public.%I set end_time = '11:30' where id = 'f1500000-0000-4000-8000-0000000001d2' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot change end_time on a dated row')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ update public.%I set visit_date = timezone('Asia/Manila', now())::date - 2, end_date = timezone('Asia/Manila', now())::date - 2
    where id = 'f1500000-0000-4000-8000-0000000001d2' $q$, v.tbl),
    '42501', null, v.tbl || ': the SA cannot move the dates of a dated row')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set bearing_rating = 3 where id = 'f1500000-0000-4000-8000-0000000001d3' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the SA changes a rating on a dated row (1 row)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set visit_date = visit_date, end_date = end_date, start_time = '10:00', end_time = '11:00', bearing_rating = 4
    where id = 'f1500000-0000-4000-8000-0000000001d3' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': a full-row PATCH re-sending the unchanged dates and times passes (1 row)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set start_time = '08:00' where id = 'f1500000-0000-4000-8000-0000000001a1' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the SA still edits start_time on a LEGACY row (1 row)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- ===== as the admin tier (super_admin) =====================================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);

select results_eq(format($q$ with u as (update public.%I set visit_date = timezone('Asia/Manila', now())::date - 1, end_date = timezone('Asia/Manila', now())::date - 1,
    start_time = '10:00', end_time = '11:00' where id = 'f1500000-0000-4000-8000-0000000001a2' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the admin tier turns a legacy row into a dated one (1 row)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select results_eq(format($q$ with u as (update public.%I set end_time = '11:45' where id = 'f1500000-0000-4000-8000-0000000001d4' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': the admin tier changes end_time on a dated row (1 row)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000501', 'f1500000-0000-4000-8000-0000000000a2', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 5, timezone('Asia/Manila', now())::date - 5, '10:00', '11:00') $q$, v.tbl),
    v.tbl || ': the admin tier records a visit in a locked period (no window / lock for admins)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ update public.%I set end_time = '23:30' where id = 'f1500000-0000-4000-8000-0000000001d4' $q$, v.tbl),
    '23514', null, v.tbl || ': even the admin tier cannot break the span CHECK (13 h)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- ===== as service_role =====================================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select results_eq(format($q$ with u as (update public.%I set visit_date = timezone('Asia/Manila', now())::date - 1, end_date = timezone('Asia/Manila', now())::date - 1,
    start_time = '10:00', end_time = '11:00' where id = 'f1500000-0000-4000-8000-0000000001a3' returning 1) select count(*)::int from u $q$, v.tbl),
    $$ values (1) $$, v.tbl || ': service role turns a legacy row into a dated one (1 row)')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000601', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 20, timezone('Asia/Manila', now())::date - 20, '10:00', '11:00') $q$, v.tbl),
    v.tbl || ': service role inserts a visit dated 20 days ago')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-000000000602', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1),
            timezone('Asia/Manila', now())::date - 1, timezone('Asia/Manila', now())::date, '00:00', '23:59') $q$, v.tbl),
    '23514', null, v.tbl || ': the span CHECK binds the service role too')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);

-- ===== #2429 SP visit index uq_<table>_sa_visit_once: deny + allow ======================================================================
-- Fixtures carry a NON-NULL sa_id AND store_id (NULLs are distinct in a unique index: a NULL store would let the DENY twin through and
-- the test would falsely pass) and DISTINCT client_submission_ids (a shared id would trip the client id index first). Privileged writes
-- bind to the index too; the cross-SA arm files through RLS as two authenticated owners.
reset role;
select is((select regexp_replace(indexdef, '^.* USING btree ', '') from pg_indexes where schemaname = 'public' and tablename = v.tbl
             and indexname = 'uq_' || v.tbl || '_sa_visit_once'),
          '(sa_id, store_id, visit_date, start_time, end_time) WHERE ((deleted_at IS NULL) AND (visit_date IS NOT NULL))',
          v.tbl || ': uq_' || v.tbl || '_sa_visit_once has the exact key (sa_id first, guard not in it) and predicate')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b001', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:30', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': the first copy of a store visit lands') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches: a double-tap / retry under a new client id filing a second live copy of one visit.
select throws_like(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b002', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:30', null, gen_random_uuid()) $q$, v.tbl),
    '%uq_' || v.tbl || '_sa_visit_once%', v.tbl || ': the same SA, store, date and times a second time is refused by the visit index') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches: someone adding guard_id to the key (owner 2026-11-23: the guard is not part of what one visit is).
select throws_like(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b003', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:30', 'f1500000-0000-4000-8000-0000000000e2', gen_random_uuid()) $q$, v.tbl),
    '%uq_' || v.tbl || '_sa_visit_once%', v.tbl || ': the same visit against a different guard is still refused') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Allow arms: each names what an over-broad index would break
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b004', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '10:00', '10:30', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': a different start (and end) at the same store and date is a different visit') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b005', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:45', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': the same start with a different end is a different visit') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b006', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 2), timezone('Asia/Manila', now())::date - 21, timezone('Asia/Manila', now())::date - 21, '09:00', '09:30', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': the same date and times at a different store is a different visit') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
do $r$ declare t text; begin
  foreach t in array array['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] loop
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b007', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 22, timezone('Asia/Manila', now())::date - 22, '09:00', '09:30', null, gen_random_uuid()) $q$, t);
    execute format($q$ update public.%I set deleted_at = now() where id = 'f1500000-0000-4000-8000-00000000b007' $q$, t);
  end loop;
end $r$;
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b008', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), timezone('Asia/Manila', now())::date - 22, timezone('Asia/Manila', now())::date - 22, '09:00', '09:30', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': a visit re-filed after its twin was trashed lands (trashed rows are outside the index)') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values
    ('f1500000-0000-4000-8000-00000000b009', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), '09:00', '09:30'), ('f1500000-0000-4000-8000-00000000b00a', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 1), '09:00', '09:30') $q$, v.tbl),
    v.tbl || ': two UNDATED legacy rows with the same SA, store and times both land') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches: blocking a joint visit (two SAs inspecting the same store at the same time), each filed as her own authenticated owner on an
-- open PHT date (today, a draft / no-DMC period).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b011', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', pg_temp.st(%1$L, 2), timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '12:00', '13:00', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': SA 1 files a visit as her own owner') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, guard_id, client_submission_id) values ('f1500000-0000-4000-8000-00000000b012', 'f1500000-0000-4000-8000-0000000000a3', 'f1500000-0000-4000-8000-0000000000e3', pg_temp.st(%1$L, 2), timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '12:00', '13:00', null, gen_random_uuid()) $q$, v.tbl),
    v.tbl || ': SA 2 files the identical visit as her own owner (no cross-SA dedupe)') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ===== read-backs, privileged: accepted rows landed, refused rows did not ==================================================
reset role;
select is((select sum(pg_temp.cnt(v.tbl, i.id))::int
             from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl),
                  (values ('f1500000-0000-4000-8000-000000000401'::uuid), ('f1500000-0000-4000-8000-000000000402'::uuid),
                          ('f1500000-0000-4000-8000-000000000403'::uuid), ('f1500000-0000-4000-8000-000000000501'::uuid),
                          ('f1500000-0000-4000-8000-000000000601'::uuid)) i(id)),
          10, 'the five accepted inserts landed on both tables');
select is((select sum(pg_temp.cnt(v.tbl, i.id))::int
             from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl),
                  (values ('f1500000-0000-4000-8000-000000000201'::uuid), ('f1500000-0000-4000-8000-000000000202'::uuid),
                          ('f1500000-0000-4000-8000-000000000203'::uuid), ('f1500000-0000-4000-8000-000000000204'::uuid),
                          ('f1500000-0000-4000-8000-000000000205'::uuid), ('f1500000-0000-4000-8000-000000000206'::uuid),
                          ('f1500000-0000-4000-8000-000000000301'::uuid), ('f1500000-0000-4000-8000-000000000302'::uuid),
                          ('f1500000-0000-4000-8000-000000000303'::uuid), ('f1500000-0000-4000-8000-000000000304'::uuid),
                          ('f1500000-0000-4000-8000-000000000701'::uuid), ('f1500000-0000-4000-8000-000000000702'::uuid),
                          ('f1500000-0000-4000-8000-000000000602'::uuid),
                          ('f1500000-0000-4000-8000-000000000209'::uuid), ('f1500000-0000-4000-8000-000000000210'::uuid),
                          ('f1500000-0000-4000-8000-000000000211'::uuid), ('f1500000-0000-4000-8000-000000000212'::uuid)) i(id)),
          0, 'none of the refused inserts landed');
select is((select count(*)::int from public.sa_inspections_sp where id = 'f1500000-0000-4000-8000-0000000001d2' and end_time = '11:00' and visit_date is not null),
          1, 'the refused SA edit left the dated row (D2) untouched');
select is((select count(*)::int from public.sa_inspections_sp where id = 'f1500000-0000-4000-8000-0000000001a1' and visit_date is null),
          1, 'the refused SA conversion left the legacy row (L1) legacy');

-- R1-B1: the dated-INSERT lock lookup runs under the SAME per-SA advisory lock as submit_sa_payroll_dmc (the two-session proof is
-- scripts/sql-arms/20261104120000-sp-inspection-visit-dates-lock.mjs; this pins the call so a rewrite of the guard cannot drop it).
select ok((select p.prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'sp_inspection_visit_dates_guard')
          like '%pg_advisory_xact_lock(hashtext(''sa_payroll_sa:'' || NEW.sa_id::text))%',
          'the guard takes the per-SA payroll advisory lock before reading the DMC');

-- ===== store-client trigger (20270102100100, with Part A's dated-needs-store rules): a direct write cannot file the OTHER client's store ===
-- McDonalds -> sa_inspections_sp, Planet Sports -> sa_inspections_planet_sports_sp. d3 / d4 are the two tables' own stores; d5 / d6 start as
-- the own client's store, then their client is cleared (an admin move) before the keep-edit; d9 / da are same-client OPERATIONAL stores;
-- db / dc are deleted below to fire the FK's ON DELETE SET NULL.
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.detachments (id, name, area, city, start_date, client_id, status) values
  ('f1500000-0000-4000-8000-0000000000d3', 'pgTAP SPVD McDo store',  'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000d4', 'pgTAP SPVD PS store',    'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000d5', 'pgTAP SPVD McDo keep',   'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000d6', 'pgTAP SPVD PS keep',     'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'single_post'),
  -- a same-client store that is NOT single_post (the column default is 'operational')
  ('f1500000-0000-4000-8000-0000000000d9', 'pgTAP SPVD McDo ops',    'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'operational'),
  ('f1500000-0000-4000-8000-0000000000da', 'pgTAP SPVD PS ops',      'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'operational'),
  ('f1500000-0000-4000-8000-0000000000db', 'pgTAP SPVD McDo gone',   'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000dc', 'pgTAP SPVD PS gone',     'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'single_post');
-- the keep rows, filed while their store still belonged to the table's client; then both stores move to no client
insert into public.sa_inspections_sp (id, submitted_by, sa_id, store_id, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c005', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000d5', '09:00', '09:30');
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id, store_id, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c005', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000d6', '09:00', '09:30');
update public.detachments set client_id = null where id in ('f1500000-0000-4000-8000-0000000000d5', 'f1500000-0000-4000-8000-0000000000d6');
-- service_role (trusted) writes the OTHER client's store: allowed, so the refusals below are the trigger's authenticated-session rule only.
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c00a', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L, '10:00', '10:30') $q$, v.tbl, v.foreign_store),
    v.tbl || ': service_role (trusted) may write the other client''s store')
  from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d4'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000d3')) v(tbl, foreign_store);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- Catches: the trigger refusing the legitimate filing (own client's store).
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c001', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L, '09:00', '09:30') $q$, v.tbl, v.own),
    v.tbl || ': an SA files this table''s own client''s store') from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d3'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000d4')) v(tbl, own);
-- Catches: a direct PostgREST insert filing the other client's store (the actions' check bypassed).
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c002', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L, '09:00', '09:30') $q$, v.tbl, v.foreign_store),
    '23514', 'That store does not belong to the client of this inspection.', v.tbl || ': an SA cannot insert the other client''s store')
  from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d4'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000d3')) v(tbl, foreign_store);
-- Catches: an edit re-pointing an own inspection at the other client's store.
select throws_ok(format($q$ update public.%I set store_id = %L where id = 'f1500000-0000-4000-8000-00000000c001' $q$, v.tbl, v.foreign_store),
    '23514', 'That store does not belong to the client of this inspection.', v.tbl || ': an SA cannot re-point a row at the other client''s store')
  from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d4'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000d3')) v(tbl, foreign_store);
-- Catches: a same-client OPERATIONAL detachment slipping past the single_post filter the pickers apply.
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c003', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L, '09:00', '09:30') $q$, v.tbl, v.ops),
    '23514', 'That store does not belong to the client of this inspection.', v.tbl || ': an SA cannot insert a same-client store that is not single_post')
  from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d9'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000da')) v(tbl, ops);
-- Catches (R3-B1): two identical dated rows with no store (NULL stores never collide in the visit index).
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c004', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', null, timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '15:00', '15:30') $q$, v.tbl),
    '23514', 'A dated inspection needs a store.', v.tbl || ': an SA cannot insert a dated row with no store')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches (R3-B1 boundary): clearing the store of an UNDATED row is not refused.
select lives_ok(format($q$ update public.%I set store_id = null where id = 'f1500000-0000-4000-8000-00000000c001' $q$, v.tbl),
    v.tbl || ': the store of an UNDATED row may be cleared (the dated cascade case is the arm below)') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches: the trigger firing on every UPDATE, locking out edits of a row whose store was later moved to another client
-- (store_id = store_id: the real edit patch always sends the store, so the UPDATE OF store_id trigger fires and its unchanged-store exemption runs).
select lives_ok(format($q$ update public.%I set sa_recommendation = 'kept', store_id = store_id where id = 'f1500000-0000-4000-8000-00000000c005' $q$, v.tbl),
    v.tbl || ': an edit that keeps a store since moved off the client still saves') from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches: only service_role / the privileged connection being trusted: an authenticated ADMIN is refused another client's store too.
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c00b', 'f1500000-0000-4000-8000-0000000000a2', 'f1500000-0000-4000-8000-0000000000e1', %L, '09:00', '09:30') $q$, v.tbl, v.foreign_store),
    '23514', 'That store does not belong to the client of this inspection.', v.tbl || ': an authenticated admin cannot insert the other client''s store')
  from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d4'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000d3')) v(tbl, foreign_store);
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.sa_inspections_sp where id = 'f1500000-0000-4000-8000-00000000c005' and sa_recommendation = 'kept') +
          (select count(*)::int from public.sa_inspections_planet_sports_sp where id = 'f1500000-0000-4000-8000-00000000c005' and sa_recommendation = 'kept'),
          2, 'both keep-edits landed');
-- ===== the dated-needs-a-store rule on UPDATE (privileged fixtures, then the owner SA) ===============================================
-- c007 dated + own store (clearing refused), c008 undated store-less (dating refused), c009 dated + a store that is then DELETED (the FK's
-- ON DELETE SET NULL, run under an authenticated JWT claim, must still go through: exempt by the old store's row being gone).
insert into public.sa_inspections_sp (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c007', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000d3', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '16:00', '16:30'),
  ('f1500000-0000-4000-8000-00000000c009', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000db', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '17:00', '17:30');
insert into public.sa_inspections_sp (id, submitted_by, sa_id, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c008', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', '16:00', '16:30');
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c007', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000d4', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '16:00', '16:30'),
  ('f1500000-0000-4000-8000-00000000c009', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000dc', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '17:00', '17:30');
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c008', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', '16:00', '16:30');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- Catches: an edit that clears the store of a dated row (a NULL store never collides in the visit index).
select throws_ok(format($q$ update public.%I set store_id = null where id = 'f1500000-0000-4000-8000-00000000c007' $q$, v.tbl),
    '23514', 'A dated inspection needs a store.', v.tbl || ': clearing the store of a dated row is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
-- Catches: giving an undated store-less row a date (a path around the INSERT rule).
select throws_ok(format($q$ update public.%I set visit_date = timezone('Asia/Manila', now())::date, end_date = timezone('Asia/Manila', now())::date where id = 'f1500000-0000-4000-8000-00000000c008' $q$, v.tbl),
    '23514', 'A dated inspection needs a store.', v.tbl || ': dating a store-less row is refused')
  from (values ('sa_inspections_sp'), ('sa_inspections_planet_sports_sp')) v(tbl);
reset role;
-- ALLOW: the real cascade. The privileged connection carries an AUTHENTICATED claim while it deletes the store, so the FK's SET NULL update
-- reaches the trigger as an authenticated dated row going store-less; it must pass because the old store's row is gone.
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($q$ delete from public.detachments where id in ('f1500000-0000-4000-8000-0000000000db', 'f1500000-0000-4000-8000-0000000000dc') $q$,
    'deleting a store under an authenticated claim: the FK''s ON DELETE SET NULL on a dated row is not refused');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.sa_inspections_sp where id = 'f1500000-0000-4000-8000-00000000c009' and store_id is null and visit_date is not null)
        + (select count(*)::int from public.sa_inspections_planet_sports_sp where id = 'f1500000-0000-4000-8000-00000000c009' and store_id is null and visit_date is not null),
          2, 'both dated rows survived with their store cleared by the FK');

-- ===== R1-B1: the same visit cannot be live on BOTH SP forms after a store moves between the two clients ===============================
-- x1 (McDonalds) is filed on sa_inspections_sp, x2 (Planet Sports) on the planet table; then the two stores swap clients (an admin move) and
-- the SA files the identical visit on the other form: refused with the visit-index copy (23505, uq_..._sa_visit_once, which isDuplicateVisit maps).
-- Locking (the advisory lock, the FOR SHARE store read) is not testable in one session: only the outcomes are.
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.detachments (id, name, area, city, start_date, client_id, status) values
  ('f1500000-0000-4000-8000-0000000000d0', 'pgTAP SPVD X1', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f1', 'single_post'),
  ('f1500000-0000-4000-8000-0000000000de', 'pgTAP SPVD X2', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f2', 'single_post');
create function pg_temp.xv(p_tbl text, p_id text, p_store text, p_start text, p_end text) returns text language sql immutable as $f$
  select format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values (%L, 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L,
            timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, %L, %L) $q$, p_tbl, p_id, p_store, p_start, p_end)
$f$;
grant execute on function pg_temp.xv(text, text, text, text, text) to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(pg_temp.xv('sa_inspections_sp', 'f1500000-0000-4000-8000-00000000c010', 'f1500000-0000-4000-8000-0000000000d0', '18:00', '18:30'),
    'McDonalds form: the visit of store x1 is filed');
select lives_ok(pg_temp.xv('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-00000000c011', 'f1500000-0000-4000-8000-0000000000de', '20:00', '20:30'),
    'Planet Sports form: the visit of store x2 is filed');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update public.detachments set client_id = 'f1500000-0000-4000-8000-0000000000f2' where id = 'f1500000-0000-4000-8000-0000000000d0';
update public.detachments set client_id = 'f1500000-0000-4000-8000-0000000000f1' where id = 'f1500000-0000-4000-8000-0000000000de';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- Catches: the other form accepting an identical visit after the transfer (each table's index only sees its own rows).
select throws_ok(pg_temp.xv('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-00000000c012', 'f1500000-0000-4000-8000-0000000000d0', '18:00', '18:30'),
    '23505', 'This visit is already filed on the other SP inspection form (uq_sp_inspection_sa_visit_once).', 'x1 moved to Planet Sports: the identical visit is refused on the Planet Sports form');
select lives_ok(pg_temp.xv('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-00000000c013', 'f1500000-0000-4000-8000-0000000000d0', '18:30', '19:00'),
    'x1 moved to Planet Sports: different times on the Planet Sports form are allowed');
select throws_ok(pg_temp.xv('sa_inspections_sp', 'f1500000-0000-4000-8000-00000000c014', 'f1500000-0000-4000-8000-0000000000de', '20:00', '20:30'),
    '23505', 'This visit is already filed on the other SP inspection form (uq_sp_inspection_sa_visit_once).', 'x2 moved to McDonalds: the identical visit is refused on the McDonalds form');
select lives_ok(pg_temp.xv('sa_inspections_sp', 'f1500000-0000-4000-8000-00000000c015', 'f1500000-0000-4000-8000-0000000000de', '20:30', '21:00'),
    'x2 moved to McDonalds: different times on the McDonalds form are allowed');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- Catches: an edit (an admin changing the times) landing on the other form's live visit.
select throws_ok($q$ update public.sa_inspections_planet_sports_sp set start_time = '18:00', end_time = '18:30' where id = 'f1500000-0000-4000-8000-00000000c013' $q$,
    '23505', 'This visit is already filed on the other SP inspection form (uq_sp_inspection_sa_visit_once).', 'an edit onto the other form''s live visit is refused');
-- Catches (R2-B1): an admin re-attributing a row to another SA (sa_id only) making it the same live visit as the other form's row.
insert into public.sa_inspections_sp (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c016', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000d3', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '22:00', '22:30');
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time) values
  ('f1500000-0000-4000-8000-00000000c016', 'f1500000-0000-4000-8000-0000000000a3', 'f1500000-0000-4000-8000-0000000000e3', 'f1500000-0000-4000-8000-0000000000d3', timezone('Asia/Manila', now())::date, timezone('Asia/Manila', now())::date, '22:00', '22:30');
select throws_ok($q$ update public.sa_inspections_planet_sports_sp set sa_id = 'f1500000-0000-4000-8000-0000000000e1' where id = 'f1500000-0000-4000-8000-00000000c016' $q$,
    '23505', 'This visit is already filed on the other SP inspection form (uq_sp_inspection_sa_visit_once).', 'an sa_id-only re-attribution onto the other form''s live visit is refused');
-- R2-B2: the refusal of a REPEATABLE READ / SERIALIZABLE writer needs a transaction of its own: see sp_inspection_store_client_isolation.test.sql.

-- ===== R1-B3: the reserved client names are guarded in the database too (an admin reaches public.clients through PostgREST) ============
insert into public.clients (id, name) values
  ('f1500000-0000-4000-8000-0000000000f3', 'pgTAP unrelated'), ('f1500000-0000-4000-8000-0000000000f4', 'pgTAP unrelated 2');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok(v.q, '23514', 'This company''s name is used by the McDonald''s and Planet Sports inspection forms and can''t be changed here. Ask the developers.', v.d)
  from (values
    ($q$ update public.clients set name = 'McDonald''s' where id = 'f1500000-0000-4000-8000-0000000000f1' $q$, 'an admin cannot rename McDonalds away'),
    ($q$ update public.clients set name = 'Planet Sports Inc' where id = 'f1500000-0000-4000-8000-0000000000f2' $q$, 'an admin cannot rename Planet Sports away'),
    ($q$ update public.clients set name = 'McDonalds' where id = 'f1500000-0000-4000-8000-0000000000f3' $q$, 'an admin cannot rename another client onto McDonalds'),
    ($q$ update public.clients set name = 'Planet Sports' where id = 'f1500000-0000-4000-8000-0000000000f3' $q$, 'an admin cannot rename another client onto Planet Sports'),
    ($q$ insert into public.clients (id, name) values ('f1500000-0000-4000-8000-0000000000f5', 'McDonalds') $q$, 'an admin cannot insert a second McDonalds client'),
    ($q$ insert into public.clients (id, name) values ('f1500000-0000-4000-8000-0000000000f5', 'Planet Sports') $q$, 'an admin cannot insert a second Planet Sports client'),
    ($q$ delete from public.clients where id = 'f1500000-0000-4000-8000-0000000000f1' $q$, 'an admin cannot delete the McDonalds client'),
    ($q$ delete from public.clients where id = 'f1500000-0000-4000-8000-0000000000f2' $q$, 'an admin cannot delete the Planet Sports client')
  ) v(q, d);
-- Catches (R2-B3): created_at / id order same-name duplicates, so changing them on a reserved row would switch the form's client.
select throws_ok($q$ update public.clients set created_at = created_at - interval '1 day' where id = 'f1500000-0000-4000-8000-0000000000f1' $q$,
    '23514', 'This company''s name is used by the McDonald''s and Planet Sports inspection forms and can''t be changed here. Ask the developers.', 'an admin cannot change created_at of the McDonalds client');
select lives_ok($q$ update public.clients set name = 'pgTAP unrelated renamed' where id = 'f1500000-0000-4000-8000-0000000000f3' $q$, 'an admin may rename an unrelated client');
select lives_ok($q$ insert into public.clients (id, name) values ('f1500000-0000-4000-8000-0000000000f5', 'pgTAP unrelated 3') $q$, 'an admin may insert an unrelated client');
select lives_ok($q$ delete from public.clients where id = 'f1500000-0000-4000-8000-0000000000f4' $q$, 'an admin may delete an unrelated client');
select lives_ok($q$ update public.clients set name = name where id = 'f1500000-0000-4000-8000-0000000000f1' $q$, 'an admin may update the McDonalds row while keeping its name');
select lives_ok($q$ update public.clients set created_at = created_at - interval '1 day' where id = 'f1500000-0000-4000-8000-0000000000f3' $q$, 'an admin may change created_at of an unrelated client');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($q$ update public.clients set name = 'pgTAP ps tmp' where id = 'f1500000-0000-4000-8000-0000000000f2' $q$, 'service_role (trusted) may rename a reserved client');
update public.clients set name = 'Planet Sports' where id = 'f1500000-0000-4000-8000-0000000000f2';
select lives_ok($q$ update public.clients set created_at = created_at + interval '1 second' where id = 'f1500000-0000-4000-8000-0000000000f2' $q$, 'service_role (trusted) may change created_at of a reserved client');
update public.clients set created_at = created_at - interval '1 second' where id = 'f1500000-0000-4000-8000-0000000000f2';
select is(has_function_privilege('authenticated', 'public.enforce_sp_reserved_client_names()', 'execute'), false, 'authenticated cannot call the reserved-names trigger function');
select is(has_function_privilege('anon', 'public.enforce_sp_reserved_client_names()', 'execute'), false, 'anon cannot call the reserved-names trigger function');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.clients'::regclass and tgname = 'trg_clients_reserved_sp_names' and not tgisinternal), 1,
          'public.clients has the reserved-names trigger');

-- Catches: a renamed / missing client row letting every store into the form (rolled back with the file; names restored right after).
update public.clients set name = 'pgTAP renamed' where id in ('f1500000-0000-4000-8000-0000000000f1', 'f1500000-0000-4000-8000-0000000000f2');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c006', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', %L, '09:00', '09:30') $q$, v.tbl, v.own),
    '23514', 'The client for this inspection is not set up. Ask an admin to fix it.', v.tbl || ': with the client row missing the trigger fails closed')
  from (values ('sa_inspections_sp', 'f1500000-0000-4000-8000-0000000000d3'), ('sa_inspections_planet_sports_sp', 'f1500000-0000-4000-8000-0000000000d4')) v(tbl, own);
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- Grants: a trigger function needs no EXECUTE for any session role.
select is(has_function_privilege('authenticated', 'public.enforce_sp_inspection_store_client()', 'execute'), false, 'authenticated cannot call the store-client trigger function');
select is(has_function_privilege('anon', 'public.enforce_sp_inspection_store_client()', 'execute'), false, 'anon cannot call the store-client trigger function');
-- Catches: the Part A trigger or function surviving the swap (two triggers firing, or a stale function still callable), or the new trigger missing.
select is((select count(*)::int from pg_trigger where tgname in ('trg_sa_inspections_sp_dated_store', 'trg_sa_inspections_planet_sports_sp_dated_store') and not tgisinternal), 0,
          'the Part A dated-store triggers are gone');
select is(to_regprocedure('public.enforce_sp_inspection_dated_store()') is null, true, 'the Part A dated-store function is gone');
select is((select count(*)::int from pg_trigger where tgname in ('trg_sa_inspections_sp_store_client', 'trg_sa_inspections_planet_sports_sp_store_client') and not tgisinternal), 2,
          'both tables have their store-client trigger');

-- Catches (F2, tie-break): two same-name clients created in the same instant resolve to the LOWER id, not an arbitrary row. Run LAST: it
-- adds a second 'McDonalds' client, so later arms would no longer see only the fixture client. The duplicate has the lower id (...f0).
update public.clients set name = 'McDonalds' where id = 'f1500000-0000-4000-8000-0000000000f1';
update public.clients set name = 'Planet Sports' where id = 'f1500000-0000-4000-8000-0000000000f2';
insert into public.clients (id, name, created_at) values
  ('f1500000-0000-4000-8000-0000000000f0', 'McDonalds', (select created_at from public.clients where id = 'f1500000-0000-4000-8000-0000000000f1'));
insert into public.detachments (id, name, area, city, start_date, client_id, status) values
  ('f1500000-0000-4000-8000-0000000000dd', 'pgTAP SPVD McDo dup client store', 'NCR', 'Pgtap City', '2025-01-01', 'f1500000-0000-4000-8000-0000000000f0', 'single_post');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1500000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($q$ insert into public.sa_inspections_sp (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c00c', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000dd', '11:00', '11:30') $q$,
    'tie-break: the store of the lower-id same-name client passes');
select throws_ok($q$ insert into public.sa_inspections_sp (id, submitted_by, sa_id, store_id, start_time, end_time) values ('f1500000-0000-4000-8000-00000000c00d', 'f1500000-0000-4000-8000-0000000000a1', 'f1500000-0000-4000-8000-0000000000e1', 'f1500000-0000-4000-8000-0000000000d3', '11:00', '11:30') $q$,
    '23514', 'That store does not belong to the client of this inspection.', 'tie-break: the higher-id same-name client''s store is refused');
reset role;

select * from finish();
rollback;
