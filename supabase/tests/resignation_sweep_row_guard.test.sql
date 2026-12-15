-- Proof for migration 20270114100400 (#2607 PR 3b): the row guard on the Resignation movements the nightly run files (who acts, which edges, never a
-- stale or movement-only acknowledge). Run by `supabase test db`; everything rolls back, synthetic fixtures only. Fixtures (people, guards, letters,
-- the run) repeat the ones of resignation_overdue_movement.test.sql, which proves the run itself.
begin;
create extension if not exists pgtap with schema extensions;
select plan(80);

insert into auth.users (id, email, aud, role)
select ('e7a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid, 'pgtap-rm-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from generate_series(1, 7) n;
insert into auth.users (id, email, aud, role)
select ('e7a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid, 'pgtap-rm-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from generate_series(21, 22) n;
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('e7a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.person(n int, r text[], c text[], s text default 'active') returns void language sql as $$
  update public.profiles set roles = r, admin_classifications = c, manager_classifications = '{}', status = s, full_name = 'RM ' || n where id = pg_temp.uid(n) $$;

select pg_temp.person(1, array['admin', 'super_admin'], '{}');
select pg_temp.person(2, array['admin', 'department_manager'], '{}');
select pg_temp.person(3, array['admin'], array['discipline']);
select pg_temp.person(4, array['admin'], array['deployment']);
select pg_temp.person(6, array['admin'], array['hr']);
select pg_temp.person(7, array['admin'], array['medical']);
select pg_temp.person(21, array['admin'], array['discipline']);
select pg_temp.person(22, array['admin'], array['deployment']);

insert into public.clients (id, name) values ('e7a00000-0000-4000-8000-0000000000d1', 'pgTAP RM Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('e7a00000-0000-4000-8000-000000000001', 'pgTAP RM D1', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('e7a00000-0000-4000-8000-000000000002', 'pgTAP RM D2', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01');
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('e7a00000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.sys() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000005a5'::uuid $$;
create function pg_temp.d1() returns uuid language sql immutable as $$ select 'e7a00000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.lt() returns uuid language sql stable as $$ select id from public.document_types where key = 'resignation_letter' $$;
create function pg_temp.today() returns date language sql as $$ select (now() at time zone 'Asia/Manila')::date $$;

create function pg_temp.activate() returns void language plpgsql as $$
begin
  alter table public.document_types disable trigger document_types_resignation_guard;
  update public.document_types set is_active = true where key = 'resignation_letter';
  alter table public.document_types enable trigger document_types_resignation_guard;
end $$;
create function pg_temp.deactivate() returns void language plpgsql as $$
begin
  alter table public.document_types disable trigger document_types_resignation_guard;
  update public.document_types set is_active = false where key = 'resignation_letter';
  alter table public.document_types enable trigger document_types_resignation_guard;
end $$;
create function pg_temp.letter(emp int, day date) returns void language sql as $$
  insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(emp), pg_temp.lt(), day) $$;
create function pg_temp.correct(emp int, day date) returns void language sql as $$
  update public.employee_document_records set expiry_date = day where employee_id = pg_temp.eid(emp) and document_type_id = pg_temp.lt() $$;
create function pg_temp.reset() returns void language plpgsql as $$
begin
  delete from public.notifications where kind = 'resignation_movement_filed';
  delete from public.resignation_movement_notice_log;
  delete from public.resignation_overdue_movement_log;
  delete from public.guard_movement_reports where guard_id in (select pg_temp.eid(n) from generate_series(1, 20) n);
  delete from public.employee_document_records where document_type_id = pg_temp.lt() and employee_id in (select pg_temp.eid(n) from generate_series(1, 20) n);
end $$;
create function pg_temp.run(plus int default 0) returns jsonb language sql as $$ select public._resignation_overdue_movement_impl(pg_temp.today() + plus) $$;
create function pg_temp.zeros() returns jsonb language sql as $$
  select '{"filed":0,"withdrawn":0,"cancelled":0,"skipped":0,"failed":0,"no_site":0,"open_exit":0,"notices_skipped":0,"notice_failed":0}'::jsonb $$;
-- the run's rows for a guard (any status), the newest first
create function pg_temp.runrows(emp int) returns setof public.guard_movement_reports language sql as $$
  select * from public.guard_movement_reports where guard_id = pg_temp.eid(emp) and submitted_by = pg_temp.sys() order by created_at desc, id $$;
create function pg_temp.staff_n(emp int) returns bigint language sql as $$
  select count(*) from public.resignation_movement_staff_users() s where s.user_id <> all (public.doc201_licence_accounts(pg_temp.eid(emp))) $$;
create function pg_temp.notices(emp int, st text) returns bigint language sql as $$
  select count(*) from public.notifications where related_guard_id = pg_temp.eid(emp) and kind = 'resignation_movement_filed' and payload->>'state' = st $$;
create function pg_temp.person_row(emp int, typ text, st text, applied boolean) returns uuid language sql as $$
  insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, submitted_by)
  values (pg_temp.eid(emp), pg_temp.d1(), typ, pg_temp.today() - 1, st, applied, pg_temp.uid(21)) returning id $$;

select pg_temp.activate();


-- ======================================================================================================================================
-- block G: the row guard (20270114100400). Authenticated sessions are simulated the way the apps calls arrive: the privileged connection with a
-- request.jwt.claims GUC (the guard reads the claims; RLS is not under test), gm_commit_transition called with the funnels payload shape
-- (lib/movements/status-transitions.ts). Every statement that may fail goes through pg_temp.try_*, which also FIRES the deferred commit check
-- (SET CONSTRAINTS ... IMMEDIATE, then DEFERRED again): IMMEDIATE for the whole test would fire the check after the funnels movement update, before its
-- employee update, and refuse every legitimate acknowledge; never firing it would pass the movement-only cases vacuously.
-- ======================================================================================================================================
create function pg_temp.as_user(n int) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.uid(n), 'role', 'authenticated')::text, true) $$;
create function pg_temp.lk(t text, pat text, d text) returns text language sql as $$ select ok(t like pat, d) $$;
create function pg_temp.as_service() returns void language sql as $$ select set_config('request.jwt.claims', '{"role":"service_role"}', true) $$;
create function pg_temp.noclaims() returns void language sql as $$ select set_config('request.jwt.claims', '', true) $$;
create function pg_temp.imm() returns void language sql as $$ set constraints trg_guard_movement_resignation_sweep_applied immediate $$;
create function pg_temp.def() returns void language sql as $$ set constraints trg_guard_movement_resignation_sweep_applied deferred $$;
create function pg_temp.try_q(p_sql text) returns text language plpgsql as $$ declare v text; begin execute p_sql into v; perform pg_temp.imm(); perform pg_temp.def(); return coalesce(v, 'ok'); exception when others then return sqlstate || ' ' || sqlerrm; end $$;
create function pg_temp.try_x(p_sql text) returns text language plpgsql as $$ begin execute p_sql; perform pg_temp.imm(); perform pg_temp.def(); return 'ok'; exception when others then return sqlstate || ' ' || sqlerrm; end $$;
create function pg_temp.mid(emp int) returns uuid language sql as $$
  select id from public.guard_movement_reports where guard_id = pg_temp.eid(emp) and submitted_by = pg_temp.sys() order by created_at desc, id limit 1 $$;
