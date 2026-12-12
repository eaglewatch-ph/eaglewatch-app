-- #2900 PR 0 (migration 20270121130000_movement_write_containment.sql): an admin without Deployment edit cannot rewrite, delete or hand-insert applied guard movements,
-- and cannot restore a guard request that already materialized a movement. Real session roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
-- Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- ---- users: a Deployment editor, a read-only-Deployment admin, an HR-only editor, a Manhour-only editor, and an ACTIVE supervisor with a leftover unrestricted classification (F1)
insert into auth.users (id, email, aud, role) values
  ('a1a1a1a1-0000-4000-8000-0000000000a1', 'pgtap-gwc-dep@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a2', 'pgtap-gwc-ro@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a3', 'pgtap-gwc-hr@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a4', 'pgtap-gwc-mh@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a5', 'pgtap-gwc-sup@pgtap.invalid',  'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'],         status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], admin_classifications = array['manhour'],    status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a5';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'write'), ('accounting', 'human-resources', 'write'), ('accounting', 'manhour', 'write'),
  ('hr', 'deployment', 'write'), ('hr', 'manhour', 'write'),
  ('manhour', 'deployment', 'write'), ('manhour', 'human-resources', 'write');

insert into public.clients (id, name) values ('c1c1c1c1-0000-4000-8000-000000000001', 'pgTAP GWC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1d1d1d1-0000-4000-8000-000000000001', 'pgTAP GWC D1', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1d1d1d1-0000-4000-8000-000000000002', 'pgTAP GWC D2', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1d1d1d1-0000-4000-8000-000000000003', 'pgTAP GWC D3', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values ('b1b1b1b1-0000-4000-8000-000000000003', 'd1d1d1d1-0000-4000-8000-000000000003', 'P1', 'Post 1');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e1e1e1e1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f1f1f1f1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mid(n int) returns uuid language sql immutable as $f$ select ('b2b2b2b2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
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
-- a direct movement insert; every column the policy looks at is a parameter
create function pg_temp.ins(p_guard uuid, p_det uuid, p_type text, p_review text, p_applied boolean, p_prior_status text, p_prior_det uuid, p_sub int, p_rev int, p_eff date, p_to uuid default null)
returns text language sql as $f$
  select pg_temp.try(format($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, prior_status, prior_detachment_id, submitted_by, reviewer_id, effective_date, borrowed_to_detachment_id)
    values (%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L)$q$, p_guard, p_det, p_type, p_review, p_applied, p_prior_status, p_prior_det, pg_temp.uid(p_sub), case when p_rev is null then null else pg_temp.uid(p_rev) end, p_eff, p_to)) $f$;
create function pg_temp.hr_row(p_guard uuid, p_eff date, p_det uuid default pg_temp.d(1), p_who int default 3) returns text language sql as $f$
  select pg_temp.ins(p_guard, p_det, 'new_guard', 'acknowledged', true, null, null, p_who, p_who, p_eff) $f$;

-- guards: 1-9 on duty at D1, created just now
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(1, 30) n;
update public.employees set created_at = now() - interval '1 day' where id = pg_temp.g(5);       -- created long ago
-- #2900 PR 8 (20270201110000) revoked every session write on guard_movement_reports and dropped the HR new_guard branch (and its created_at cutoff literal) from gm_admin_insert_allowed. The old
-- cutoff rewrite that kept the HR-shape fixtures alive is gone with it: every direct write below, HR-shape included, is now a 42501 for every session role.
-- 47: a guard dated in the FUTURE by a path that keeps its created_at (the owner here; a definer / service_role import or a row from before this migration)
insert into public.employees (id, employee_type, status, detachment_id, created_at) values (pg_temp.g(47), 'guard', 'on_duty', pg_temp.d(1), now() + interval '1 day');
update public.employees set detachment_id = pg_temp.d(2) where id = pg_temp.g(7);                -- sits at D2
-- 41: a guard with NO store; 42: a guard that already has an open loan (F1 / B4 fixtures); 43: a fresh guard for the multi-row insert (B1)
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(41), 'guard', 'on_duty', null), (pg_temp.g(42), 'guard', 'on_duty', pg_temp.d(1)), (pg_temp.g(43), 'guard', 'on_duty', pg_temp.d(1));
-- the open loan of guard 42 (on another date than the direct insert below, so only the "no other open loan" rule can refuse it)
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, prior_detachment_id, borrowed_to_detachment_id)
  values (pg_temp.mid(42), pg_temp.g(42), pg_temp.d(1), 'on_duty_borrowed', pg_temp.today() - 3, 'borrowed', pg_temp.uid(1), true, 'on_duty', pg_temp.d(1), pg_temp.d(3));
