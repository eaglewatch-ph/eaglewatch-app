-- #3210 R2-B1: pgTAP for the closed-payroll-period refusal inside resolve_dtr_conflict (supabase/migrations/20270123100100_dtr_resolve_period_open_start_db.sql, part 1), run by `supabase test db`.
-- The RPC's only grant is service_role, so it is called as service_role with an explicit actor (the app has already required an active supervisor / admin). Everything rolls back; synthetic fixtures only (ids d5...).
-- The close-vs-resolve race (the period closing between the app's read and the RPC) is proved by scripts/sql-arms/20270123100100-dtr-resolve-period-open-start-db.mjs; this file is the allow / deny pair under the real schema.
-- Since #3250 (migration 20270211100100) the RPC also judges the actor's authority over the site and date (an active profile; an admin-tier actor with the Manhour edit right; any other actor with the
-- supervisor role and an assignment at the site or a covering window that holds the date): 42501 dtr_resolve_not_authorised, the hint says which rule. The deny cases run before the allow cases on guard 2's
-- open-period conflict, so a missing check would really write there. The late re-read (a role change DURING the save) is proved cross-session by scripts/sql-arms/20270211100100-dtr-resolve-actor-authority-race.mjs.
-- Why each assertion exists (the production failure it catches): see the "FAILS IF" line above it.
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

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

-- the outcome of one resolve as service_role: 'ok', or sqlstate|message|hint of the refusal (the call's own writes roll back with the refusal)
create function pg_temp.try(p_actor uuid, p_g uuid, p_det uuid, p_dar uuid, p_tok text) returns text language plpgsql as $$
declare v_state text; v_msg text; v_hint text;
begin
  perform public.resolve_dtr_conflict(p_g, date '2026-09-14', p_det, p_dar, 'use_soundoff', p_actor, p_tok::jsonb, null);
  return 'ok';
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text, v_hint = pg_exception_hint;
  return v_state || '|' || v_msg || '|' || coalesce(v_hint, '');
end $$;

-- actors: 1 admin (admin tier, operations classification: may edit Manhour) · 2 supervisor (assigned at site A, covering site B for the month) · 3 SA only (assigned at B, no supervisor role)
-- 4 admin whose only classification is write-restricted on Manhour · 5 supervisor assigned at A only · 6 supervisor whose coverage of B is revoked · 7 former admin, now a guard, still assigned at B
-- 8 admin-tier profile that is pending · 9 supervisor assigned at B (the allow case) · 10 supervisor whose coverage of B ended before the date
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-dr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 10) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
delete from public.admin_section_restrictions where section_key = 'manhour';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'manhour', 'write');
update public.profiles set roles = array['admin'], admin_classifications = array['operations'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['supervisor'], status = 'active' where id in (pg_temp.u(2), pg_temp.u(5), pg_temp.u(6), pg_temp.u(9), pg_temp.u(10));
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(3);
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = pg_temp.u(4);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(7);
update public.profiles set roles = array['admin'], admin_classifications = array['operations'], status = 'pending' where id = pg_temp.u(8);
-- site A (batch 1) and site B (batch 2), both DAR-owned from 2026-01-01
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values
  ('d5700000-0000-4000-8000-000000000001', 9931, 1, 31, 1, 1), ('d5700000-0000-4000-8000-000000000002', 9932, 1, 31, 1, 1);
insert into public.detachments (id, name, area, city, start_date, is_dar_enabled, dar_owns_hours_from, batch_id) values
  (pg_temp.d(1), 'ZZ DR Site A', 'NCR', 'Test', '2025-01-01', true, '2026-01-01', 'd5700000-0000-4000-8000-000000000001'),
  (pg_temp.d(2), 'ZZ DR Site B', 'NCR', 'Test', '2025-01-01', true, '2026-01-01', 'd5700000-0000-4000-8000-000000000002');
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values
  (pg_temp.p(1), pg_temp.d(1), 'ZA', 'ZZ DR A post', 1), (pg_temp.p(2), pg_temp.d(2), 'ZB', 'ZZ DR B post', 1), (pg_temp.p(3), pg_temp.d(2), 'ZC', 'ZZ DR B post 2', 2);
insert into public.employees (id, employee_type, status, full_name) select pg_temp.g(n), 'guard', 'on_duty', 'ZZ DR Guard ' || n from generate_series(1, 2) n;
-- the actors' own employee rows (g(3) .. g(9)) and a third guard (g(10)) for the allow case
insert into public.employees (id, employee_type, status, full_name, user_id) values
  (pg_temp.g(3), 'guard', 'on_duty', 'ZZ DR Actor 2', pg_temp.u(2)), (pg_temp.g(4), 'sa', 'on_duty', 'ZZ DR Actor 3', pg_temp.u(3)), (pg_temp.g(5), 'guard', 'on_duty', 'ZZ DR Actor 5', pg_temp.u(5)),
  (pg_temp.g(6), 'guard', 'on_duty', 'ZZ DR Actor 6', pg_temp.u(6)), (pg_temp.g(7), 'guard', 'on_duty', 'ZZ DR Actor 7', pg_temp.u(7)), (pg_temp.g(8), 'guard', 'on_duty', 'ZZ DR Actor 9', pg_temp.u(9)),
  (pg_temp.g(9), 'guard', 'on_duty', 'ZZ DR Actor 10', pg_temp.u(10));
insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(10), 'guard', 'on_duty', 'ZZ DR Guard 10');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  (pg_temp.d(1), pg_temp.g(3)), (pg_temp.d(2), pg_temp.g(4)), (pg_temp.d(1), pg_temp.g(5)), (pg_temp.d(2), pg_temp.g(7)), (pg_temp.d(2), pg_temp.g(8));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(2), pg_temp.g(3), '2026-09-01', '2026-09-30', null),
  (pg_temp.d(2), pg_temp.g(6), '2026-09-01', '2026-09-30', now()),
  (pg_temp.d(2), pg_temp.g(9), '2026-09-01', '2026-09-10', null);