create function pg_temp.mrow(emp int) returns public.guard_movement_reports language sql as $$ select m from public.guard_movement_reports m where m.id = pg_temp.mid(emp) $$;
create function pg_temp.estatus(emp int) returns text language sql as $$ select status from public.employees where id = pg_temp.eid(emp) $$;
create function pg_temp.epoch(emp int) returns int language sql as $$ select coalesce((select epoch from public.employee_resignation_epochs where employee_id = pg_temp.eid(emp)), 0) $$;
create function pg_temp.open_tags(emp int) returns bigint language sql as $$
  select count(*) from public.non_conforming_tags t join public.non_conforming_tag_labels l on l.id = t.label_id
   where t.employee_id = pg_temp.eid(emp) and l.system_key = 'demand_pending_resignation' and t.resolved_at is null $$;
-- the funnels payloads (status-transitions.ts: update keys = gm_updatable_columns; the employee patch rides the same call)
create function pg_temp.pl(emp int, actor int, to_s text, with_emp boolean default true) returns jsonb language sql as $$
  select jsonb_build_object('id', pg_temp.mid(emp), 'from', (pg_temp.mrow(emp)).review_status,
    'update', case to_s
      when 'acknowledged' then jsonb_build_object('review_status', 'acknowledged', 'reviewer_id', pg_temp.uid(actor), 'reviewed_at', now(), 'applied_to_status', true,
                               'prior_status', pg_temp.estatus(emp), 'prior_detachment_id', (select detachment_id from public.employees where id = pg_temp.eid(emp)))
      when 'flagged' then jsonb_build_object('review_status', 'flagged', 'reviewer_id', pg_temp.uid(actor), 'reviewed_at', now(), 'applied_to_status', true,
                               'prior_status', pg_temp.estatus(emp), 'prior_detachment_id', (select detachment_id from public.employees where id = pg_temp.eid(emp)))
      when 'cancelled' then jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.uid(actor), 'cancel_reason', 'guard is staying')
      when 'pending' then jsonb_build_object('review_status', 'pending', 'reviewer_id', null, 'reviewed_at', null, 'applied_to_status', false, 'prior_status', null, 'prior_detachment_id', null)
    end,
    'audit', jsonb_build_object('from_status', (pg_temp.mrow(emp)).review_status, 'to_status', to_s, 'actor_id', pg_temp.uid(actor), 'actor_role', 'admin', 'reason', null))
  || case when not with_emp then '{}'::jsonb
          when to_s in ('acknowledged', 'flagged') then jsonb_build_object('employee', jsonb_build_object('id', pg_temp.eid(emp), 'status', 'resigned'))
          when (pg_temp.mrow(emp)).review_status = 'acknowledged' then jsonb_build_object('employee', jsonb_build_object('id', pg_temp.eid(emp), 'status', (pg_temp.mrow(emp)).prior_status))
          else '{}'::jsonb end $$;