-- 44: a guard whose open loan has the SAME key (guard, today, D1) as the direct insert below: the case the relief path parks as a duplicate (security-review finding)
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(44), 'guard', 'on_duty', pg_temp.d(1));
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, prior_detachment_id, borrowed_to_detachment_id)
  values (pg_temp.mid(44), pg_temp.g(44), pg_temp.d(1), 'on_duty_borrowed', pg_temp.today(), 'borrowed', pg_temp.uid(1), true, 'on_duty', pg_temp.d(1), pg_temp.d(3));
-- a guard with an earlier movement
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status)
  values (pg_temp.mid(6), pg_temp.g(6), pg_temp.d(1), 'new_guard', pg_temp.today(), 'acknowledged', pg_temp.uid(1), true);
-- a materialized movement the read-only admin must not touch (the target of the direct UPDATE / DELETE cases)
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
  values (pg_temp.mid(20), pg_temp.g(20), pg_temp.d(1), 'on_sick_leave', pg_temp.today(), 'acknowledged', pg_temp.uid(1), true, 'on_duty');
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(20);

-- guard-request fixtures for the restore: a guard on leave, its approved request, the movement the request materialized
create function pg_temp.mk(n int) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', 'on_sick_leave', pg_temp.d(1));
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
    values (pg_temp.mid(n), pg_temp.g(n), pg_temp.d(1), 'assignment_order', '2026-11-01', 'acknowledged', pg_temp.uid(1), true, 'on_duty');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, materialized_movement_id)
    values (pg_temp.q(n), 'transfer', 'approved', pg_temp.g(n), pg_temp.uid(5), pg_temp.d(1), '2026-11-01', null, '2026-10-30', pg_temp.mid(n));
  insert into public.guard_request_postings (request_id, movement_id, employee_id, request_type, start_date) values (pg_temp.q(n), pg_temp.mid(n), pg_temp.g(n), 'transfer', '2026-11-01');
end $f$;
select pg_temp.mk(31); select pg_temp.mk(32); select pg_temp.mk(33); select pg_temp.mk(34);
create function pg_temp.skip_delete() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger t_skip_delete before delete on public.guard_movement_reports for each row when (old.id = 'b2b2b2b2-0000-4000-8000-000000000033') execute function pg_temp.skip_delete();
create function pg_temp.rv(n int) returns jsonb language plpgsql as $f$
begin
  -- #2900 PR 4 conversion: the restore is gm_revert_request_bound (guard, store, actor and role derived; link evidence from the posting row below)
  return public.gm_revert_request_bound(pg_temp.q(n), 'approved', jsonb_build_object('status', 'cancelled', 'cancelled_at', now()), jsonb_build_object('reason', 'pgtap'),
    false, p_expected_movement_id => pg_temp.mid(n), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(n)));
