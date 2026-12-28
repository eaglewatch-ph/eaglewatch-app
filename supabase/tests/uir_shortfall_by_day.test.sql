-- Proof for public.uir_shortfall_by_day (migration 20270113100600_uir_required_switch, part 3), the per-day feed of the missed-days calendars.
-- Run by `supabase test db`, as real session roles (`set local role` + request.jwt.claims).
--
-- Under test: uir_shortfall_by_day(store_ids, detachment_ids, from, to, store_id, guard_id, exclude_guard_ids) -> one row per duty day
-- (report_date, duty_guards, zero_guards, one_guards) in ascending order, counting DISTINCT guards.
--   * agrees with uir_shortfall_by_guard: sum(zero_guards) = sum(zero_days), sum(one_guards) = sum(one_days) for the same arguments. A failure
--     here makes the calendar and the "Guards with no UIR" card/list disagree about the same days.
--   * a day at a client that does not require UIRs is not a duty day here, and a guard with two posts the same day (DS + NS) is ONE guard.
--   * p_guard_id narrows to one guard (the per-guard calendar); p_exclude_guard_ids drops guards (the covered-site read must not re-add a
--     guard already owned); an explicit NULL exclude list behaves like '{}' (a NULL would blank every row through `not (x = any(null))`).
--   * CLIENT OF A ROW (issue 2797): a row belongs to its RESOLVED client, coalesce(store.client_id, the store's detachment client, the row's
--     detachment client) = the compliance board's v_uir_shortfall_daily.client_id, passed as p_client_id (one client) or p_exclude_client_ids
--     (the catch-all). It is a FILTER, independent of the viewer-scope predicate (row detachment in p_detachment_ids, or no detachment and the
--     store in p_store_ids: the 12-19 rule, NOT widened). Run as NON-ADMIN SA sessions, allow and deny:
--       R3-F1 reliever: home store S (client A), shift at host detachment D (client B); the SA supervises D, not S -> section A lists it, B not;
--       R3-B1 covered read (stores '{}', covered detachment) lists the same row in the store's client section;
--       R3-B2 a row WITH a detachment the viewer does not hold is not admitted through the store list (own vs covered stays apart);
--       R3-B3 a store with no client of its own inherits its detachment's client, so the row lists there and not under the host's client.
--     A failure here puts a missed shift in the wrong client's calendar/list, drops it for the SA who supervises the host, or turns a covered
--     shift into an owned one.
--   * an SA session does not count a guard outside its scope; anon has no EXECUTE.
--   * TWO SITES, ONE DAY (issue 405): the 2-UIR target is per guard and duty day at ANY site. On an SA session row security hides the UIR filed at
--     another SA's site and the day reads short, which is why the app also calls both readers with the service role for a non-admin, only to
--     correct the counts of the guards and days the session call returns (lib/uir/shortfall-reader.ts). Under the service role the scope arrays
--     limit the duty rows (a guard on duty only at the other site stays out, empty arrays return nothing).
-- Synthetic data only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