create function pg_temp.commit(p jsonb) returns text language sql as $$ select format('select (public.gm_commit_transition(%L::jsonb))->>''status''', p) $$;
create function pg_temp.upd(emp int, setc text) returns text language sql as $$ select format('update public.guard_movement_reports set %s where id = %L', setc, pg_temp.mid(emp)) $$;

-- fixtures: guards 31..62 at D1 (50, 51 at D3 for the store merge), one overdue letter each (not 52 / 54), ONE run files every row up front
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('e7a00000-0000-4000-8000-000000000003', 'pgTAP RM D3', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('e7a00000-0000-4000-8000-000000000004', 'pgTAP RM D4', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', case when n in (50, 51) then 'e7a00000-0000-4000-8000-000000000003'::uuid else pg_temp.d1() end, 'pgtap', 'rm-' || n from generate_series(31, 62) n;
select pg_temp.reset();
select pg_temp.letter(n, pg_temp.today() - 1) from unnest(array[31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,53,55,56,57,58,59,60,61,62]) n;
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 30), 'G0 the run files one pending Resignation for each of the 30 fixture guards');

-- G1 DENY: HR and medical admins (owner: "not HR")
select pg_temp.as_user(6);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(31, 6, 'acknowledged'))), '42501 resignation_sweep_actor%', 'G1a DENY: the HR admin acknowledges a run row: refused as not Discipline / Deployment staff (HR acting on an auto-filed Resignation)');
select ok((pg_temp.mrow(31)).review_status = 'pending' and not (pg_temp.mrow(31)).applied_to_status and pg_temp.estatus(31) = 'on_duty', 'G1b ... nothing changed: the row is pending, the guard on duty');
select pg_temp.as_user(7);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(32, 7, 'cancelled'))), '42501 resignation_sweep_actor%', 'G1c DENY: the medical admin cancels a run row: refused (the cancel path is gated too, not only acknowledge)');
select is((pg_temp.mrow(32)).review_status, 'pending', 'G1d ... still pending');

-- G2 ALLOW: Deployment staff acknowledge (applied, tag resolved, epoch + 1, episode link), Discipline staff cancel, super admin and manager acknowledge
select pg_temp.as_user(4);
select ok(pg_temp.open_tags(33) = 1 and pg_temp.estatus(33) = 'on_duty', 'G2a setup: the overdue letter carries an open Pending Resignation tag and the guard is on duty');
create temp table t_ep (k int primary key, e int);
insert into t_ep values (33, pg_temp.epoch(33));
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(33, 4, 'acknowledged'))), 'committed', 'G2b ALLOW: a Deployment admin acknowledges a run row (a legitimate actor blocked)');
select ok((pg_temp.mrow(33)).review_status = 'acknowledged' and (pg_temp.mrow(33)).applied_to_status and pg_temp.estatus(33) = 'resigned' and pg_temp.open_tags(33) = 0
      and pg_temp.epoch(33) = (select e + 1 from t_ep where k = 33)
      and (select ep.exit_movement_id from public.employee_employment_episodes ep where ep.employee_id = pg_temp.eid(33) and ep.exit_reason = 'resigned') = pg_temp.mid(33),
  'G2c ... the guard is resigned, the tag resolved, the epoch moved once, and the episode''s exit movement is this row');