exception when others then return jsonb_build_object('sqlstate', sqlstate);
end $f$;
-- everything one restore could change, as one string
create function pg_temp.snap(n int) returns text language sql as $f$
  select (select e.status from public.employees e where e.id = pg_temp.g(n)) || '|' || (select r.status || ':' || coalesce(r.materialized_movement_id::text, '-') from public.guard_requests r where r.id = pg_temp.q(n))
    || '|' || (select count(*) from public.guard_movement_reports m where m.id = pg_temp.mid(n)) || '|' || (select count(*) from public.guard_request_audit a where a.request_id = pg_temp.q(n)) $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;
create temp table t_s(k text primary key, v text);
grant all on t_s to authenticated;
insert into public.employees (id, employee_type, status, detachment_id, user_id) values (pg_temp.g(40), 'supervisor', 'on_duty', pg_temp.d(1), pg_temp.uid(5));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(40));
-- before-state of the restore fixtures, taken as the owner
insert into t_s values ('before31', pg_temp.snap(31)), ('before32', pg_temp.snap(32)), ('before33', pg_temp.snap(33)), ('before34', pg_temp.snap(34));
-- a forced zero-row delete: a test-only restrictive DELETE policy hides movement 33 from the Deployment editor
create policy pgtap_gwc_hide on public.guard_movement_reports as restrictive for delete to authenticated using (id <> 'b2b2b2b2-0000-4000-8000-000000000033');
-- Manhour relief fixtures: a DAR entry at D3 for today; guard 10 at home D1
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  values ('d2d2d2d2-0000-4000-8000-000000000001', pg_temp.d(3), 'b1b1b1b1-0000-4000-8000-000000000003', pg_temp.today(), 'DS', 'present', 'draft');
create function pg_temp.relief(n int, p_home uuid, p_eff date) returns jsonb language plpgsql as $f$
begin
  return public.gm_file_relief_coverage(
    jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', 'on_duty_borrowed', 'detachment_id', p_home, 'effective_date', p_eff, 'expected_return', p_eff, 'borrowed_to_detachment_id', pg_temp.d(3)), 'expected_status', 'on_duty'),
    jsonb_build_object('dar_entry_id', 'd2d2d2d2-0000-4000-8000-000000000001', 'relief_guard_id', pg_temp.g(n), 'source_detachment_id', p_home, 'relief_arrived_at', (p_eff::text || 'T08:00:00+08')));
exception when others then return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.rstate(n int) returns text language sql as $f$
  select e.status || '|' || (select count(*) from public.guard_movement_reports m where m.guard_id = pg_temp.g(n) and m.movement_type = 'on_duty_borrowed')
    || '|' || (select count(*) from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(n)) from public.employees e where e.id = pg_temp.g(n) $f$;

