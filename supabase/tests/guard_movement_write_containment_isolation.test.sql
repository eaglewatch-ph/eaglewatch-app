-- #2900 PR 0 (migration 20270121130000_movement_write_containment.sql, round-2 R2-B2): the two narrowed insert shapes of gm_admin_insert_allowed lock the guard row and then check the
-- guard's history. That only works under READ COMMITTED: under REPEATABLE READ / SERIALIZABLE a second filer keeps the snapshot it took BEFORE the lock wait (the first filer only
-- locked the row, so no serialization error), and could pass the empty-history / open-loan check, so two filings both commit. The function refuses such a transaction (P0001) before the lock.
-- Its OWN file because the isolation level can only be set before the first query of a transaction; the READ COMMITTED paths are proved by guard_movement_write_containment.test.sql.
-- Same shape as mcdo_import_commit_isolation.test.sql. Synthetic fixtures only; everything rolls back.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(9);

select is(current_setting('transaction_isolation'), 'repeatable read', 'setup: this file runs under REPEATABLE READ');

-- ---- users: a Deployment editor, an HR-only editor, a Manhour-only editor
insert into auth.users (id, email, aud, role) values
  ('a1a1a1a1-0000-4000-8000-0000000000a1', 'pgtap-gwci-dep@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a3', 'pgtap-gwci-hr@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a4', 'pgtap-gwci-mh@pgtap.invalid',  'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'],      status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], admin_classifications = array['manhour'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a4';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('hr', 'deployment', 'write'), ('hr', 'manhour', 'write'),
  ('manhour', 'deployment', 'write'), ('manhour', 'human-resources', 'write');

insert into public.clients (id, name) values ('c1c1c1c1-0000-4000-8000-000000000001', 'pgTAP GWCI Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1d1d1d1-0000-4000-8000-000000000001', 'pgTAP GWCI D1', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1d1d1d1-0000-4000-8000-000000000003', 'pgTAP GWCI D3', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values ('b1b1b1b1-0000-4000-8000-000000000003', 'd1d1d1d1-0000-4000-8000-000000000003', 'P1', 'Post 1');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e1e1e1e1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('d1d1d1d1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
create function pg_temp.as_user(p_n int) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a' || p_n || '","role":"authenticated"}', true) $f$;
create function pg_temp.uid(p_n int) returns uuid language sql immutable as $f$ select ('a1a1a1a1-0000-4000-8000-0000000000a' || p_n)::uuid $f$;
-- run a statement as the current role: 'ok:<rows>' or the SQLSTATE, and roll its own writes back on a raise
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare n int;
begin execute p_sql; get diagnostics n = row_count; return 'ok:' || n;
exception when others then return sqlstate; end $f$;
create function pg_temp.ins(p_guard uuid, p_det uuid, p_type text, p_review text, p_applied boolean, p_prior_status text, p_prior_det uuid, p_sub int, p_rev int, p_eff date, p_to uuid default null)
returns text language sql as $f$
  select pg_temp.try(format($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, prior_status, prior_detachment_id, submitted_by, reviewer_id, effective_date, borrowed_to_detachment_id)
    values (%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L)$q$, p_guard, p_det, p_type, p_review, p_applied, p_prior_status, p_prior_det, pg_temp.uid(p_sub), case when p_rev is null then null else pg_temp.uid(p_rev) end, p_eff, p_to)) $f$;
create temp table t_s(k text primary key, v text);
grant all on t_s to authenticated;

-- guards 1 (HR shape), 2 (Manhour loan), 3 (Deployment editor), 4 (single filing), 5 (bulk filing), all fresh, on duty at D1 and with NO movement; a DAR entry at D3 for today (the loan's destination)
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(1, 5) n;
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  values ('d2d2d2d2-0000-4000-8000-000000000001', pg_temp.d(3), 'b1b1b1b1-0000-4000-8000-000000000003', pg_temp.today(), 'DS', 'present', 'draft');

set local role authenticated;
select pg_temp.as_user(3);
insert into t_s values ('hr_rr', pg_temp.ins(pg_temp.g(1), pg_temp.d(1), 'new_guard', 'acknowledged', true, null, null, 3, 3, pg_temp.today()));
select pg_temp.as_user(4);
insert into t_s values ('mh_rr', pg_temp.ins(pg_temp.g(2), pg_temp.d(1), 'on_duty_borrowed', 'borrowed', true, 'on_duty', pg_temp.d(1), 4, 4, pg_temp.today(), pg_temp.d(3)));
select pg_temp.as_user(1);
insert into t_s values ('dep_rr', pg_temp.ins(pg_temp.g(3), pg_temp.d(1), 'assignment_order', 'acknowledged', true, 'on_duty', pg_temp.d(1), 1, 1, pg_temp.today()));
insert into t_s values ('bulk_rr', pg_temp.try(format($q$select * from public.bulk_apply_guard_movement(array[%L]::uuid[], 'assignment_order', %L, null, %L, null)$q$, pg_temp.g(5), pg_temp.today(), pg_temp.d(1))));
insert into t_s values ('file_rr', pg_temp.try(format($q$select public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', %L, 'movement_type', 'assignment_order', 'detachment_id', %L, 'effective_date', %L), 'expected_status', 'on_duty'))$q$, pg_temp.g(4), pg_temp.d(1), pg_temp.today())));
reset role;

select is((select v from t_s where k = 'file_rr'), 'P0001', 'deny, R1-B3: under REPEATABLE READ the single filing is refused (P0001) before any lock (catches a filing reading a guard''s tags on a snapshot older than its lock and missing a blocking tag committed meanwhile)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(4)), 0, 'REPEATABLE READ: ... and the refused filing wrote no movement');
select is((select v from t_s where k = 'hr_rr'), '42501', '#2900 PR 8: under REPEATABLE READ the HR editor''s direct new_guard insert is refused outright (42501; the HR shape is gone from the helper and the table grant with it, so no isolation-dependent check is left to bypass; hr_create_employee_v2 owns the create)');
select is((select v from t_s where k = 'mh_rr'), '42501', '#2900 PR 5: under REPEATABLE READ the Manhour editor''s direct loan insert is refused outright (42501; the Manhour shape is gone, so no isolation-dependent check is left to bypass)');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(1), pg_temp.g(2))), 0, 'REPEATABLE READ: ... and neither refused insert wrote a movement');
select is((select v from t_s where k = 'dep_rr'), '42501', 'deny, R2-B2 / PR 8: under REPEATABLE READ a Deployment editor''s direct applied assignment-order insert is refused outright (42501: no session INSERT privilege, so the helper''s snapshot check is no longer reachable from a session; the filing core''s P0001 is the file_rr case above)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(3)), 0, 'REPEATABLE READ: ... and the refused Deployment-editor insert wrote no movement');
select is((select v from t_s where k = 'bulk_rr'), 'P0001', 'deny, R2-B3: under REPEATABLE READ the bulk assignment order is refused (P0001) before any guard lock, and wrote nothing');

select * from finish();
rollback;