select pg_temp.as_user(3);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(34, 3, 'cancelled'))), 'committed', 'G2d ALLOW: a Discipline admin cancels a run row (the guard is staying)');
select ok((pg_temp.mrow(34)).review_status = 'cancelled' and (pg_temp.mrow(34)).cancelled_by = pg_temp.uid(3) and pg_temp.estatus(34) = 'on_duty', 'G2e ... cancelled, guard untouched');
select pg_temp.as_user(1);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(35, 1, 'acknowledged'))), 'committed', 'G2f ALLOW: a super admin acknowledges (a super admin who cannot act would strand the row)');
select pg_temp.as_user(2);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(36, 2, 'acknowledged'))), 'committed', 'G2g ALLOW: a department manager acknowledges');
select ok(pg_temp.estatus(35) = 'resigned' and pg_temp.estatus(36) = 'resigned', 'G2h ... both guards are resigned');

-- G3 Flag APPLIES the exit like Acknowledge: refused
select pg_temp.as_user(4);
create temp table t_g3 (e int, t bigint);
insert into t_g3 values (pg_temp.epoch(37), pg_temp.open_tags(37));
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(37, 4, 'flagged'))), '42501 resignation_sweep_row_locked%', 'G3a Flag by an allowed actor is refused (Flag applying the exit past the letter check)');
select ok(pg_temp.estatus(37) = 'on_duty' and pg_temp.epoch(37) = (select e from t_g3) and pg_temp.open_tags(37) = (select t from t_g3) and (pg_temp.mrow(37)).review_status = 'pending',
  'G3b ... the guard''s status, the epoch and the tag are unchanged');

-- G4 Undo refused (the letter is dead once the exit applied: a pending row could never be acknowledged again); Cancel is the way back
select pg_temp.as_user(1);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(38, 1, 'acknowledged'))), 'committed', 'G4a an acknowledge applies the exit');
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(38, 4, 'pending'))), '42501 resignation_sweep_row_locked%', 'G4b Undo (acknowledged -> pending) is refused (an un-acknowledgeable pending row)');
select ok(pg_temp.estatus(38) = 'resigned' and (pg_temp.mrow(38)).review_status = 'acknowledged', 'G4c ... the exit stands');
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(38, 4, 'cancelled'))), 'committed', 'G4d acknowledged -> cancelled is allowed');
select ok(pg_temp.estatus(38) = 'on_duty' and (pg_temp.mrow(38)).review_status = 'cancelled', 'G4e ... the guard is back on duty (reverted to the prior status)');

-- G5 identity and the allowlist: even the super admin cannot retype, re-guard or re-attribute; staff edit date / site / notes / sub-reason
select pg_temp.as_user(1);
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(39, 'movement_type = ''dismissed''')), '42501 resignation_sweep_row_locked%', 'G5a RETYPE refused even for the super admin (a repurposed row)');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(39, format('guard_id = %L', pg_temp.eid(40)))), '42501 resignation_sweep_row_locked%', 'G5b a guard change is refused');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(39, format('submitted_by = %L', pg_temp.uid(21)))), '42501 resignation_sweep_row_locked%', 'G5c a filer change is refused (every reader keys "system-filed" on it)');
select ok((pg_temp.mrow(39)).movement_type = 'resigned' and (pg_temp.mrow(39)).guard_id = pg_temp.eid(39) and (pg_temp.mrow(39)).submitted_by = pg_temp.sys(), 'G5d ... the row is as filed');
select pg_temp.as_user(4);
select is(pg_temp.try_x(pg_temp.upd(39, format('effective_date = %L, detachment_id = %L, notes = ''Auto-filed: last working day passed (staff added a line)'', desirable = true, reviewer_notes = ''checked'', updated_at = now(), edited_by = %L',
  pg_temp.today() - 2, 'e7a00000-0000-4000-8000-000000000002', pg_temp.uid(4)))), 'ok', 'G5e ALLOW: an allowed actor edits date, site, notes (keeping the prefix), desirable and reviewer notes');
select ok((pg_temp.mrow(39)).effective_date = pg_temp.today() - 2 and (pg_temp.mrow(39)).desirable and (pg_temp.mrow(39)).detachment_id = 'e7a00000-0000-4000-8000-000000000002'::uuid, 'G5f ... the edits landed');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(39, 'notes = ''no prefix any more''')), '42501 resignation_sweep_row_locked%', 'G5g notes that drop the prefix are refused (the row would stop looking auto-filed)');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(39, 'notes = null')), '42501 resignation_sweep_row_locked%', 'G5h cleared notes are refused too');

-- G6 DELETE
select pg_temp.as_user(1);
select pg_temp.lk(pg_temp.try_x(format('delete from public.guard_movement_reports where id = %L', pg_temp.mid(41))), '42501 resignation_sweep_row_locked%', 'G6a DELETE by the super admin is refused (silent removal of a filed row)');
select ok(exists (select 1 from public.guard_movement_reports where id = pg_temp.mid(41)), 'G6b ... the row is still there');