-- guard 16 carries an unresolved blocking tag (R1-B1, #3285): the Deployment editor's direct insert of an APPLIED assignment order for it must be refused like the filing core refuses it
insert into public.non_conforming_tags (id, employee_id, label_id, blocks_assignment_orders, tagged_by)
  values ('a1a1a1a1-0000-4000-8000-0000000000f9', pg_temp.g(16), (select id from public.non_conforming_tag_labels order by sort_order, id limit 1), true, pg_temp.uid(1));

-- ===== read-only-Deployment admin (user 2): direct writes ===================================================================
set local role authenticated;
select pg_temp.as_user(2);
insert into t_s values
  ('ro_upd', pg_temp.try(format($q$update public.guard_movement_reports set reviewer_notes = 'edited' where id = %L$q$, pg_temp.mid(20)))),
  ('ro_del', pg_temp.try(format($q$delete from public.guard_movement_reports where id = %L$q$, pg_temp.mid(20)))),
  ('ro_ins_applied', pg_temp.ins(pg_temp.g(11), pg_temp.d(1), 'assignment_order', 'acknowledged', true, 'on_duty', pg_temp.d(1), 2, 2, pg_temp.today())),
  ('ro_ins_pending', pg_temp.ins(pg_temp.g(12), pg_temp.d(1), 'on_sick_leave', 'pending', false, null, null, 2, null, pg_temp.today())),
  ('ro_hr_shape', pg_temp.hr_row(pg_temp.g(13), pg_temp.today(), pg_temp.d(1), 2));
-- restore as the read-only admin (31) and as the F1 supervisor (34)
insert into t_r values ('ro_restore', pg_temp.rv(31));
select pg_temp.as_user(5);
insert into t_r values ('sup_restore', pg_temp.rv(34));
insert into t_s values ('sup_pending', pg_temp.ins(pg_temp.g(14), pg_temp.d(1), 'on_sick_leave', 'pending', false, null, null, 5, null, pg_temp.today()));
-- ===== Deployment editor (user 1) ===========================================================================================
select pg_temp.as_user(1);
insert into t_s values ('dep_upd', pg_temp.try(format($q$update public.guard_movement_reports set reviewer_notes = 'edited' where id = %L$q$, pg_temp.mid(20)))),
                       ('dep_ins_applied', pg_temp.ins(pg_temp.g(15), pg_temp.d(1), 'assignment_order', 'acknowledged', true, 'on_duty', pg_temp.d(1), 1, 1, pg_temp.today())),
                       ('dep_ins_tagged', pg_temp.ins(pg_temp.g(16), pg_temp.d(1), 'assignment_order', 'acknowledged', true, 'on_duty', pg_temp.d(1), 1, 1, pg_temp.today()));
insert into t_r values ('dep_restore', pg_temp.rv(32)), ('zero_row', pg_temp.rv(33));
-- direct bulk undo / single revert as the read-only admin
select pg_temp.as_user(2);
insert into t_s values ('ro_bulk', pg_temp.try(format($q$select public.bulk_undo_guard_movement_rows(array[%L]::uuid[], array[]::uuid[], false, 'pgtap')$q$, pg_temp.mid(20)))),
                       ('ro_single', pg_temp.try(format($q$select public.gm_commit_revert_checked(jsonb_build_object('id', %L, 'to_status', 'cancelled'))$q$, pg_temp.mid(20))));
insert into t_s values ('ro_state', (select count(*) || '|' || (select status from public.employees where id = pg_temp.g(20)) from public.guard_movement_reports where id = pg_temp.mid(20)));
-- ===== HR-only editor (user 3) ==============================================================================================
select pg_temp.as_user(3);
insert into t_s values
  ('hr_today',     pg_temp.hr_row(pg_temp.g(1), pg_temp.today())),
  ('hr_yesterday', pg_temp.hr_row(pg_temp.g(2), pg_temp.today() - 1)),
  ('hr_2days',     pg_temp.hr_row(pg_temp.g(3), pg_temp.today() - 2)),
  ('hr_other_store', pg_temp.hr_row(pg_temp.g(4), pg_temp.today(), pg_temp.d(2))),
  ('hr_old_guard', pg_temp.hr_row(pg_temp.g(5), pg_temp.today())),
  ('hr_future_guard', pg_temp.hr_row(pg_temp.g(47), pg_temp.today())),
  ('hr_prior_mv', pg_temp.hr_row(pg_temp.g(6), pg_temp.today())),
  ('hr_other_type', pg_temp.ins(pg_temp.g(8), pg_temp.d(1), 'assignment_order', 'acknowledged', true, 'on_duty', pg_temp.d(1), 3, 3, pg_temp.today())),
  ('hr_not_self',  pg_temp.ins(pg_temp.g(9), pg_temp.d(1), 'new_guard', 'acknowledged', true, null, null, 1, 3, pg_temp.today())),
  -- B1: two new_guard rows for the same fresh guard in ONE statement
  ('hr_multirow', pg_temp.try(format($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, submitted_by, reviewer_id, effective_date)
    values (%1$L, %2$L, 'new_guard', 'acknowledged', true, %3$L, %3$L, %4$L), (%1$L, %2$L, 'new_guard', 'acknowledged', true, %3$L, %3$L, %4$L)$q$, pg_temp.g(43), pg_temp.d(1), pg_temp.uid(3), pg_temp.today()))),
  -- B2: an HR editor tries to make an old guard look newly created, then to file the HR shape for it
  ('b2_upd', pg_temp.try(format($q$update public.employees set created_at = now() where id = %L$q$, pg_temp.g(5)))),
  ('b2_still_old', (select (e.created_at < now() - interval '12 hours')::text from public.employees e where e.id = pg_temp.g(5))),
  ('b2_hr_after', pg_temp.hr_row(pg_temp.g(5), pg_temp.today())),
  -- R2-B1: an HR editor creates an employee with a FUTURE created_at (would keep the HR new_guard window open for good)
  ('b2_ins', pg_temp.try(format($q$insert into public.employees (id, employee_type, status, detachment_id, created_at) values (%L, 'guard', 'on_duty', %L, '2099-01-01')$q$, pg_temp.g(45), pg_temp.d(1))));