-- The readers as text: "<date>:<duty>/<zero>/<one>" per day and "<guard n>" per guard (only this file's guards, g1..g10 = ...01 .. ...10).
create function pg_temp.byday(p_s uuid[], p_d uuid[], p_from date, p_to date, p_client uuid, p_excl uuid[]) returns text language sql stable as $$
  select coalesce(string_agg(r.report_date || ':' || r.duty_guards || '/' || r.zero_guards || '/' || r.one_guards, ',' order by r.report_date), '')
    from public.uir_shortfall_by_day(p_s, p_d, p_from, p_to, null, null, null, p_client, p_excl) r $$;
create function pg_temp.byguard(p_s uuid[], p_d uuid[], p_from date, p_to date, p_client uuid, p_excl uuid[]) returns text language sql stable as $$
  select coalesce(string_agg(right(r.guard_id::text, 2)::int::text, ',' order by r.guard_id), '')
    from public.uir_shortfall_by_guard(p_s, p_d, p_from, p_to, null, p_client, p_excl) r
   where r.guard_id::text like 'c5c50000-0000-4000-8000-0000000000%' $$;
grant execute on function pg_temp.byday(uuid[], uuid[], date, date, uuid, uuid[]), pg_temp.byguard(uuid[], uuid[], date, date, uuid, uuid[]) to public;

insert into auth.users (id, email, aud, role) values
  ('c5c50000-0000-4000-8000-0000000000a1', 'pgtap-usd-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c5c50000-0000-4000-8000-0000000000a2', 'pgtap-usd-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c5c50000-0000-4000-8000-0000000000a3', 'pgtap-usd-sa-host@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c5c50000-0000-4000-8000-0000000000a4', 'pgtap-usd-sa-cover@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'c5c50000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active' where id in ('c5c50000-0000-4000-8000-0000000000a2', 'c5c50000-0000-4000-8000-0000000000a3', 'c5c50000-0000-4000-8000-0000000000a4');

-- A REQUIRED client (since NULL: counts from the beginning) and an OFF client; the since trigger is off for the fixture write.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values
  ('c5c50000-0000-4000-8000-000000000c01', 'pgTAP USD required client', true),
  ('c5c50000-0000-4000-8000-000000000c02', 'pgTAP USD off client', false),
  ('c5c50000-0000-4000-8000-000000000c03', 'pgTAP USD cross client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id) values
  ('c5c50000-0000-4000-8000-0000000000d1', 'PGTAP-USD det 1 (SA)',  'NCR', 'Manila', 'c5c50000-0000-4000-8000-000000000c01'),
  ('c5c50000-0000-4000-8000-0000000000d2', 'PGTAP-USD det 2',       'NCR', 'Manila', 'c5c50000-0000-4000-8000-000000000c01'),
  ('c5c50000-0000-4000-8000-0000000000d3', 'PGTAP-USD det off',     'NCR', 'Manila', 'c5c50000-0000-4000-8000-000000000c02'),
  ('c5c50000-0000-4000-8000-0000000000d4', 'PGTAP-USD det cross',   'NCR', 'Manila', 'c5c50000-0000-4000-8000-000000000c03'),
  ('c5c50000-0000-4000-8000-0000000000d5', 'PGTAP-USD det home',    'NCR', 'Manila', 'c5c50000-0000-4000-8000-000000000c01');
insert into public.stores (id, name, area, detachment_id, client_id) values
  ('c5c50000-0000-4000-8000-0000000000e1', 'PGTAP-USD store 1', 'NCR', 'c5c50000-0000-4000-8000-0000000000d1', null),
  ('c5c50000-0000-4000-8000-0000000000e2', 'PGTAP-USD store 2', 'NCR', 'c5c50000-0000-4000-8000-0000000000d2', null),
  ('c5c50000-0000-4000-8000-0000000000e3', 'PGTAP-USD store off', 'NCR', 'c5c50000-0000-4000-8000-0000000000d3', null),
  -- the store's own client (c01, required) differs from its detachment's client (c03, required)
  ('c5c50000-0000-4000-8000-0000000000e4', 'PGTAP-USD store cross', 'NCR', 'c5c50000-0000-4000-8000-0000000000d4', 'c5c50000-0000-4000-8000-000000000c01'),
  -- the reliever's HOME store: own client c01, under det d5 (c01); the SAs below never supervise d5
  ('c5c50000-0000-4000-8000-0000000000e5', 'PGTAP-USD store home', 'NCR', 'c5c50000-0000-4000-8000-0000000000d5', 'c5c50000-0000-4000-8000-000000000c01');
-- g1..g5 = ...01 .. ...05; the SA's employee row carries user_id = the SA's login and supervises detachment 1 only
insert into public.employees (id, employee_type)
select ('c5c50000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard' from generate_series(1, 8) n;
-- g9 and g10, written as decimals: pg_temp.byguard reads the last two characters as a number
insert into public.employees (id, employee_type) values ('c5c50000-0000-4000-8000-000000000009', 'guard'), ('c5c50000-0000-4000-8000-000000000010', 'guard');
insert into public.employees (id, employee_type, user_id) values
  ('c5c50000-0000-4000-8000-0000000000f1', 'sa', 'c5c50000-0000-4000-8000-0000000000a2'),
  ('c5c50000-0000-4000-8000-0000000000f2', 'sa', 'c5c50000-0000-4000-8000-0000000000a3'),
  ('c5c50000-0000-4000-8000-0000000000f3', 'sa', 'c5c50000-0000-4000-8000-0000000000a4');
-- f1 supervises d1; f2 (the host SA) supervises d4 only; f3 (the covering SA) supervises d2 and COVERS d4 for June 2026 (dar_supervisor_coverage)
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('c5c50000-0000-4000-8000-0000000000d1', 'c5c50000-0000-4000-8000-0000000000f1', 'Security Assistant'),
  ('c5c50000-0000-4000-8000-0000000000d4', 'c5c50000-0000-4000-8000-0000000000f2', 'Security Assistant'),
  ('c5c50000-0000-4000-8000-0000000000d2', 'c5c50000-0000-4000-8000-0000000000f3', 'Security Assistant');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values
  ('c5c50000-0000-4000-8000-0000000000d4', 'c5c50000-0000-4000-8000-0000000000f3', '2026-06-01', '2026-06-30');

set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  -- g1 (det 1): 06-01 no UIR, 06-02 one UIR, 06-03 two UIRs
  ('c5c50000-0000-4000-8000-000000000001', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-01 09:00+08'),
  ('c5c50000-0000-4000-8000-000000000001', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-02 09:00+08'),
  ('c5c50000-0000-4000-8000-000000000001', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-03 09:00+08'),
  -- g2 (det 1): DS + NS on 06-01, no UIR: ONE guard that day
  ('c5c50000-0000-4000-8000-000000000002', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-01 09:00+08'),
  ('c5c50000-0000-4000-8000-000000000002', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-06-01 20:00+08'),
  -- g3 (det 2, outside the SA's scope): 06-01 no UIR
  ('c5c50000-0000-4000-8000-000000000003', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e2', 'c5c50000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-06-01 09:00+08'),
  -- g4 (OFF client): 06-01 no UIR, never a duty day here
  ('c5c50000-0000-4000-8000-000000000004', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e3', 'c5c50000-0000-4000-8000-0000000000d3', 'DS', 'start', '2026-06-01 09:00+08'),
  -- g5 (det 1): 06-02 no UIR
  ('c5c50000-0000-4000-8000-000000000005', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-02 09:00+08'),
  -- g6 (cross-client store e4 of c01 under det d4 of c03): 06-04 no UIR
  ('c5c50000-0000-4000-8000-000000000006', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e4', 'c5c50000-0000-4000-8000-0000000000d4', 'DS', 'start', '2026-06-04 09:00+08'),
  -- g7 (reliever: home store e5 of c01, host det d4 of c03): 06-05 no UIR
  ('c5c50000-0000-4000-8000-000000000007', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e5', 'c5c50000-0000-4000-8000-0000000000d4', 'DS', 'start', '2026-06-05 09:00+08'),
  -- g8 (store e1 with NO own client, inheriting c01 from its det d1; host det d4 of c03): 06-06 no UIR
  ('c5c50000-0000-4000-8000-000000000008', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d4', 'DS', 'start', '2026-06-06 09:00+08'),
  -- g9 (det 1, the SA's site): 06-10, one UIR there and one at det 2; g10 (det 2 only): 06-10 no UIR
  ('c5c50000-0000-4000-8000-000000000009', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-10 09:00+08'),
  ('c5c50000-0000-4000-8000-000000000010', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e2', 'c5c50000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-06-10 09:00+08');
insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date) values
  ('c5c50000-0000-4000-8000-000000000001', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', '2026-06-02 10:00+08'),
  ('c5c50000-0000-4000-8000-000000000001', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', '2026-06-03 10:00+08'),
  ('c5c50000-0000-4000-8000-000000000001', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', '2026-06-03 11:00+08'),
  ('c5c50000-0000-4000-8000-000000000009', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000d1', '2026-06-10 10:00+08'),
  ('c5c50000-0000-4000-8000-000000000009', 'c5c50000-0000-4000-8000-0000000000a1', 'c5c50000-0000-4000-8000-0000000000e2', 'c5c50000-0000-4000-8000-0000000000d2', '2026-06-10 11:00+08');
set local session_replication_role = origin;

-- ---- as the admin (every duty row readable), scope = every fixture store and detachment ------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c5c50000-0000-4000-8000-0000000000a1"}', true);

select results_eq(
  $$select report_date, duty_guards, zero_guards, one_guards from public.uir_shortfall_by_day(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2','c5c50000-0000-4000-8000-0000000000e3']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2','c5c50000-0000-4000-8000-0000000000d3']::uuid[], '2026-05-30', '2026-06-05')$$,
  $$values ('2026-06-01'::date, 3, 3, 0), ('2026-06-02'::date, 2, 1, 1), ('2026-06-03'::date, 1, 0, 0)$$,
  'per day, ascending: g2''s DS + NS is one guard, the OFF client''s g4 is no duty day, the 2-UIR day has a duty guard and no miss');

select results_eq(
  $$select (select sum(zero_guards)::int from public.uir_shortfall_by_day(a.s, a.d, '2026-05-30', '2026-06-05')) as z,
           (select sum(one_guards)::int from public.uir_shortfall_by_day(a.s, a.d, '2026-05-30', '2026-06-05')) as o
      from (select array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2','c5c50000-0000-4000-8000-0000000000e3']::uuid[] s,
                   array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2','c5c50000-0000-4000-8000-0000000000d3']::uuid[] d) a$$,
  $$select (sum(zero_days))::int, (sum(one_days))::int from public.uir_shortfall_by_guard(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2','c5c50000-0000-4000-8000-0000000000e3']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2','c5c50000-0000-4000-8000-0000000000d3']::uuid[], '2026-05-30', '2026-06-05')$$,
  'sum(zero_guards) = sum(zero_days) and sum(one_guards) = sum(one_days) of uir_shortfall_by_guard for the same arguments');

select results_eq(
  $$select report_date, duty_guards, zero_guards, one_guards from public.uir_shortfall_by_day(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-05-30', '2026-06-05', null, 'c5c50000-0000-4000-8000-000000000001')$$,
  $$values ('2026-06-01'::date, 1, 1, 0), ('2026-06-02'::date, 1, 0, 1), ('2026-06-03'::date, 1, 0, 0)$$,
  'p_guard_id: only that guard''s days');

select results_eq(
  $$select report_date, duty_guards, zero_guards, one_guards from public.uir_shortfall_by_day(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-05-30', '2026-06-05', null, null,
      array['c5c50000-0000-4000-8000-000000000001']::uuid[])$$,
  $$values ('2026-06-01'::date, 2, 2, 0), ('2026-06-02'::date, 1, 1, 0)$$,
  'p_exclude_guard_ids removes those guards (g1 gone: 06-03 has no duty guard left, so no row)');

select results_eq(
  $$select report_date, duty_guards, zero_guards, one_guards from public.uir_shortfall_by_day(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-05-30', '2026-06-05', null, null, null)$$,
  $$select report_date, duty_guards, zero_guards, one_guards from public.uir_shortfall_by_day(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-05-30', '2026-06-05', null, null, '{}'::uuid[])$$,
  'an explicit NULL exclude list behaves like an empty one (it must not blank every row)');

select is((select count(*)::int from public.uir_shortfall_by_day(
    array['c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d1']::uuid[], '2026-05-30', '2026-06-05',
    'c5c50000-0000-4000-8000-0000000000e2')), 0,
  'p_store_id narrows to that store (a store outside the scope arrays yields nothing)');

-- ---- the client of a row is a filter on its RESOLVED client (issue 2797) ---------------------------------------------------------------------
-- Admin view of g6 (store e4 of c01 under det d4 of c03): the board says c01; the readers agree, in the one-client sections and the catch-all.
select results_eq(
  $$select b.client_id,
           (select coalesce(sum(duty_guards), 0)::int from public.uir_shortfall_by_day(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-04', '2026-06-04', null, null, null, 'c5c50000-0000-4000-8000-000000000c01')),
           (select coalesce(sum(duty_guards), 0)::int from public.uir_shortfall_by_day(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-04', '2026-06-04', null, null, null, 'c5c50000-0000-4000-8000-000000000c03')),
           (select coalesce(sum(duty_guards), 0)::int from public.uir_shortfall_by_day(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-04', '2026-06-04', null, null, null, null, array['c5c50000-0000-4000-8000-000000000c01','c5c50000-0000-4000-8000-000000000c03']::uuid[])),
           (select count(*)::int from public.uir_shortfall_by_guard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-04', '2026-06-04', null, 'c5c50000-0000-4000-8000-000000000c01') g where g.guard_id = b.guard_id),
           (select count(*)::int from public.uir_shortfall_by_guard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-04', '2026-06-04', null, 'c5c50000-0000-4000-8000-000000000c03') g where g.guard_id = b.guard_id)
      from public.v_uir_shortfall_daily b where b.guard_id = 'c5c50000-0000-4000-8000-000000000006'$$,
  $$values ('c5c50000-0000-4000-8000-000000000c01'::uuid, 1, 0, 0, 1, 0)$$,
  'board client = c01: by-day and by-guard list the day in section c01 only (not c03, not the catch-all that excludes both)');

select results_eq(
  $$select v.guard_id, v.client_id from public.v_uir_shortfall_daily v where v.guard_id in ('c5c50000-0000-4000-8000-000000000007', 'c5c50000-0000-4000-8000-000000000008') order by v.guard_id$$,
  $$values ('c5c50000-0000-4000-8000-000000000007'::uuid, 'c5c50000-0000-4000-8000-000000000c01'::uuid), ('c5c50000-0000-4000-8000-000000000008'::uuid, 'c5c50000-0000-4000-8000-000000000c01'::uuid)$$,
  'the board puts the reliever (g7: store client c01) and the inheriting store (g8: no own client, its detachment is c01) under c01, not the host c03');

-- ---- as the assigned SA: the guard of another detachment is not counted ----------------------------------------------------------------------
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c5c50000-0000-4000-8000-0000000000a2"}', true);
set local role authenticated;
select results_eq(
  $$select report_date, duty_guards, zero_guards, one_guards from public.uir_shortfall_by_day(
      array['c5c50000-0000-4000-8000-0000000000e1','c5c50000-0000-4000-8000-0000000000e2']::uuid[],
      array['c5c50000-0000-4000-8000-0000000000d1','c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-05-30', '2026-06-05')$$,
  $$values ('2026-06-01'::date, 2, 2, 0), ('2026-06-02'::date, 2, 1, 1), ('2026-06-03'::date, 1, 0, 0)$$,
  'SA session: g3 (detachment 2, not supervised) is not counted although the arrays name its store and detachment');
reset role;

-- ---- as the HOST SA (f2 supervises d4, not the guards' home stores; full scope arrays: store e4, detachment d4) ---------------------------------
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c5c50000-0000-4000-8000-0000000000a3"}', true);
set local role authenticated;
-- R3-F1 allow: g7 (home store e5 of c01, host d4 of c03) is listed in section c01 although the SA holds neither e5 nor any c01 detachment.
select results_eq(
  $$select pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-05', 'c5c50000-0000-4000-8000-000000000c01', null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-05', 'c5c50000-0000-4000-8000-000000000c01', null)$$,
  $$values ('2026-06-05:1/1/0', '7')$$,
  'R3-F1 allow (SA session): the host SA''s own read lists the reliever''s missed day in the store''s client section c01');
-- R3-F1 deny: ... and neither in the host's section c03 nor in a catch-all that excludes both.
select results_eq(
  $$select pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c03', null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c03', null),
           pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', null, array['c5c50000-0000-4000-8000-000000000c01', 'c5c50000-0000-4000-8000-000000000c03']::uuid[]), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', null, array['c5c50000-0000-4000-8000-000000000c01', 'c5c50000-0000-4000-8000-000000000c03']::uuid[])$$,
  $$values ('', '', '', '')$$,
  'R3-F1 deny (SA session): section c03 and the catch-all excluding c01 + c03 do not list the c01 shifts worked at a c03 detachment');
-- R3-B3: g8 (store e1, no own client, inherits c01 from its detachment d1; host d4 of c03) lists in c01 only.
select results_eq(
  $$select pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-06', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c01', null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-06', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c01', null),
           pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-06', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c03', null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-06', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c03', null),
           pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-06', '2026-06-06', null, array['c5c50000-0000-4000-8000-000000000c01', 'c5c50000-0000-4000-8000-000000000c03']::uuid[]), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e4']::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-06', '2026-06-06', null, array['c5c50000-0000-4000-8000-000000000c01', 'c5c50000-0000-4000-8000-000000000c03']::uuid[])$$,
  $$values ('2026-06-06:1/1/0', '8', '', '', '', '')$$,
  'R3-B3 (SA session): a store with no own client inherits its detachment''s client c01: listed there, not under the host c03, not in the catch-all excluding both');

-- ---- as the COVERING SA (f3: owns d2, covers d4 in June): covered read = no stores, the covered detachment ------------------------------------
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c5c50000-0000-4000-8000-0000000000a4"}', true);
set local role authenticated;
-- R3-B1: the covered read lists the cross-client rows in the stores' client section c01 (allow) and not in c03 (deny).
select results_eq(
  $$select pg_temp.byday('{}'::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c01', null), pg_temp.byguard('{}'::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c01', null),
           pg_temp.byday('{}'::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c03', null), pg_temp.byguard('{}'::uuid[], array['c5c50000-0000-4000-8000-0000000000d4']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c03', null)$$,
  $$values ('2026-06-05:1/1/0,2026-06-06:1/1/0', '7,8', '', '')$$,
  'R3-B1 (SA session): the covered read of a cross-client row lists it under the store''s client c01 and not under the host''s client c03');
-- R3-B2: the OWN read (the SA's own detachment d2, own stores e5 + e1) must not admit rows that sit at the covered d4 just because their store is the SA's.
select results_eq(
  $$select pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e5', 'c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c01', null),
           pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e5', 'c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-06-05', '2026-06-06', 'c5c50000-0000-4000-8000-000000000c01', null)$$,
  $$values ('', '')$$,
  'R3-B2 deny (SA session): a row with a detachment the SA does not own (covered d4) is not admitted through the SA''s store list');
reset role;

-- ---- two sites, one duty day (issue 405) -----------------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"c5c50000-0000-4000-8000-0000000000a2"}', true);
set local role authenticated;
select results_eq(
  $$select pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d1']::uuid[], '2026-06-10', '2026-06-10', null, null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d1']::uuid[], '2026-06-10', '2026-06-10', null, null)$$,
  $$values ('2026-06-10:1/0/1', '9')$$,
  'SA session: the UIR g9 filed at another SA''s site is hidden, so the day reads one short (why the app reads with the service role)');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select results_eq(
  $$select pg_temp.byday(array['c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d1']::uuid[], '2026-06-10', '2026-06-10', null, null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e1']::uuid[], array['c5c50000-0000-4000-8000-0000000000d1']::uuid[], '2026-06-10', '2026-06-10', null, null), pg_temp.byguard(array['c5c50000-0000-4000-8000-0000000000e1', 'c5c50000-0000-4000-8000-0000000000e2']::uuid[], array['c5c50000-0000-4000-8000-0000000000d1', 'c5c50000-0000-4000-8000-0000000000d2']::uuid[], '2026-06-10', '2026-06-10', null, null)$$,
  $$values ('2026-06-10:1/0/0', '', '10')$$,
  'service_role with the SA''s arrays: g9 is complete (both sites count); g10, on duty only at the other site, is not returned although he is short');
select results_eq(
  $$select pg_temp.byday('{}'::uuid[], '{}'::uuid[], '2026-06-10', '2026-06-10', null, null), pg_temp.byguard('{}'::uuid[], '{}'::uuid[], '2026-06-10', '2026-06-10', null, null)$$,
  $$values ('', '')$$,
  'service_role with empty scope arrays returns nothing');
reset role;

-- ---- catalog ---------------------------------------------------------------------------------------------------------------------------------
select ok(exists (select 1 from pg_proc where oid = 'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])'::regprocedure
                    and not prosecdef and provolatile = 's' and proconfig = array['search_path=public']),
  'uir_shortfall_by_day is SECURITY INVOKER, STABLE and pins search_path=public');
select ok(not has_function_privilege('anon', 'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])', 'execute')
      and has_function_privilege('authenticated', 'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])', 'execute')
      and has_function_privilege('service_role', 'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])', 'execute')
      and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])'::regprocedure and a.grantee = 0),
  'anon and PUBLIC have no EXECUTE; authenticated and service_role do');

select * from finish();
rollback;