-- G7 a stale acknowledge: the letter no longer says what the row was filed from
select pg_temp.noclaims();
select pg_temp.correct(42, pg_temp.today() - 5);
select pg_temp.correct(43, pg_temp.today() + 5);
update public.employees set status = 'resigned' where id = pg_temp.eid(44);
update public.employees set status = 'on_duty' where id = pg_temp.eid(44);
update public.guard_movement_reports set review_status = 'needs_review' where id = pg_temp.mid(45);
select pg_temp.correct(45, pg_temp.today() - 4);
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(42, 4, 'acknowledged'))), '22023 resignation_sweep_row_stale%', 'G7a letter corrected to ANOTHER past day: the acknowledge is refused as stale (applying an old date)');
select ok(pg_temp.estatus(42) = 'on_duty' and (pg_temp.mrow(42)).review_status = 'pending', 'G7b ... the guard is unchanged');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(43, 4, 'acknowledged'))), '22023 resignation_sweep_row_stale%', 'G7c letter corrected to a FUTURE day: refused (an exit before the last working day)');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(44, 4, 'acknowledged'))), '22023 resignation_sweep_row_stale%', 'G7d the guard exited and was rehired (epoch moved): refused (a dead letter)');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(45, 4, 'acknowledged'))), '22023 resignation_sweep_row_stale%', 'G7e the same through needs_review -> acknowledged');
select ok(pg_temp.estatus(43) = 'on_duty' and pg_temp.estatus(44) = 'on_duty' and pg_temp.estatus(45) = 'on_duty', 'G7f ... no guard was resigned by a stale row');

-- G8 service_role: only the runs own cleanup; merge_detachment still works; no claims passes
select pg_temp.noclaims();
update public.guard_movement_reports set review_status = 'needs_review' where id = pg_temp.mid(48);
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true where id = pg_temp.mid(51);
update public.employees set status = 'resigned' where id = pg_temp.eid(51);   -- a consistent acknowledged row: the commit check judges it whoever flushes it
-- a notice that names the store being merged (a filed resignation notice carries related_detachment_id; #2857): it stays in the inbox and must not block the merge
insert into public.notifications (recipient_id, kind, related_detachment_id, payload) values (pg_temp.uid(6), 'resignation_movement_filed', 'e7a00000-0000-4000-8000-000000000003', '{"state":"pgtap-merge"}');
select pg_temp.as_service();
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(46, 'review_status = ''acknowledged'', applied_to_status = true')), '42501 resignation_sweep_row_locked%', 'G8a service_role acknowledging a run row with a LIVE letter is refused (a server path acknowledging with no person)');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(46, 'review_status = ''cancelled''')), '42501 resignation_sweep_row_locked%', 'G8b service_role pending -> cancelled is refused (only the run''s own edges)');
select pg_temp.lk(pg_temp.try_x(format('delete from public.guard_movement_reports where id = %L', pg_temp.mid(46))), '42501 resignation_sweep_row_locked%', 'G8c service_role DELETE is refused');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(46, format('guard_id = %L', pg_temp.eid(47)))), '42501 resignation_sweep_row_locked%', 'G8d service_role identity change is refused');
select is(pg_temp.try_x(pg_temp.upd(47, format('review_status = ''withdrawn'', withdrawn_at = now(), withdrawn_by = %L, withdrawn_reason = ''x''', pg_temp.sys()))), 'ok',
  'G8e ALLOW: service_role withdraws an unapplied pending row (the run''s own cleanup)');
select is(pg_temp.try_x(pg_temp.upd(48, format('review_status = ''cancelled'', cancelled_at = now(), cancelled_by = %L, cancel_reason = ''x''', pg_temp.sys()))), 'ok',
  'G8f ALLOW: service_role cancels an unapplied needs_review row');
select is(pg_temp.try_x(format('select public.merge_detachment(%L, %L)', 'e7a00000-0000-4000-8000-000000000003', 'e7a00000-0000-4000-8000-000000000004')), 'ok',
  'G8g ALLOW: merge_detachment under service_role claims with a pending and an acknowledged run row at the merged store (a store merge aborted by the guard)');
select ok((pg_temp.mrow(50)).detachment_id = 'e7a00000-0000-4000-8000-000000000004'::uuid and (pg_temp.mrow(51)).detachment_id = 'e7a00000-0000-4000-8000-000000000004'::uuid
      and (pg_temp.mrow(50)).review_status = 'pending' and (pg_temp.mrow(51)).review_status = 'acknowledged', 'G8h ... both rows moved to the surviving store, their status untouched');
