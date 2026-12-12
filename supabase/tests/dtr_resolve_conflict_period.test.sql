-- #3210 R2-B1: pgTAP for the closed-payroll-period refusal inside resolve_dtr_conflict (supabase/migrations/20270123100100_dtr_resolve_period_open_start_db.sql, part 1), run by `supabase test db`.
-- The RPC's only grant is service_role, so it is called as service_role with an explicit actor (the app has already required an active supervisor / admin). Everything rolls back; synthetic fixtures only (ids d5...).
-- The close-vs-resolve race (the period closing between the app's read and the RPC) is proved by scripts/sql-arms/20270123100100-dtr-resolve-period-open-start-db.mjs; this file is the allow / deny pair under the real schema.
-- Why each assertion exists (the production failure it catches): see the "FAILS IF" line above it.
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('d5100000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('d5200000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('d5400000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.p(n int) returns uuid language sql immutable as $$ select ('d5500000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('d5600000-0000-4000-8000-0000000e' || lpad(n::text, 4, '0'))::uuid $$;
-- the token the DMC panel would send for the guard's cell: the cell's updated_at plus the sound-off session as soundoff_sessions_for reads it
create function pg_temp.token(p_g uuid, p_det uuid) returns text language sql as $$
  select jsonb_build_object('cell_updated_at', c.updated_at, 'start_at', s.start_at, 'end_at', s.end_at, 'is_day_off', s.is_day_off, 'hours', s.hours_rendered)::text
    from public.dtr_entries c, public.soundoff_sessions_for(array[p_det], date '2026-09-14', date '2026-09-14') s
   where c.guard_id = p_g and c.work_date = date '2026-09-14' and s.guard_id = p_g $$;
-- everything a refused resolve must leave alone: the DAR line, the DTR cell, the resolution rows
create function pg_temp.snap(p_g uuid) returns jsonb language sql as $$
  select jsonb_build_object('dar', (select to_jsonb(x) from public.dar_entries x where x.guard_id = p_g and x.work_date = date '2026-09-14'),
                            'cell', (select to_jsonb(c) from public.dtr_entries c where c.guard_id = p_g and c.work_date = date '2026-09-14'),
                            'resolutions', (select count(*) from public.dtr_conflict_resolutions r where r.guard_id = p_g)) $$;

-- actors: 1 admin (admin tier), 2 supervisor, 3 SA
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-dr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(3);
-- site A (batch 1) and site B (batch 2), both DAR-owned from 2026-01-01
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values
  ('d5700000-0000-4000-8000-000000000001', 9931, 1, 31, 1, 1), ('d5700000-0000-4000-8000-000000000002', 9932, 1, 31, 1, 1);
insert into public.detachments (id, name, area, city, start_date, is_dar_enabled, dar_owns_hours_from, batch_id) values
  (pg_temp.d(1), 'ZZ DR Site A', 'NCR', 'Test', '2025-01-01', true, '2026-01-01', 'd5700000-0000-4000-8000-000000000001'),
  (pg_temp.d(2), 'ZZ DR Site B', 'NCR', 'Test', '2025-01-01', true, '2026-01-01', 'd5700000-0000-4000-8000-000000000002');
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values
  (pg_temp.p(1), pg_temp.d(1), 'ZA', 'ZZ DR A post', 1), (pg_temp.p(2), pg_temp.d(2), 'ZB', 'ZZ DR B post', 1);
insert into public.employees (id, employee_type, status, full_name) select pg_temp.g(n), 'guard', 'on_duty', 'ZZ DR Guard ' || n from generate_series(1, 2) n;
-- guard 1 at A and guard 2 at B on 2026-09-14: the DAR line says 08:00-20:00, the guard's sound-off says 08:00-22:00 (a conflict the office can resolve). Built while every period is still open.
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted) values
  (pg_temp.e(1), pg_temp.d(1), pg_temp.p(1), '2026-09-14', 'DS', pg_temp.g(1), '2026-09-14 08:00+08', '2026-09-14 20:00+08', 'present', 'submitted'),
  (pg_temp.e(2), pg_temp.d(2), pg_temp.p(2), '2026-09-14', 'DS', pg_temp.g(2), '2026-09-14 08:00+08', '2026-09-14 20:00+08', 'present', 'submitted');
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.g(1), pg_temp.u(2), pg_temp.d(1), 'DS', 'start', '2026-09-14 08:00+08', null), (pg_temp.g(1), pg_temp.u(2), pg_temp.d(1), 'DS', 'end', '2026-09-14 22:00+08', 14),
  (pg_temp.g(2), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', '2026-09-14 08:00+08', null), (pg_temp.g(2), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', '2026-09-14 22:00+08', 14);
-- A's period for the day is CLOSED, B's is open (the same dates, different batch)
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('ZZ-DR-A-closed', '2026-09-01', '2026-09-30', 'd5700000-0000-4000-8000-000000000001', 'closed'),
  ('ZZ-DR-B-open', '2026-09-01', '2026-09-30', 'd5700000-0000-4000-8000-000000000002', 'open');
select set_config('dr.tok1', pg_temp.token(pg_temp.g(1), pg_temp.d(1)), true);
select set_config('dr.tok2', pg_temp.token(pg_temp.g(2), pg_temp.d(2)), true);
select set_config('dr.snap1', pg_temp.snap(pg_temp.g(1))::text, true);

set local role service_role;
-- FAILS IF a supervisor's resolve of a CLOSED-period day amends the DAR line (the app's period read and this RPC are separate requests: a close in between was written over)
select throws_ok(format($q$ select public.resolve_dtr_conflict(%L, date '2026-09-14', %L, %L, 'use_soundoff', %L, current_setting('dr.tok1')::jsonb, null) $q$, pg_temp.g(1), pg_temp.d(1), pg_temp.e(1), pg_temp.u(2)),
  'P0001', 'Payroll period is closed for this date.', 'deny: a non-admin actor resolving a conflict in a CLOSED payroll period is refused P0001');
reset role;
-- FAILS IF the refused resolve left a half write (an amended DAR line, a moved DTR cell or a resolution row)
select is(pg_temp.snap(pg_temp.g(1)), current_setting('dr.snap1')::jsonb, 'deny: the refused resolve changed nothing (DAR line, DTR cell and resolution rows as before)');
set local role service_role;
-- FAILS IF the closed-period refusal also binds an admin-tier actor (the app's own exemption: an admin may correct a closed day)
select ok((select public.resolve_dtr_conflict(pg_temp.g(1), date '2026-09-14', pg_temp.d(1), pg_temp.e(1), 'use_soundoff', pg_temp.u(1), current_setting('dr.tok1')::jsonb, null)) ->> 'resolution_id' is not null,
  'allow: an admin-tier actor resolves the same closed-period conflict');
-- FAILS IF the new period check refuses every non-admin (an OPEN period must still let a supervisor resolve)
select ok((select public.resolve_dtr_conflict(pg_temp.g(2), date '2026-09-14', pg_temp.d(2), pg_temp.e(2), 'use_soundoff', pg_temp.u(2), current_setting('dr.tok2')::jsonb, null)) ->> 'resolution_id' is not null,
  'allow: a non-admin actor resolves a conflict in an OPEN payroll period');
reset role;

select * from finish();
rollback;