-- ===== Manhour-only editor (user 4): the REAL relief function ================================================================
select pg_temp.as_user(4);
insert into t_r values ('mh_ok', pg_temp.relief(10, pg_temp.d(1), pg_temp.today())),
                       ('mh_no_dar', pg_temp.relief(16, pg_temp.d(1), pg_temp.today() - 5)),
                       ('mh_other_store', pg_temp.relief(7, pg_temp.d(1), pg_temp.today())),
                       ('mh_null_store', pg_temp.relief(41, pg_temp.d(1), pg_temp.today())),
                       ('mh_open_loan_relief', pg_temp.relief(42, pg_temp.d(1), pg_temp.today()));
insert into t_s values ('mh_other_type', pg_temp.ins(pg_temp.g(17), pg_temp.d(1), 'assignment_order', 'deployed', true, 'on_duty', pg_temp.d(1), 4, 4, pg_temp.today())),
                       ('mh_hr_shape', pg_temp.hr_row(pg_temp.g(18), pg_temp.today(), pg_temp.d(1), 4)),
                       ('mh_open_loan_direct', pg_temp.ins(pg_temp.g(42), pg_temp.d(1), 'on_duty_borrowed', 'borrowed', true, 'on_duty', pg_temp.d(1), 4, 4, pg_temp.today(), pg_temp.d(3))),
                       ('mh_loan_other_guard_home', pg_temp.ins(pg_temp.g(19), pg_temp.d(1), 'on_duty_borrowed', 'borrowed', true, 'on_duty', pg_temp.d(1), 4, 4, pg_temp.today() - 7, pg_temp.d(3))),
                       ('mh_same_key_direct', pg_temp.ins(pg_temp.g(44), pg_temp.d(1), 'on_duty_borrowed', 'borrowed', true, 'on_duty', pg_temp.d(1), 4, 4, pg_temp.today(), pg_temp.d(3)));
-- after the refused direct insert: the real relief call for the same key parks a needs_review duplicate
insert into t_r values ('mh_same_key_relief', pg_temp.relief(44, pg_temp.d(1), pg_temp.today()));
reset role;
-- B2: service_role and the migration owner may still change created_at
set local role service_role;
do $b2$ begin
  perform set_config('pgtap.b2_service', pg_temp.try(format($q$update public.employees set created_at = now() - interval '2 days' where id = %L$q$, pg_temp.g(5))), true);
  perform set_config('pgtap.b2_service_ins', pg_temp.try(format($q$insert into public.employees (id, employee_type, status, detachment_id, created_at) values (%L, 'guard', 'on_duty', %L, now() - interval '5 days')$q$, pg_temp.g(46), pg_temp.d(1))), true);
end $b2$;
reset role;
insert into t_s values ('b2_service', current_setting('pgtap.b2_service')), ('b2_service_ins', current_setting('pgtap.b2_service_ins'));
insert into t_s values ('b2_owner', pg_temp.try(format($q$update public.employees set created_at = now() - interval '3 days' where id = %L$q$, pg_temp.g(5))));

