-- Discipline-case notice outbox (migration 20270215100000, continues eaglewatch-ph/eaglewatch#3416): three columns on guard_movement_reports, written by the notice delivery (service role) only; migration 20270215100200 adds two back-off columns (discipline_notice_attempts, discipline_notice_next_attempt_at) under the same guard and a partial index on notifications for the delivery's inbox check.
-- Allow: the service role stamps and claims. Deny: a session role that is given the table privilege anyway (the PR 8 revoke is the first layer, this trigger the second) cannot set or change the
-- columns on an INSERT or an UPDATE. Defaults: a new row is born owing (NULL), never stamped. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

insert into auth.users (id, email, aud, role) values ('a9a9a9a9-0000-4000-8000-0000000000a1', 'pgtap-dno-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-0000000000a1';
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP DNO Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values ('d9d9d9d9-0000-4000-8000-000000000001', 'pgTAP DNO D1', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id) values ('e9e9e9e9-0000-4000-8000-000000000001', 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001');
-- the row as the owner files it: a discipline-case request that owes the notice
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, rbtd_is_discipline_case, rbtd_violation_count)
  values ('b9b9b9b9-0000-4000-8000-000000000001', 'e9e9e9e9-0000-4000-8000-000000000001', 'd9d9d9d9-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-12-01', 'pending', 'a9a9a9a9-0000-4000-8000-0000000000a1', true, 2);

create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare n int;
begin execute p_sql; get diagnostics n = row_count; return 'ok:' || n; exception when others then return sqlstate || '|' || sqlerrm; end $f$;
grant execute on function pg_temp.try(text) to public;

-- catches a default left on the column: every new request would be born stamped and its notice never owed
select is((select discipline_notice_sent_at is null and discipline_notice_claim is null and discipline_notice_claimed_at is null from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'), true, 'a new row is born owing: the three columns are NULL');
select is((select count(*)::int from pg_attrdef d join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum where d.adrelid = 'public.guard_movement_reports'::regclass and a.attname like 'discipline_notice%' and a.attname <> 'discipline_notice_attempts'), 0, 'no default on the discipline_notice columns (attempts defaults to 0 on purpose: asserted below)');
-- catches a wrong default on the back-off columns: a row born with attempts > 0 or a future next attempt would never be swept
select is((select discipline_notice_attempts = 0 and discipline_notice_next_attempt_at is null from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'), true, 'a new row is born due: attempts 0, next_attempt_at NULL');
-- catches the inbox check staying a scan of notifications (issue 119): the partial index must exist, be valid and be partial on the discipline-case kind
select is((select count(*)::int from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = 'public.notifications'::regclass and c.relname = 'notifications_discipline_case_movement_idx' and i.indisvalid and pg_get_expr(i.indpred, i.indrelid) like '%movement_discipline_case_filed%'), 1, 'the partial notifications index for the delivery inbox check exists');
-- catches the historic backfill being lost (rows that exist when the migration runs would all become owed): the column was added with a stored value for existing rows
select is((select atthasmissing from pg_attribute where attrelid = 'public.guard_movement_reports'::regclass and attname = 'discipline_notice_sent_at'), true, 'existing rows read a stored sent_at (nothing historic is owed)');

-- allow: the service role claims and stamps (the delivery module and the sweep)
set local role service_role;
select is(pg_temp.try($$update public.guard_movement_reports set discipline_notice_claim = 'f9f9f9f9-0000-4000-8000-000000000001', discipline_notice_claimed_at = now() where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), 'ok:1', 'allow: service_role claims the row');
select is(pg_temp.try($$update public.guard_movement_reports set discipline_notice_sent_at = now(), discipline_notice_claim = null, discipline_notice_claimed_at = null where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), 'ok:1', 'allow: service_role stamps sent_at and clears the claim');
select is(pg_temp.try($$update public.guard_movement_reports set discipline_notice_attempts = 2, discipline_notice_next_attempt_at = now() + interval '30 minutes' where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), 'ok:1', 'allow: service_role records an unsuccessful attempt (attempts, next_attempt_at)');
reset role;
update public.guard_movement_reports set discipline_notice_sent_at = null, discipline_notice_attempts = 0, discipline_notice_next_attempt_at = null where id = 'b9b9b9b9-0000-4000-8000-000000000001';

-- deny, layer 1: a session role has no write privilege at all
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9a9a9a9-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select extensions.alike(pg_temp.try($$update public.guard_movement_reports set discipline_notice_sent_at = now() where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), '42501|%', 'deny: an authenticated UPDATE of sent_at is refused (no UPDATE privilege)');
reset role;

-- deny, layer 2: the trigger, with the privilege granted for the test only
grant insert, update on public.guard_movement_reports to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9a9a9a9-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select extensions.alike(pg_temp.try($$update public.guard_movement_reports set discipline_notice_sent_at = now() where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session UPDATE stamping sent_at is refused by the guard trigger (it would suppress the notice)');
select extensions.alike(pg_temp.try($$update public.guard_movement_reports set discipline_notice_claim = 'f9f9f9f9-0000-4000-8000-000000000002' where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session UPDATE setting the claim is refused');
select extensions.alike(pg_temp.try($$insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, rbtd_is_discipline_case, discipline_notice_sent_at)
  values ('b9b9b9b9-0000-4000-8000-000000000002', 'e9e9e9e9-0000-4000-8000-000000000001', 'd9d9d9d9-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-12-02', 'pending', 'a9a9a9a9-0000-4000-8000-0000000000a1', true, now())$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session INSERT pre-stamping sent_at is refused');
select extensions.alike(pg_temp.try($$update public.guard_movement_reports set discipline_notice_attempts = 5 where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session UPDATE changing attempts is refused');
select extensions.alike(pg_temp.try($$update public.guard_movement_reports set discipline_notice_next_attempt_at = now() + interval '1 day' where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session UPDATE pushing next_attempt_at out (it would hide the row from the sweep) is refused');
select extensions.alike(pg_temp.try($$insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, rbtd_is_discipline_case, discipline_notice_next_attempt_at)
  values ('b9b9b9b9-0000-4000-8000-000000000003', 'e9e9e9e9-0000-4000-8000-000000000001', 'd9d9d9d9-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-12-03', 'pending', 'a9a9a9a9-0000-4000-8000-0000000000a1', true, now() + interval '1 day')$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session INSERT with a future next_attempt_at is refused');
select extensions.alike(pg_temp.try($$insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, rbtd_is_discipline_case, discipline_notice_attempts)
  values ('b9b9b9b9-0000-4000-8000-000000000004', 'e9e9e9e9-0000-4000-8000-000000000001', 'd9d9d9d9-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-12-04', 'pending', 'a9a9a9a9-0000-4000-8000-0000000000a1', true, 3)$$), '42501|guard_movement_reports: the discipline notice columns%', 'deny: a session INSERT with attempts <> 0 is refused');
-- the positive arm: the same session writing another column is NOT stopped by this trigger (whatever the policies decide, it is not this refusal)
select extensions.unalike(pg_temp.try($$update public.guard_movement_reports set notes = 'x' where id = 'b9b9b9b9-0000-4000-8000-000000000001'$$), '%discipline notice columns%', 'a session UPDATE of an ordinary column is not refused by the guard trigger');
reset role;
revoke insert, update on public.guard_movement_reports from authenticated;
select is((select discipline_notice_sent_at is null and discipline_notice_claim is null and discipline_notice_attempts = 0 and discipline_notice_next_attempt_at is null from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'), true, 'the refused writes changed nothing');
select is(has_function_privilege('authenticated', 'public.guard_movement_reports_discipline_notice_guard()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_movement_reports_discipline_notice_guard()', 'EXECUTE'), false, 'the guard function is not executable by a session role');

select * from finish();
rollback;