select ok((select count(*) from public.notifications where payload->>'state' = 'pgtap-merge' and related_detachment_id = 'e7a00000-0000-4000-8000-000000000004') = 1
      and not exists (select 1 from public.notifications where related_detachment_id = 'e7a00000-0000-4000-8000-000000000003'), 'G8h2 ... the notice that named the merged store now names the surviving store (inbox history kept, nothing left pointing at the deleted store)');
-- #2857 R1-B1: a NULL destination (a typo) must raise before any move: the src = dst guard is NULL for it, and the notice FK allows NULL, so the notice would be cleared and the store deleted
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('e7a00000-0000-4000-8000-000000000005', 'pgTAP RM D5', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.notifications (recipient_id, kind, related_detachment_id, payload) values (pg_temp.uid(6), 'resignation_movement_filed', 'e7a00000-0000-4000-8000-000000000005', '{"state":"pgtap-merge-null"}');
select pg_temp.lk(pg_temp.try_x(format('select public.merge_detachment(%L, null)', 'e7a00000-0000-4000-8000-000000000005')), 'P0001 %null%', 'G8h3 DENY: merge_detachment with a NULL destination raises');
select ok(exists (select 1 from public.detachments where id = 'e7a00000-0000-4000-8000-000000000005')
      and exists (select 1 from public.notifications where payload->>'state' = 'pgtap-merge-null' and related_detachment_id = 'e7a00000-0000-4000-8000-000000000005'), 'G8h4 ... the source store and its notice are untouched');
select pg_temp.noclaims();
select is(pg_temp.try_x(pg_temp.upd(49, 'review_status = ''acknowledged'', applied_to_status = true')), 'ok', 'G8i ALLOW: a session with no claims (migrations, owner SQL) passes');

-- G9 a persons Resignation keeps todays rules: the HR admin may acknowledge it
select pg_temp.person_row(52, 'resigned', 'pending', false);
select pg_temp.as_user(6);
select is(pg_temp.try_q(format('select (public.gm_commit_transition(%L::jsonb))->>''status''',
  jsonb_build_object('id', (select id from public.guard_movement_reports where guard_id = pg_temp.eid(52) and movement_type = 'resigned'), 'from', 'pending',
    'update', jsonb_build_object('review_status', 'acknowledged', 'reviewer_id', pg_temp.uid(6), 'reviewed_at', now(), 'applied_to_status', true, 'prior_status', 'on_duty'),
    'employee', jsonb_build_object('id', pg_temp.eid(52), 'status', 'resigned'),
    'audit', jsonb_build_object('from_status', 'pending', 'to_status', 'acknowledged', 'actor_id', pg_temp.uid(6), 'actor_role', 'admin')))), 'committed',
  'G9 ALLOW: the HR admin acknowledges a Resignation a PERSON filed (the guard must not reach over onto people''s rows)');

-- G10 the episode never links an unapplied run row; a NULL-notes system movement stays eligible
select pg_temp.noclaims();
insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, submitted_by, notes)
values (pg_temp.eid(54), pg_temp.d1(), 'resigned', pg_temp.today() - 1, pg_temp.sys(), null);
update public.employees set status = 'resigned' where id = pg_temp.eid(53);
update public.employees set status = 'resigned' where id = pg_temp.eid(54);
select ok(exists (select 1 from public.employee_employment_episodes ep where ep.employee_id = pg_temp.eid(53) and ep.exit_reason = 'resigned')
      and (select ep.exit_movement_id from public.employee_employment_episodes ep where ep.employee_id = pg_temp.eid(53) and ep.exit_reason = 'resigned') is null,
  'G10a the guard exits another way while a run row is pending: the episode''s exit movement is NOT the run row (an unapplied row linked as the exit)');
select is((select ep.exit_movement_id from public.employee_employment_episodes ep where ep.employee_id = pg_temp.eid(54) and ep.exit_reason = 'resigned'),
  (select m.id from public.guard_movement_reports m where m.guard_id = pg_temp.eid(54)), 'G10b CONTROL: an unrelated unapplied system movement with NULL notes is still linked (the NULL-notes regression)');

-- G11 the trigger functions are internal
select ok(not has_function_privilege('anon', 'public.guard_movement_resignation_sweep_guard()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.guard_movement_resignation_sweep_guard()', 'EXECUTE')
      and not has_function_privilege('service_role', 'public.guard_movement_resignation_sweep_guard()', 'EXECUTE')
      and not has_function_privilege('anon', 'public.guard_movement_resignation_sweep_applied()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.guard_movement_resignation_sweep_applied()', 'EXECUTE')
      and not has_function_privilege('service_role', 'public.guard_movement_resignation_sweep_applied()', 'EXECUTE'),
  'G11a no API role can EXECUTE either trigger function (an exposed definer)');