-- guard 1 at A and guard 2 at B on 2026-09-14: the DAR line says 08:00-20:00, the guard's sound-off says 08:00-22:00 (a conflict the office can resolve). Built while every period is still open.
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted) values
  (pg_temp.e(1), pg_temp.d(1), pg_temp.p(1), '2026-09-14', 'DS', pg_temp.g(1), '2026-09-14 08:00+08', '2026-09-14 20:00+08', 'present', 'submitted'),
  (pg_temp.e(2), pg_temp.d(2), pg_temp.p(2), '2026-09-14', 'DS', pg_temp.g(2), '2026-09-14 08:00+08', '2026-09-14 20:00+08', 'present', 'submitted'),
  (pg_temp.e(3), pg_temp.d(2), pg_temp.p(3), '2026-09-14', 'DS', pg_temp.g(10), '2026-09-14 08:00+08', '2026-09-14 20:00+08', 'present', 'submitted');
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.g(1), pg_temp.u(2), pg_temp.d(1), 'DS', 'start', '2026-09-14 08:00+08', null), (pg_temp.g(1), pg_temp.u(2), pg_temp.d(1), 'DS', 'end', '2026-09-14 22:00+08', 14),
  (pg_temp.g(2), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', '2026-09-14 08:00+08', null), (pg_temp.g(2), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', '2026-09-14 22:00+08', 14),
  (pg_temp.g(10), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', '2026-09-14 08:00+08', null), (pg_temp.g(10), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', '2026-09-14 22:00+08', 14);
-- A's period for the day is CLOSED, B's is open (the same dates, different batch)
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('ZZ-DR-A-closed', '2026-09-01', '2026-09-30', 'd5700000-0000-4000-8000-000000000001', 'closed'),
  ('ZZ-DR-B-open', '2026-09-01', '2026-09-30', 'd5700000-0000-4000-8000-000000000002', 'open');
select set_config('dr.tok1', pg_temp.token(pg_temp.g(1), pg_temp.d(1)), true);
select set_config('dr.tok2', pg_temp.token(pg_temp.g(2), pg_temp.d(2)), true);
select set_config('dr.tok3', pg_temp.token(pg_temp.g(10), pg_temp.d(2)), true);
select set_config('dr.snap1', pg_temp.snap(pg_temp.g(1))::text, true);
select set_config('dr.snap2', pg_temp.snap(pg_temp.g(2))::text, true);

set local role service_role;
-- FAILS IF a supervisor's resolve of a CLOSED-period day amends the DAR line (the app's period read and this RPC are separate requests: a close in between was written over)
select throws_ok(format($q$ select public.resolve_dtr_conflict(%L, date '2026-09-14', %L, %L, 'use_soundoff', %L, current_setting('dr.tok1')::jsonb, null) $q$, pg_temp.g(1), pg_temp.d(1), pg_temp.e(1), pg_temp.u(2)),
  'P0001', 'Payroll period is closed for this date.', 'deny: a non-admin actor resolving a conflict in a CLOSED payroll period is refused P0001');