-- ===== assertions ============================================================================================================
select is((select v from t_s where k = 'ro_upd'), '42501', 'G1: a read-only-Deployment admin''s direct UPDATE is refused with 42501 (PR 8: no UPDATE privilege; catches a session grant that lets every admin rewrite any movement)');
select is((select v from t_s where k = 'ro_del'), '42501', 'G1: ... and the direct DELETE is refused with 42501');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(20)), 1, 'G1: the movement is still there after the refused DELETE');
select is((select reviewer_notes is null from public.guard_movement_reports where id = pg_temp.mid(20)), true, 'G1: ... and the refused UPDATE left the row unchanged');
select is((select v from t_s where k = 'ro_ins_applied'), '42501', 'G2: the same admin cannot insert an already-applied movement (catches a hand-written applied row)');
select is((select v from t_s where k = 'ro_ins_pending'), '42501', 'PR 8: a pending, unapplied row from the same admin is refused too (a supervisor files through gm_submit_movement now, never a table insert)');
select is((select v from t_s where k = 'ro_hr_shape'), '42501', 'the HR shape is refused for an admin without HR edit (catches a shape check that skips the section right)');
select is((select v from t_s where k = 'dep_upd'), '42501', 'deny, PR 8: a Deployment editor''s direct UPDATE of a movement is refused (the table grant is gone; edits go through gm_edit_movement)');
select is((select reviewer_notes is null from public.guard_movement_reports where id = pg_temp.mid(20)), true, 'deny, PR 8: ... and the movement is unchanged');
select is((select v from t_s where k = 'dep_ins_applied'), '42501', 'deny, PR 8: a Deployment editor''s direct insert of an applied movement is refused (catches a session insert skipping the entry points'' derived facts and audit)');
select is((select v from t_s where k = 'dep_ins_tagged'), '42501', 'deny, R1-B1: a Deployment editor''s direct insert of an applied assignment order for a guard with an unresolved blocking tag is refused (catches the table write bypassing the tag check the filing core makes)');
select is((select v from t_s where k = 'sup_pending'), '42501', 'PR 8: a supervisor''s direct pending insert is refused (supervisors file through gm_submit_movement)');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(11), pg_temp.g(12), pg_temp.g(14), pg_temp.g(15), pg_temp.g(16))), 0, 'PR 8: none of the refused direct inserts (read-only admin, supervisor, Deployment editor) wrote a row');