select ok((select bool_and(p.prosecdef and p.proconfig @> array['search_path=public']) from pg_proc p
            where p.oid in ('public.guard_movement_resignation_sweep_guard()'::regprocedure, 'public.guard_movement_resignation_sweep_applied()'::regprocedure)),
  'G11b both are definers with a pinned search_path');

-- G12 a movement-only acknowledge is refused at commit; the real funnel payload moves the movement and the guard together
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(55, 'review_status = ''acknowledged'', applied_to_status = true, prior_status = ''on_duty''')), '23514 resignation_sweep_row_not_applied%',
  'G12a a direct movement-only acknowledge is refused at commit (counted as acknowledged while the guard stays on duty)');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(56, 4, 'acknowledged', false) #- '{update,applied_to_status}')), '23514 resignation_sweep_row_not_applied%', 'G12b gm_commit_transition WITHOUT the employee patch is refused at commit');
select ok((pg_temp.mrow(55)).review_status = 'pending' and (pg_temp.mrow(56)).review_status = 'pending' and pg_temp.estatus(55) = 'on_duty' and pg_temp.estatus(56) = 'on_duty', 'G12c ... nothing committed');
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(57, 4, 'acknowledged'))), 'committed', 'G12d the real funnel payload commits');
select ok((pg_temp.mrow(57)).review_status = 'acknowledged' and (pg_temp.mrow(57)).applied_to_status and pg_temp.estatus(57) = 'resigned', 'G12e ... movement and guard changed together');

-- G13 identity: the id never changes; a column outside the allowlist is refused
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(58, 'id = gen_random_uuid()')), '42501 resignation_sweep_row_locked%', 'G13a an id change is refused (the ownership key would be lost)');
select ok(exists (select 1 from public.resignation_overdue_movement_log l join public.guard_movement_reports m on m.id = l.movement_id where m.guard_id = pg_temp.eid(58)),
  'G13b ... the log still resolves to the row');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(58, 'prior_status = ''on_duty''')), '42501 resignation_sweep_row_locked%', 'G13c a transition column without a status edge is refused');
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(58, 'rbtd_recommendation = ''x''')), '42501 resignation_sweep_row_locked%', 'G13d a column outside the allowlist is refused (the allowlist, not a blocklist)');

-- G14 a persons waiting Resignation wins: the run row cannot be acknowledged beside it
select pg_temp.noclaims();
select pg_temp.person_row(59, 'resigned', 'pending', false);
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(59, 4, 'acknowledged'))), '22023 resignation_sweep_person_waiting%', 'G14a acknowledging the run row while a person''s Resignation waits is refused (two exits applied)');
select ok(pg_temp.estatus(59) = 'on_duty', 'G14b ... the guard is untouched');

-- G15 (round 1) a permitted editor's hand-built write cannot park a row as applied (R1-B1), acknowledge without the reversal snapshot (R1-B2), or
-- cancel with no / the system's actor (R1-B3: the run's dedupe reads cancelled_by)
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_x(pg_temp.upd(31, 'review_status = ''needs_review'', applied_to_status = true')), '42501 resignation_sweep_row_locked%', 'G15a DENY: pending -> needs_review with applied_to_status = true is refused (the nightly cleanup would never touch it)');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(jsonb_set(pg_temp.pl(31, 4, 'acknowledged'), '{update,prior_status}', 'null'::jsonb))), '42501 resignation_sweep_row_locked%', 'G15b DENY: an acknowledge with no prior_status is refused (a later Cancel could not restore the guard)');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(jsonb_set(pg_temp.pl(31, 4, 'acknowledged'), '{update,prior_status}', '"resigned"'::jsonb))), '42501 resignation_sweep_row_locked%', 'G15c DENY: an acknowledge whose prior_status is not the guard''s status is refused');
select ok((pg_temp.mrow(31)).review_status = 'pending' and not (pg_temp.mrow(31)).applied_to_status and pg_temp.estatus(31) = 'on_duty', 'G15d ... the row is still pending and unapplied, the guard on duty');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(jsonb_set(pg_temp.pl(32, 4, 'cancelled'), '{update,cancelled_by}', 'null'::jsonb))), '42501 resignation_sweep_row_locked%', 'G15e DENY: a cancel with no cancelled_by is refused (the next run would file the same key again)');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(jsonb_set(pg_temp.pl(32, 4, 'cancelled'), '{update,cancelled_by}', to_jsonb(pg_temp.sys())))), '42501 resignation_sweep_row_locked%', 'G15f DENY: a session cancel stamped with the system actor is refused');