reset role;
-- FAILS IF the refused resolve left a half write (an amended DAR line, a moved DTR cell or a resolution row)
select is(pg_temp.snap(pg_temp.g(1)), current_setting('dr.snap1')::jsonb, 'deny: the refused resolve changed nothing (DAR line, DTR cell and resolution rows as before)');
set local role service_role;
-- The deny cases of #3250, all on guard 2's conflict at site B (open period: a missing check would write). Each answers sqlstate | message | hint.
-- FAILS IF an admin whose classification is write-restricted on Manhour can still amend the DAR through the RPC (the app's requireSectionEdit('manhour') is a separate request, stripped or stale by the time of the write)
select is(pg_temp.try(pg_temp.u(4), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|manhour', 'deny: an admin without the Manhour edit right is refused (hint manhour)');
-- FAILS IF an active supervisor with a site assignment elsewhere only (no assignment or coverage at B) can resolve at B
select is(pg_temp.try(pg_temp.u(5), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|coverage', 'deny: a supervisor with no assignment or coverage at this site is refused (hint coverage)');
-- FAILS IF a revoked coverage window still admits the covering supervisor
select is(pg_temp.try(pg_temp.u(6), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|coverage', 'deny: a supervisor whose coverage was revoked is refused');
-- FAILS IF a coverage window that ended before the work date still admits the covering supervisor
select is(pg_temp.try(pg_temp.u(10), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|coverage', 'deny: a supervisor whose coverage ended before the date is refused');
-- FAILS IF a former admin, now a plain guard login, whose site assignment survived can still pick paid hours (the issue case: the role is stripped while the save is under way)
select is(pg_temp.try(pg_temp.u(7), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|coverage', 'deny: a former admin who is now a guard is refused');
-- FAILS IF an admin-tier profile that is not active (pending, deactivated) is treated as an admin
select is(pg_temp.try(pg_temp.u(8), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|inactive', 'deny: an admin-tier profile that is not active is refused (hint inactive)');
-- FAILS IF a Security Assistant assigned at the site, without the supervisor role, is admitted by the assignment alone
select is(pg_temp.try(pg_temp.u(3), pg_temp.g(2), pg_temp.d(2), pg_temp.e(2), current_setting('dr.tok2')), '42501|dtr_resolve_not_authorised|coverage', 'deny: an SA account without the supervisor role is refused');
reset role;
-- FAILS IF one of the refused resolves left a half write (an amended DAR line, a moved DTR cell or a resolution row)
select is(pg_temp.snap(pg_temp.g(2)), current_setting('dr.snap2')::jsonb, 'deny: the refused resolves changed nothing (DAR line, DTR cell and resolution rows as before)');
set local role service_role;
-- FAILS IF the closed-period refusal also binds an admin-tier actor (the app's own exemption: an admin may correct a closed day)
select ok((select public.resolve_dtr_conflict(pg_temp.g(1), date '2026-09-14', pg_temp.d(1), pg_temp.e(1), 'use_soundoff', pg_temp.u(1), current_setting('dr.tok1')::jsonb, null)) ->> 'resolution_id' is not null,
  'allow: an admin-tier actor resolves the same closed-period conflict');
-- FAILS IF the authority check refuses every supervisor whose site assignment is the only right they hold (no coverage window)
select ok((select public.resolve_dtr_conflict(pg_temp.g(10), date '2026-09-14', pg_temp.d(2), pg_temp.e(3), 'use_soundoff', pg_temp.u(9), current_setting('dr.tok3')::jsonb, null)) ->> 'resolution_id' is not null,
  'allow: a supervisor assigned at the site resolves a conflict there (no coverage row)');
-- FAILS IF the new period check refuses every non-admin (an OPEN period must still let a supervisor resolve)
select ok((select public.resolve_dtr_conflict(pg_temp.g(2), date '2026-09-14', pg_temp.d(2), pg_temp.e(2), 'use_soundoff', pg_temp.u(2), current_setting('dr.tok2')::jsonb, null)) ->> 'resolution_id' is not null,
  'allow: a non-admin actor resolves a conflict in an OPEN payroll period');
reset role;

select * from finish();
rollback;