-- restore
select is((select reply from t_r where k = 'ro_restore'), jsonb_build_object('sqlstate', '42501'), 'restore as a read-only-Deployment admin: 42501');
select is(pg_temp.snap(31), (select v from t_s where k = 'before31'), 'restore refused: guard, request, link, movement and audit ALL unchanged (catches the partial restore: guard restored while the movement delete is hidden)');
select is((select reply from t_r where k = 'sup_restore'), jsonb_build_object('sqlstate', '42501'), 'F1: an ACTIVE supervisor with an unrestricted admin classification gets 42501 from the restore (catches a right that checks the classification but not the tier)');
select is(pg_temp.snap(34), (select v from t_s where k = 'before34'), 'F1: nothing changed for the supervisor''s attempt');
select is((select reply from t_r where k = 'dep_restore'), jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', pg_temp.mid(32)), 'allow: a Deployment editor''s restore still returns restored and names the deleted movement');
select is(pg_temp.snap(32), 'on_duty|cancelled:-|0|1', 'allow: guard restored, request cancelled, link cleared, movement deleted, one audit row');
select is((select reply from t_r where k = 'zero_row'), jsonb_build_object('sqlstate', 'P0002'), 'a delete that removes no row raises P0002 (catches an unchecked row count)');
select is(pg_temp.snap(33), (select v from t_s where k = 'before33'), 'P0002: the guard restore, the request update and the audit row are rolled back with it');

-- bulk undo / single revert as the read-only admin
select is((select v from t_s where k = 'ro_state'), '1|on_sick_leave', 'bulk undo and single revert as a read-only admin wrote nothing (catches a function that half-writes under the new policies)');

-- HR shape
select is((select v from t_s where k = 'hr_today'), '42501', 'PR 8: the HR shape for today is refused (the HR new_guard branch is gone from the insert helper and the grant with it; an HR editor creates a guard through hr_create_employee_v2)');
select is((select v from t_s where k = 'hr_yesterday'), '42501', 'PR 8: the HR shape for yesterday is refused too (no direct HR insert path remains)');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(1), pg_temp.g(2))), 0, 'PR 8: ... and no HR-shape row was written for either guard');
select is((select v from t_s where k = 'hr_2days'), '42501', 'HR shape: two days ago is refused');
select is((select v from t_s where k = 'hr_other_store'), '42501', 'HR shape: a store other than the guard''s is refused');
select is((select v from t_s where k = 'hr_old_guard'), '42501', 'HR shape: a guard created long ago is refused (catches an open-ended new_guard insert)');
select is((select v from t_s where k = 'hr_future_guard'), '42501', 'R3-B1: a guard whose created_at is in the future is refused (catches a future-dated row keeping the 15-minute window open for good)');
select is((select v from t_s where k = 'hr_prior_mv'), '42501', 'HR shape: a guard that already has a movement is refused');
select is((select v from t_s where k = 'hr_other_type'), '42501', 'HR editor cannot insert any other applied type');
select is((select v from t_s where k = 'hr_not_self'), '42501', 'HR shape: submitted_by must be the caller');

