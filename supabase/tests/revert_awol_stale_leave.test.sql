-- revert_awol_unverified must restore a leave the AWOL was filed over only while something still holds it (a request or a Movements-page entry), as bulk_undo_guard_movement_rows does:
-- decided through gm_leave_restore_decision BEFORE the closed-store and licence steps, the decision's source kept in the note. Synthetic fixtures only; everything rolls back.
-- Catches: a guard put back on a vacation nothing holds any more (the request was cancelled after the AWOL was applied over it), noted as backed.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

insert into auth.users (id, email, aud, role) values ('b5b5b5b5-0000-4000-8000-0000000000a1', 'pgtap-ras@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c4c4c4c4-0000-4000-8000-000000000001', 'pgTAP RAS Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d4d4d4d4-0000-4000-8000-000000000001', 'pgTAP RAS D1', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01');
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e4e4e4e4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('b4b4b4b4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.st(n int) returns text language sql as $f$ select status from public.employees where id = pg_temp.g(n) $f$;
-- guard n: on duty, a vacation entry (movement n) applied over it, then the AWOL (movement n + 100) applied over the vacation (prior_status on_vacation_leave)
create function pg_temp.mk(n int) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', 'on_duty', 'd4d4d4d4-0000-4000-8000-000000000001');
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, submitted_by, review_status, applied_to_status, prior_status, prior_detachment_id)
  values (pg_temp.m(n), pg_temp.g(n), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_vacation_leave', '2026-11-01', '2026-11-30', 'b5b5b5b5-0000-4000-8000-0000000000a1', 'acknowledged', true, 'on_duty', 'd4d4d4d4-0000-4000-8000-000000000001');
  update public.employees set status = 'on_vacation_leave' where id = pg_temp.g(n);
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, submitted_by, review_status, applied_to_status, prior_status, prior_detachment_id, notes)
  values (pg_temp.m(n + 100), pg_temp.g(n), 'd4d4d4d4-0000-4000-8000-000000000001', 'awol_unverified', '2026-11-10', 'b5b5b5b5-0000-4000-8000-0000000000a1', 'acknowledged', true, 'on_vacation_leave', 'd4d4d4d4-0000-4000-8000-000000000001', 'pgtap awol');
  update public.employees set status = 'awol_unverified' where id = pg_temp.g(n);
end $f$;

select pg_temp.mk(1);   -- stale: the vacation entry is then cancelled, nothing holds the leave
select pg_temp.mk(2);   -- held: the vacation entry stays live
update public.guard_movement_reports set review_status = 'cancelled', applied_to_status = false, cancelled_at = now() where id = pg_temp.m(1);

select is(pg_temp.st(1), 'awol_unverified', 'setup: both guards are on AWOL');
select is(public.revert_awol_unverified(pg_temp.m(101)), true, 'DENY side: the revert of the AWOL over a leave nothing holds goes through');
select is(pg_temp.st(1), 'on_duty', 'DENY: the guard goes on duty, not back onto a vacation nothing holds');
select is((select count(*)::int from public.gm_leave_restore_note n where n.status_audit_id = (select max(s.id) from public.employees_status_audit s where s.employee_id = pg_temp.g(1)) and n.source = 'backed'), 0, 'DENY: no note says a vacation was backed');
select is(public.revert_awol_unverified(pg_temp.m(102)), true, 'ALLOW side: the revert of the AWOL over a leave a live entry still holds goes through');
select is(pg_temp.st(2), 'on_vacation_leave', 'ALLOW: the guard goes back onto the vacation the entry still holds');
select is((select n.source from public.gm_leave_restore_note n where n.status_audit_id = (select max(s.id) from public.employees_status_audit s where s.employee_id = pg_temp.g(2))), 'backed', 'ALLOW: the note records the decision''s source (backed)');

select * from finish();
rollback;
