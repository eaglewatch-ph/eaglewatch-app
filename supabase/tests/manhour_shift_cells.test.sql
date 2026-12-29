-- manhour_shift_cells (migration 20270316100100): the duty hours Manhour Deviation compares, one entry per store, date and
-- shift. SECURITY INVOKER, so row-level security of dtr_entries decides what each caller gets. Run as the REAL session roles
-- by `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('26290000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('26290000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('26290000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
-- the call every role makes: stores A, B and C (no duty), 11-11..11-12
create function pg_temp.cells() returns jsonb language sql stable as $$
  select public.manhour_shift_cells(array[pg_temp.d(1), pg_temp.d(2), pg_temp.d(3)], '2026-11-11', '2026-11-12') $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.cells() to public;

-- 1 admin · 2 SA of A · 3 guard · 4 SA of B only
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-msc-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 4) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['sa'],    status = 'active' where id in (pg_temp.u(2), pg_temp.u(4));
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(3);

insert into public.detachments (id, name, area, city, start_date)
select pg_temp.d(n), 'pgTAP MSC ' || n, 'NCR', 'Pgtap City', '2025-01-01' from generate_series(1, 3) n;
insert into public.employees (id, employee_type, status, user_id)
select pg_temp.e(n), case when n = 3 then 'guard' else 'sa' end, 'on_duty', pg_temp.u(n) from generate_series(2, 4) n;
insert into public.employees (id, employee_type, status) select pg_temp.e(n), 'guard', 'on_duty' from generate_series(21, 27) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(4), 'Security Assistant');

-- Triggers off for fixtures only (the DTR derivation triggers would rewrite the rows).
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, shift, status, time_in, time_out, hours_rendered) values
  -- A, 11-11 DS: two filed duties. NS: one filed, one still owing its end report.
  (pg_temp.e(21), pg_temp.d(1), '2026-11-11', 'DS', 'present', '2026-11-11 07:00+08', '2026-11-11 19:00+08', 12),
  (pg_temp.e(22), pg_temp.d(1), '2026-11-11', 'DS', 'present', '2026-11-11 07:00+08', '2026-11-11 15:30+08', 8.5),
  (pg_temp.e(23), pg_temp.d(1), '2026-11-11', 'NS', 'present', '2026-11-11 19:00+08', '2026-11-12 07:00+08', 12),
  (pg_temp.e(24), pg_temp.d(1), '2026-11-11', 'NS', 'present', '2026-11-11 19:00+08', null, null),
  -- A, 11-12 NS: a leave and an ended duty without hours are not open. A row with no shift and one outside the period.
  (pg_temp.e(21), pg_temp.d(1), '2026-11-12', 'NS', 'leave',   '2026-11-12 19:00+08', null, null),
  (pg_temp.e(22), pg_temp.d(1), '2026-11-12', 'NS', 'present', '2026-11-12 19:00+08', '2026-11-13 07:00+08', null),
  (pg_temp.e(25), pg_temp.d(1), '2026-11-12', null, 'present', '2026-11-12 07:00+08', null, 12),
  (pg_temp.e(26), pg_temp.d(1), '2026-11-13', 'DS', 'present', '2026-11-13 07:00+08', null, 12),
  -- B
  (pg_temp.e(27), pg_temp.d(2), '2026-11-11', 'DS', 'present', '2026-11-11 07:00+08', '2026-11-11 19:00+08', 12);
set local session_replication_role = origin;

set local role authenticated;

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
select is(pg_temp.cells() -> pg_temp.d(1)::text,
          '[["2026-11-11","DS",20.5,false],["2026-11-11","NS",12,true],["2026-11-12","NS",0,false]]'::jsonb,
          'admin tier: one entry per date and shift, filed hours summed, open only where an end report is owed');
select is((select string_agg(right(k, 1), ',' order by k) from jsonb_object_keys(pg_temp.cells()) k), '1,2',
          'admin tier: every store with duty, none for a store without');

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.cells() -> pg_temp.d(1)::text,
          '[["2026-11-11","DS",20.5,false],["2026-11-11","NS",12,true],["2026-11-12","NS",0,false]]'::jsonb,
          'SA with the store in scope: the same cells');
select ok(not pg_temp.cells() ? pg_temp.d(2)::text, 'SA without the store: no key for it');

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(4), 'role', 'authenticated')::text, true);
select ok(not pg_temp.cells() ? pg_temp.d(1)::text, 'SA of another store: no key for A');

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(3), 'role', 'authenticated')::text, true);
select is(pg_temp.cells(), '{}'::jsonb, 'guard: no store at all');

reset role;
set local role anon;
select throws_ok('select public.manhour_shift_cells(array[]::uuid[], ''2026-11-11'', ''2026-11-12'')', '42501', null,
                 'anon cannot execute');

select * from finish();
rollback;