-- B1: one statement, two new_guard rows for the same fresh guard
select is((select v from t_s where k = 'hr_multirow'), '42501', 'B1: a two-row INSERT of new_guard rows for one fresh guard is refused (catches a check that reads the statement snapshot, so each row passes as the first movement)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(43)), 0, 'B1: ... and nothing was inserted');
-- B2: created_at is not writable from a session
select is((select v from t_s where k = 'b2_upd'), '42501', 'B2: an HR editor''s UPDATE of employees.created_at is refused with 42501 (catches a window that trusts a column HR can rewrite)');
select is((select v from t_s where k = 'b2_still_old'), 'true', 'B2: ... the guard is still old (the row was not changed)');
select is((select v from t_s where k = 'b2_hr_after'), '42501', 'B2: the HR shape for that old guard is still refused afterwards');
select is((select v from t_s where k = 'b2_service'), 'ok:1', 'B2 allow: service_role can still change created_at');
select is((select v from t_s where k = 'b2_owner'), 'ok:1', 'B2 allow: the migration owner can still change created_at');
select is((select v from t_s where k = 'b2_ins'), 'ok:1', 'R2-B1: an HR editor''s employee INSERT with a future created_at still succeeds (the value is replaced silently, like the column default)');
select is((select e.created_at = now() from public.employees e where e.id = pg_temp.g(45)), true, 'R2-B1: ... and the stored created_at is now(), not 2099 (catches a future created_at keeping the HR new_guard window open for good)');
select is((select e.created_at = now() - interval '5 days' from public.employees e where e.id = pg_temp.g(46)), true, 'R2-B1 allow: service_role INSERT keeps its explicit past created_at (imports and seeds)');

-- Manhour shape
select is((select reply->>'status' from t_r where k = 'mh_ok'), 'committed', 'Manhour-only editor: the real gm_file_relief_coverage call commits end to end');
select is(pg_temp.rstate(10), 'borrowed|1|1', 'Manhour: the guard is borrowed, one loan row, one coverage row');
select is((select reply from t_r where k = 'mh_no_dar'), jsonb_build_object('sqlstate', '22023'), 'Manhour: a loan for a date with no DAR entry is refused by the relief function itself (22023: the DAR entry''s date; catches a loan for an arbitrary date)');
select is(pg_temp.rstate(16), 'on_duty|0|0', 'Manhour: ... and nothing was written');
select is((select reply from t_r where k = 'mh_other_store'), jsonb_build_object('sqlstate', '22023'), '#2900 PR 5: a relief for a guard whose current store is not the source store is refused on the first call (22023; the function checks the guard''s home under lock)');
select is(pg_temp.rstate(7), 'on_duty|0|0', '#2900 PR 5: ... and nothing was written for that guard');
select is((select reply from t_r where k = 'mh_null_store'), jsonb_build_object('sqlstate', '22023'), '#2900 PR 5: a relief for a guard with no store is refused the same way');
select is(pg_temp.rstate(41), 'on_duty|0|0', '#2900 PR 5: ... and nothing was written for the guard with no store');
select is((select v from t_s where k = 'mh_open_loan_direct'), '42501', 'B4: a Manhour-only editor''s direct loan insert for a guard that already has an open loan is refused (catches a second open loan filed past the relief function)');
select is((select reply from t_r where k = 'mh_open_loan_relief'), jsonb_build_object('status', 'other_open_loan'), 'B4: the real relief call keeps its own other_open_loan refusal for that guard');
select is(pg_temp.rstate(42), 'on_duty|1|0', 'B4: ... and wrote nothing (the one loan is the fixture)');
select is((select v from t_s where k = 'mh_other_type'), '42501', 'Manhour editor cannot insert any other applied type');
select is((select v from t_s where k = 'mh_hr_shape'), '42501', 'Manhour editor cannot use the HR shape');
select is((select v from t_s where k = 'mh_loan_other_guard_home'), '42501', 'Manhour direct loan insert with no DAR entry for the date is refused');
select is((select v from t_s where k = 'mh_same_key_direct'), '42501', 'a Manhour-only editor''s direct APPLIED loan whose key (guard, date, store) matches the guard''s open loan is refused (catches the relief duplicate exemption letting a second open applied loan through)');
select is((select reply->>'status' || '|' || (reply->>'duplicate_of') || '|' || (reply->>'applied') from t_r where k = 'mh_same_key_relief'), 'committed|' || pg_temp.mid(44) || '|false', 'the real relief call for that key still commits, parked as a duplicate of the open loan');
select is((select string_agg(m.review_status || ':' || m.applied_to_status, ',' order by m.applied_to_status desc) from public.guard_movement_reports m where m.guard_id = pg_temp.g(44)), 'borrowed:true,needs_review:false', '... one open applied loan (the fixture) plus the parked needs_review row, unapplied (the refused direct insert wrote nothing)');

-- shape and grants
select is(has_function_privilege('anon', 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)', 'EXECUTE'), false, 'anon cannot execute the insert helper');
select is(has_function_privilege('authenticated', 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)', 'EXECUTE'), true, 'authenticated can (the policy runs as the caller)');
select is(has_function_privilege('anon', 'public.can_edit_admin_section(text)', 'EXECUTE'), false, 'anon cannot execute can_edit_admin_section');
-- 20270122110300 (#2647 PR B) re-states the body (adds p_expected_movement_id and the named-session / request binding), so the md5 of this migration's body is no longer the live one:
-- what this migration wrote must still be there: the Deployment-edit gate before anything else and the row-counted movement delete
select is((select prosrc like '%can_edit_admin_section(''deployment'')%' and position('can_edit_admin_section(''deployment'')' in prosrc) < position('p_request_id IS NULL' in prosrc)
                  and prosrc like '%the movement record was not deleted%' from pg_proc where proname = 'gm_revert_request_restoring_guard'), true, 'the restore body still opens with the Deployment-edit gate and row-counts the movement delete');

select * from finish();
rollback;