-- G16 (#214) a record-only Cancel of an OLD acknowledged run row after the guard was rehired and left again: the commit check refused every acknowledged -> cancelled while the guard's
-- status is terminal, although the current exit belongs to a NEWER movement. Failure caught: staff cannot cancel the old Resignation record (23514 "use Acknowledge", which does not apply).
-- It still refuses when THIS movement is the guard's current exit (61) and when the newer exit has no movement to prove it (62: fail closed).
select pg_temp.as_user(1);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(60, 1, 'acknowledged'))), 'committed', 'G16a setup: the run row of guard 60 is acknowledged (resigned)');
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(61, 1, 'acknowledged'))), 'committed', 'G16b setup: the run row of guard 61 is acknowledged (resigned)');
select pg_temp.noclaims();
create temp table g16_early on commit drop as select pg_temp.person_row(62, 'dismissed', 'acknowledged', true) as id;   -- an exit of 62 applied BEFORE its Resignation (lower apply sequence)
select pg_temp.as_user(1);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(62, 1, 'acknowledged'))), 'committed', 'G16c setup: the run row of guard 62 is acknowledged (resigned)');
select pg_temp.noclaims();
update public.employees set status = 'on_duty' where id in (pg_temp.eid(60), pg_temp.eid(62));   -- rehired
select pg_temp.person_row(60, 'dismissed', 'acknowledged', true);                                -- 60 leaves again WITH a movement behind the exit
update public.employees set status = 'dismissed' where id = pg_temp.eid(60);
update public.employees set status = 'dismissed' where id = pg_temp.eid(62);                     -- 62 leaves again: the episode trigger links the exit g16_early (the only dismissal of 62 in the window), so G16g clears that link first
select pg_temp.as_user(4);
select is(pg_temp.try_q(pg_temp.commit(pg_temp.pl(60, 4, 'cancelled', false))), 'committed', 'G16d ALLOW: record-only Cancel of the old Resignation after a rehire and a later dismissal commits');
select ok((pg_temp.mrow(60)).review_status = 'cancelled' and pg_temp.estatus(60) = 'dismissed', 'G16e ... the old record is cancelled and the guard stays dismissed');
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(61, 4, 'cancelled', false))), '23514 resignation_sweep_row_not_applied%', 'G16f DENY: record-only Cancel while THIS movement is the guard''s current exit is still refused (the guard would stay resigned)');
select pg_temp.noclaims();
update public.employee_employment_episodes x set exit_movement_id = NULL
 where x.id = (select y.id from public.employee_employment_episodes y where y.employee_id = pg_temp.eid(62) order by y.start_date desc nulls last, y.created_at desc, y.id desc limit 1);
select ok((select y.exit_movement_id from public.employee_employment_episodes y where y.employee_id = pg_temp.eid(62) order by y.start_date desc nulls last, y.created_at desc, y.id desc limit 1) is null, 'G16g setup: the latest episode of guard 62 has no exit movement (a NULL link, not an older one)');
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(62, 4, 'cancelled', false))), '23514 resignation_sweep_row_not_applied%', 'G16g DENY: a newer exit with no movement behind it cannot be proven: the Cancel is refused (fail closed)');
select pg_temp.noclaims();
update public.employee_employment_episodes x set exit_movement_id = (select id from g16_early), exit_reason = coalesce(x.exit_reason, 'dismissed')
 where x.id = (select y.id from public.employee_employment_episodes y where y.employee_id = pg_temp.eid(62) order by y.start_date desc nulls last, y.created_at desc, y.id desc limit 1);
select pg_temp.as_user(4);
select pg_temp.lk(pg_temp.try_q(pg_temp.commit(pg_temp.pl(62, 4, 'cancelled', false))), '23514 resignation_sweep_row_not_applied%', 'G16h DENY: the latest episode names an exit applied BEFORE this Resignation (lower apply sequence): not a newer exit, the Cancel is refused');

-- G5 (last): the letter is deleted; the next run still recognises and withdraws the edited row (identification survives every allowed edit)
select pg_temp.noclaims();
delete from public.employee_document_records where employee_id = pg_temp.eid(39) and document_type_id = pg_temp.lt();
select pg_temp.run();
select ok((pg_temp.mrow(39)).review_status = 'withdrawn' and (pg_temp.mrow(39)).withdrawn_by = pg_temp.sys(), 'G5i the edited row is still the run''s: the next run withdraws it when the letter is gone (a repurposed or orphaned row)');


select * from finish();
rollback;
