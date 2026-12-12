-- Proof for the loan follow-ups (#1906 by borrowing detachment, #1908 exact link, #1998 run result) of
-- docs/brainstorms/2026-11-13-loan-followups-plan.md: migrations 20261125120000 (M1) and 20261125120100 (M2). Run by `supabase test db`.
--   A. gm_return_borrowed as a REAL authenticated admin (INVOKER, no definer helper): a restoring return links the flip it wrote (called inside a
--      savepoint, so the link is not xmin-based); a stamp-only return leaves NULL; UNIQUE blocks a second link; an audit delete unlinks (loan kept)
--   B. the provenance guard (#2900 PR 8: a session role's direct writes are a 42501 at the privilege; the guard's session-role rules are proven behind the
--      simulated rollback GRANT, the day the grant comes back): back-dated flips (pgTAP runs in ONE transaction, so a same-transaction fixture would pass vacuously) refused for a
--      real admin: late attach to a stamp-only return, reuse of an older matching flip inside a closing UPDATE, relink, clearing, INSERT with a
--      link (admin, non-admin, service_role); content checks (other guard's flip, wrong transition, other instant) refused for a privileged role too
--   C. cron_return_due_borrowed: link on the restored branch, NULL on stamp-only, two guards in one run (no leak), a failing guard isolated, a cron
--      run under a session that carries a JWT subject still links; cron_run_results written on success, on error, and when every admin_notifications
--      insert raises
--   D. the history fill (its SQL is the migration's, pinned equal by lib/deployment-stats/stats-return-now-body-parity.test.ts): both-direction
--      ambiguity, an already-linked flip is not reused, a rerun links nothing; the classification difference set and the single-key recompute for an
--      ambiguous pair older than 120 days
--   E. statistics: a linked flip is filed and an unrelated same-actor same-instant flip is NOT; by-detachment rows sum to the total, NULL bucket,
--      no zero detachment rows, the backfill writes the dims, PHT midnight (23:59:59 / 00:00:00 Manila), the zero floor
--   F. grants: service_role only on the helpers, authenticated on gm_return_borrowed, cron_run_results closed to session roles
--   G. gm_file_movement accepts an Assignment Order for a guard still `borrowed` with another open loan (the several_loans notice's shortcut)
-- Synthetic fixtures only; everything rolls back. Keep `plan(n)` in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(91);

-- ---- fixtures ----
insert into public.clients (id, name) values ('f1f1f1f1-0000-4000-8000-0000000000c1', 'pgtap-lf client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('f1f1f1f1-0000-4000-8000-0000000000b1', 'pgtap-lf home', 'NCR', 'Pgtap City', 'f1f1f1f1-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1'),
  ('f1f1f1f1-0000-4000-8000-0000000000b2', 'pgtap-lf host B', 'NCR', 'Pgtap City', 'f1f1f1f1-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1'),
  ('f1f1f1f1-0000-4000-8000-0000000000b3', 'pgtap-lf host C', 'NCR', 'Pgtap City', 'f1f1f1f1-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');
create function pg_temp.g(n int) returns uuid language sql as $f$ select ('f1f1f1f1-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql as $f$ select ('f1f1f1f1-0000-4000-8000-0000000005' || lpad(n::text, 2, '0'))::uuid $f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'f1f1f1f1-0000-4000-8000-0000000000b1', 'pgtap', 'lf' || n from generate_series(1, 40) n;
insert into auth.users (id, email, aud, role) values
  ('f1f1f1f1-0000-4000-8000-0000000000a1', 'pgtap-lf-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f1f1f1f1-0000-4000-8000-0000000000a2', 'pgtap-lf-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'f1f1f1f1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'f1f1f1f1-0000-4000-8000-0000000000a2';

-- the movement audit trigger would write a movement-audit entry per loan write and account for flips by itself (tier b/c of 1e): the fixtures need none
alter table public.guard_movement_reports disable trigger trg_guard_movement_audit;

-- an open loan of guard `guard` borrowed to host B from home (restorable when the guard is borrowed at B); ret = returned_at (NULL = open)
create function pg_temp.loan(n int, guard int, ret timestamptz default null, eff date default '2026-01-01', host uuid default 'f1f1f1f1-0000-4000-8000-0000000000b2') returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, prior_detachment_id, borrowed_to_detachment_id, movement_type, effective_date, expected_return,
                                             review_status, submitted_by, reviewed_at, prior_status, notes, created_at, returned_at)
  values (pg_temp.m(n), pg_temp.g(guard), 'f1f1f1f1-0000-4000-8000-0000000000b1', 'f1f1f1f1-0000-4000-8000-0000000000b1', host, 'on_duty_borrowed',
          eff, '2026-01-02', 'borrowed', 'f1f1f1f1-0000-4000-8000-0000000000a1', '2026-01-01 00:00+00', 'on_duty', 'pgtap lf ' || n, '2026-01-01 00:00+00', ret)
$f$;
-- guard n is out on loan at host B, with no audit row of its own
create function pg_temp.out_on_loan(guard int) returns void language sql as $f$
  update public.employees set status = 'borrowed', detachment_id = 'f1f1f1f1-0000-4000-8000-0000000000b2' where id = pg_temp.g(guard);
  delete from public.employees_status_audit where employee_id = pg_temp.g(guard);
$f$;
create function pg_temp.flip(guard int, o text, n text, actor uuid, at timestamptz) returns void language sql as $f$
  insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values (pg_temp.g(guard), o, n, actor, at)
$f$;
-- the id of guard n's audit row at an instant
create function pg_temp.aid(guard int, at timestamptz) returns bigint language sql as $f$
  select max(id) from public.employees_status_audit where employee_id = pg_temp.g(guard) and changed_at = at
$f$;
create function pg_temp.link_of(n int) returns bigint language sql as $f$ select return_status_audit_id from public.guard_movement_reports where id = pg_temp.m(n) $f$;
-- runs a statement under the CURRENT role, inside its own savepoint; answers 'ok' or 'SQLSTATE|message'
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || '|' || sqlerrm;
end $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- recompute one day and read its status_change_unfiled rows: 'on_duty=<n> total=<n>'
create function pg_temp.uf(d date) returns text language plpgsql as $f$
declare v text;
begin
  perform public.compute_deployment_stats(d);
  select 'on_duty=' || coalesce(max(value) filter (where dim = 'on_duty'), 0)::int || ' total=' || coalesce(max(value) filter (where dim = 'total'), 0)::int
    into v from public.deployment_stat_daily where day = d and metric_key = 'status_change_unfiled' and source = 'app';
  return v;
end $f$;
-- 'started|returned' of one detachment dim on one day ('-' when no row)
create function pg_temp.det(d date, dm text) returns text language sql as $f$
  select coalesce(max(value) filter (where metric_key = 'loans_started')::int::text, '-') || '|' || coalesce(max(value) filter (where metric_key = 'loans_returned')::int::text, '-')
    from public.deployment_stat_daily where day = d and source = 'app' and dim = dm and metric_key in ('loans_started', 'loans_returned')
$f$;
create temp table t_res(k text primary key, v text);
grant all on t_res to authenticated, service_role, anon;

-- loans of the pipeline DB that are not this test's must not be picked up by a real cron call or by the fill
update public.guard_movement_reports set returned_at = '2000-01-01 00:00+00'
 where movement_type = 'on_duty_borrowed' and review_status = 'borrowed' and returned_at is null and (notes is null or notes not like 'pgtap lf %');
delete from public.cron_run_results where job_name = 'borrowed-auto-return';

-- ============================================================================================================
-- A. gm_return_borrowed as a REAL authenticated admin: the link
-- ============================================================================================================
select pg_temp.out_on_loan(1);
select pg_temp.loan(1, 1);                                                              -- restorable: guard borrowed at B, prior_status on_duty
select pg_temp.loan(2, 2);                                                              -- guard 2 is on_duty: not restorable, stamp only
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('ret1', pg_temp.try($$ select public.gm_return_borrowed(pg_temp.m(1)) $$));   -- inside a savepoint (sub-xid): the link is not xmin-based
insert into t_res values ('ret2', pg_temp.try($$ select public.gm_return_borrowed(pg_temp.m(2)) $$));
reset role;
select is((select v from t_res where k = 'ret1'), 'ok', 'A1 the real INVOKER gm_return_borrowed (restoring) runs as an authenticated admin inside a savepoint');
select is((select status from public.employees where id = pg_temp.g(1)), 'on_duty', 'A1 the guard was restored');
select ok(pg_temp.link_of(1) is not null, 'A1 the restoring return stored a link');
select is((select count(*)::int from public.employees_status_audit a join public.guard_movement_reports l on l.return_status_audit_id = a.id
            where l.id = pg_temp.m(1) and a.employee_id = pg_temp.g(1) and a.old_status = 'borrowed' and a.new_status = 'on_duty'
              and a.changed_at = l.returned_at and a.changed_by = l.returned_by and l.returned_by = 'f1f1f1f1-0000-4000-8000-0000000000a1'), 1,
  'A1 the link names the borrowed -> on_duty flip the return wrote (same instant, actor = returned_by)');
select is((select v from t_res where k = 'ret2'), 'ok', 'A2 a stamp-only return runs');
select is((select returned_at is not null and returned_by is not null from public.guard_movement_reports where id = pg_temp.m(2)), true, 'A2 the loan is stamped');
select is(pg_temp.link_of(2), null, 'A2 a stamp-only return leaves the link NULL');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(2)), 0, 'A2 the stamp-only return wrote no flip');

-- UNIQUE: a second loan of the same guard (same instant, so the content check passes) cannot name the same flip
select pg_temp.loan(3, 1, now());
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.link_of(1), pg_temp.m(3))),
          '23505|duplicate key value violates unique constraint "guard_movement_reports_return_status_audit_id_key"', 'A3 UNIQUE: one flip cannot name two loans');

-- audit delete => NULL, loan kept (the foreign key's ON DELETE SET NULL passes through the guard)
select is(pg_temp.try(format('delete from public.employees_status_audit where id = %s', pg_temp.link_of(1))), 'ok', 'A4 the history row can be deleted (no reference blocks it)');
select is(pg_temp.link_of(1), null, 'A4 the link became NULL');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.m(1)), 1, 'A4 the loan itself is kept');

-- ============================================================================================================
-- B. the provenance guard
-- ============================================================================================================
-- back-dated fixtures: flips a day old, so no flip of this transaction exists (a same-transaction fixture would pass vacuously)
select pg_temp.out_on_loan(4);
select pg_temp.flip(4, 'borrowed', 'on_duty', 'f1f1f1f1-0000-4000-8000-0000000000a1', now() - interval '1 day');
select pg_temp.loan(4, 4, now() - interval '1 day');                                    -- a stamp-only return of the loan, the flip older and unrelated to a stamp
update public.guard_movement_reports set returned_by = 'f1f1f1f1-0000-4000-8000-0000000000a1' where id = pg_temp.m(4);
select pg_temp.out_on_loan(5);
select pg_temp.flip(5, 'borrowed', 'on_duty', 'f1f1f1f1-0000-4000-8000-0000000000a1', now() - interval '2 days');
select pg_temp.loan(5, 5);                                                              -- an OPEN loan with an older matching flip around
insert into t_res values ('aid4', pg_temp.aid(4, now() - interval '1 day')::text);
-- PR 8: a signed-in admin (and a non-admin) can no longer write the table directly at all: the same attempts are a 42501 at the privilege, nothing written
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('d_late', pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(4, now() - interval '1 day'), pg_temp.m(4))));
insert into t_res values ('d_reuse', pg_temp.try(format('update public.guard_movement_reports set returned_at = now(), returned_by = %L, return_status_audit_id = %s where id = %L',
                                                         'f1f1f1f1-0000-4000-8000-0000000000a1', pg_temp.aid(5, now() - interval '2 days'), pg_temp.m(5))));
insert into t_res values ('d_insert', pg_temp.try(format($q$ insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, return_status_audit_id)
                                                              values (%L, %L, %L, 'on_duty_borrowed', '2026-02-01', 'borrowed', %L, %s) $q$,
                                                  pg_temp.m(30), pg_temp.g(6), 'f1f1f1f1-0000-4000-8000-0000000000b1', 'f1f1f1f1-0000-4000-8000-0000000000a1', pg_temp.aid(4, now() - interval '1 day'))));
insert into t_res values ('d_guard_id', pg_temp.try(format('update public.guard_movement_reports set guard_id = %L where id = %L', pg_temp.g(6), pg_temp.m(4))));
insert into t_res values ('d_cancel', pg_temp.try(format('update public.guard_movement_reports set review_status = %L where id = %L', 'cancelled', pg_temp.m(4))));
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
insert into t_res values ('d_guard_ins', pg_temp.try(format($q$ insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, return_status_audit_id)
                                                                 values (%L, %L, %L, 'on_duty_borrowed', '2026-02-01', 'borrowed', %L, %s) $q$,
                                                     pg_temp.m(31), pg_temp.g(6), 'f1f1f1f1-0000-4000-8000-0000000000b1', 'f1f1f1f1-0000-4000-8000-0000000000a2', (select v from t_res where k = 'aid4'))));
reset role;
select is((select count(*)::int from t_res where k like 'd\_%' and v = '42501|permission denied for table guard_movement_reports'), 6,
          'B0 PR 8: every direct write of an admin or a non-admin (late link, closing-UPDATE reuse, linked INSERT, guard_id PATCH, cancel PATCH) is a 42501 at the privilege');
select is((select pg_temp.link_of(4) is null and returned_at is not null and guard_id = pg_temp.g(4) and review_status = 'borrowed' from public.guard_movement_reports where id = pg_temp.m(4)) and
          (select returned_at is null from public.guard_movement_reports where id = pg_temp.m(5)), true, 'B0 PR 8: the refused writes changed nothing (loans 4 and 5 as they were)');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.m(30), pg_temp.m(31))), 0, 'B0 PR 8: and no linked report was born');
-- the rest of B: the guard's rules for a session role, behind the simulated rollback GRANT (a rollback of PR 8 is one GRANT; the trigger must still refuse the same shapes)
grant insert, update on public.guard_movement_reports to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('late', pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L',
                                                      pg_temp.aid(4, now() - interval '1 day'), pg_temp.m(4))));
insert into t_res values ('reuse', pg_temp.try(format('update public.guard_movement_reports set returned_at = now(), returned_by = %L, return_status_audit_id = %s where id = %L',
                                                       'f1f1f1f1-0000-4000-8000-0000000000a1', pg_temp.aid(5, now() - interval '2 days'), pg_temp.m(5))));
insert into t_res values ('insert_admin', pg_temp.try(format($q$ insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, return_status_audit_id)
                                                                  values (%L, %L, %L, 'on_duty_borrowed', '2026-02-01', 'borrowed', %L, %s) $q$,
                                                      pg_temp.m(30), pg_temp.g(6), 'f1f1f1f1-0000-4000-8000-0000000000b1', 'f1f1f1f1-0000-4000-8000-0000000000a1', pg_temp.aid(4, now() - interval '1 day'))));
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
insert into t_res values ('insert_guard', pg_temp.try(format($q$ insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, return_status_audit_id)
                                                                  values (%L, %L, %L, 'on_duty_borrowed', '2026-02-01', 'borrowed', %L, %s) $q$,
                                                      pg_temp.m(31), pg_temp.g(6), 'f1f1f1f1-0000-4000-8000-0000000000b1', 'f1f1f1f1-0000-4000-8000-0000000000a2', (select v from t_res where k = 'aid4'))));
reset role;
revoke insert, update on public.guard_movement_reports from authenticated;
select is((select v from t_res where k = 'late'), '42501|return_status_audit_id may only be set by the return that closes the loan', 'B1 a real admin cannot attach a link LATER to a stamp-only return');
select is((select v from t_res where k = 'reuse'), '42501|return_status_audit_id may only be set by the return that closes the loan', 'B2 a real admin cannot reuse an OLDER matching flip inside a closing UPDATE');
select is(pg_temp.link_of(4), null, 'B1 nothing was written (stamp-only loan still unlinked)');
select is((select returned_at is null from public.guard_movement_reports where id = pg_temp.m(5)), true, 'B2 the closing UPDATE was refused as a whole (loan still open)');
select is((select v from t_res where k = 'insert_admin'), '42501|return_status_audit_id may only be set by the return that closes the loan', 'B3 an admin cannot INSERT a report that already carries a link');
select is((select v from t_res where k = 'insert_guard'), '42501|return_status_audit_id may only be set by the return that closes the loan', 'B4 a non-admin INSERT with a link is refused by the guard (the BEFORE trigger answers before any policy)');
set local role service_role;
insert into t_res values ('insert_svc', pg_temp.try(format($q$ insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, return_status_audit_id)
                                                               values (%L, %L, %L, 'on_duty_borrowed', '2026-02-01', 'borrowed', %L, %s) $q$,
                                                   pg_temp.m(32), pg_temp.g(6), 'f1f1f1f1-0000-4000-8000-0000000000b1', 'f1f1f1f1-0000-4000-8000-0000000000a1', pg_temp.aid(4, now() - interval '1 day'))));
reset role;
select is((select v from t_res where k = 'insert_svc'), '42501|return_status_audit_id may only be set by the return that closes the loan', 'B5 even service_role cannot INSERT a linked report (every role)');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.m(30), pg_temp.m(31), pg_temp.m(32))), 0, 'B3-5 no linked report was born');

-- the content checks bind a PRIVILEGED role too (the back-dated flip of guard 4 / the flips below are real, the pairing is not)
select pg_temp.out_on_loan(7);
select pg_temp.flip(7, 'on_duty', 'borrowed', null, now() - interval '3 days');          -- wrong transition
select pg_temp.flip(7, 'borrowed', 'on_duty', null, now() - interval '4 days');          -- right transition, wrong instant for the loan below
select pg_temp.loan(7, 7, now() - interval '3 days');
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(7, now() - interval '3 days'), pg_temp.m(7))),
          '42501|return_status_audit_id may only be set by the return that closes the loan', 'B6 a wrong transition (on_duty -> borrowed) is refused');
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(7, now() - interval '4 days'), pg_temp.m(7))),
          '42501|return_status_audit_id may only be set by the return that closes the loan', 'B7 a different instant than returned_at is refused');
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(4, now() - interval '1 day'), pg_temp.m(7))),
          '42501|return_status_audit_id may only be set by the return that closes the loan', 'B8 another guard''s flip is refused');
select pg_temp.loan(8, 8);
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(4, now() - interval '1 day'), pg_temp.m(8))),
          '42501|return_status_audit_id may only be set by the return that closes the loan', 'B9 an open loan (returned_at NULL) cannot be linked');
-- write-once: link guard 4's stamp-only loan as a privileged role (content ok), then relink / clear as a real admin and as a privileged role
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(4, now() - interval '1 day'), pg_temp.m(4))), 'ok',
          'B10 a privileged path may link a stamp-only return whose flip matches (this is the fill''s path)');
select pg_temp.flip(4, 'borrowed', 'on_duty', null, now() - interval '5 days');
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = %s where id = %L', pg_temp.aid(4, now() - interval '5 days'), pg_temp.m(4))),
          '42501|return_status_audit_id may only be set by the return that closes the loan', 'B11 relinking to another EXISTING flip is refused (write-once)');
select is(pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = null where id = %L', pg_temp.m(4))),
          '42501|return_status_audit_id may only be set by the return that closes the loan', 'B12 clearing a link by hand is refused while its history row exists');
grant update on public.guard_movement_reports to authenticated;   -- the simulated rollback GRANT (see B0)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('clear_admin', pg_temp.try(format('update public.guard_movement_reports set return_status_audit_id = null where id = %L', pg_temp.m(4))));
reset role;
revoke update on public.guard_movement_reports from authenticated;
select is((select v from t_res where k = 'clear_admin') ~ '^42501', true, 'B13 a real admin cannot clear or move a link either');
select is(pg_temp.link_of(4), pg_temp.aid(4, now() - interval '1 day'), 'B14 the link is unchanged after every refused attempt');

-- R1-B1: the link names THIS guard's flip, so a linked loan cannot be re-pointed at another guard or movement type (the admin-tier UPDATE policy
-- admits any column), while cancelling a returned loan (a documented flow) still works. Loan 4 is linked here.
grant update on public.guard_movement_reports to authenticated;   -- the simulated rollback GRANT (see B0)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('regd_guard', pg_temp.try(format('update public.guard_movement_reports set guard_id = %L where id = %L', pg_temp.g(6), pg_temp.m(4))));
insert into t_res values ('regd_type', pg_temp.try(format('update public.guard_movement_reports set movement_type = %L where id = %L', 'back_to_duty', pg_temp.m(4))));
insert into t_res values ('regd_cancel', pg_temp.try(format('update public.guard_movement_reports set review_status = %L where id = %L', 'cancelled', pg_temp.m(4))));
reset role;
revoke update on public.guard_movement_reports from authenticated;
select is((select v from t_res where k = 'regd_guard'), '42501|guard_id and movement_type of a linked loan are write-once', 'B15 a real admin cannot PATCH guard_id on a linked loan');
select is((select v from t_res where k = 'regd_type'), '42501|guard_id and movement_type of a linked loan are write-once', 'B16 a real admin cannot PATCH movement_type on a linked loan');
select is(pg_temp.try(format('update public.guard_movement_reports set guard_id = %L where id = %L', pg_temp.g(6), pg_temp.m(4))),
          '42501|guard_id and movement_type of a linked loan are write-once', 'B17 a privileged role is bound by the same rule');
select is((select v from t_res where k = 'regd_cancel'), 'ok', 'B18 a real admin can still cancel a returned linked loan (review_status is free)');
select is((select guard_id = pg_temp.g(4) and movement_type = 'on_duty_borrowed' and review_status = 'cancelled' and return_status_audit_id = pg_temp.aid(4, now() - interval '1 day')
             from public.guard_movement_reports where id = pg_temp.m(4)), true, 'B19 the loan kept its guard, type and link; only review_status moved');

-- ============================================================================================================
-- C. cron_return_due_borrowed: links, run result
-- ============================================================================================================
-- C1 two restorable guards in one run + one stamp-only guard: each link names its own guard's flip, nothing leaks, the stamp-only one is NULL
select pg_temp.out_on_loan(10);
select pg_temp.out_on_loan(11);
select pg_temp.loan(10, 10);
select pg_temp.loan(11, 11);
select pg_temp.loan(12, 12);                                                           -- guard 12 on_duty: stamp only (not_moved notice)
select set_config('request.jwt.claims', '', true);                                        -- pg_cron carries no JWT subject (C6 covers one that does)
select is(public.cron_return_due_borrowed(), 5, 'C1 the cron stamped the five due loans (these three and the two open ones of section B)');
select ok(pg_temp.link_of(10) is not null and pg_temp.link_of(11) is not null and pg_temp.link_of(10) <> pg_temp.link_of(11), 'C1 two guards in one run: two different links');
select is((select count(*)::int from public.guard_movement_reports l join public.employees_status_audit a on a.id = l.return_status_audit_id
            where (l.id = pg_temp.m(10) and a.employee_id = pg_temp.g(10)) or (l.id = pg_temp.m(11) and a.employee_id = pg_temp.g(11))), 2,
  'C1 each link names the flip of its OWN guard (guard 1''s value never reaches guard 2)');
select is((select count(*)::int from public.employees_status_audit a join public.guard_movement_reports l on l.return_status_audit_id = a.id
            where l.id in (pg_temp.m(10), pg_temp.m(11)) and a.old_status = 'borrowed' and a.new_status = 'on_duty' and a.changed_by is null and a.changed_at = l.returned_at), 2,
  'C1 the nightly flip has no actor and the instant of the stamp (the guard content check passes through it)');
select is(pg_temp.link_of(12), null, 'C2 a stamp-only cron return leaves the link NULL');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(12)), 0, 'C2 ... and wrote no flip');
-- C3 the run result of that run
select is((select errors || '|' || returned || '|' || skipped || '|' || coalesce(first_sqlstate, '-') from public.cron_run_results where job_name = 'borrowed-auto-return'), '0|5|0|-',
  'C3 the run result is written on success (errors 0, returned 5, skipped 0, no SQLSTATE)');
select is((select run_started_at = transaction_timestamp() and run_finished_at >= run_started_at and updated_at is not null from public.cron_run_results where job_name = 'borrowed-auto-return'), true,
  'C3 run_started_at is the start of the run''s transaction, run_finished_at is not before it');

-- C4 a failing guard is isolated and the result carries the error
select pg_temp.out_on_loan(13);
select pg_temp.out_on_loan(14);
select pg_temp.loan(13, 13);
select pg_temp.loan(14, 14);
create function public.zz_pgtap_lf_abort() returns trigger language plpgsql as $f$
begin
  IF new.id = pg_temp.m(14) AND old.returned_at IS NULL AND new.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'pgtap lf abort' USING ERRCODE = '23514';
  END IF;
  RETURN new;
END $f$;
create trigger zz_pgtap_lf_abort before update of returned_at on public.guard_movement_reports for each row execute function public.zz_pgtap_lf_abort();
select is(public.cron_return_due_borrowed(), 1, 'C4 the call survives the failing guard and counts the loan actually stamped');
select is((pg_temp.link_of(13) is not null)::text || '|' || (pg_temp.link_of(14) is null)::text || '|' || (select status from public.employees where id = pg_temp.g(14)), 'true|true|borrowed',
  'C4 guard 13 linked; guard 14 rolled back (no link, no flip, still borrowed)');
select is((select errors || '|' || returned || '|' || first_sqlstate from public.cron_run_results where job_name = 'borrowed-auto-return'), '1|1|23514', 'C4 the run result carries errors 1, returned 1 and the SQLSTATE of the first error');
drop trigger zz_pgtap_lf_abort on public.guard_movement_reports;

-- C5 the run result is still written when EVERY admin_notifications insert raises (the shared-fate case)
create function public.zz_pgtap_lf_notice_abort() returns trigger language plpgsql as $f$
begin RAISE EXCEPTION 'pgtap lf notice abort' USING ERRCODE = '23514'; end $f$;
create trigger zz_pgtap_lf_notice_abort before insert on public.admin_notifications for each row execute function public.zz_pgtap_lf_notice_abort();
select pg_temp.loan(15, 15);                                                           -- guard 15 on_duty: stamp-only => a not_moved notice, which raises
select pg_temp.loan(16, 14);                                                           -- guard 14's own loan (borrowed at B, restorable) was rolled back above; its loan 14 is still due
select is(public.cron_return_due_borrowed() >= 0, true, 'C5 the cron does not raise when admin_notifications inserts raise (per-guard isolation + the notice sub-block)');
select is((select (errors >= 1)::text || '|' || first_sqlstate from public.cron_run_results where job_name = 'borrowed-auto-return'), 'true|23514',
  'C5 the run result is written although the notices cannot be (errors >= 1, first SQLSTATE 23514)');
select is((select count(*)::int from public.admin_notifications where type in ('deployment.loan_return_check', 'deployment.loan_return_errors') and payload->>'guard_id' = pg_temp.g(15)::text), 0,
  'C5 no notice could be written (the trigger raised), and none leaked');
drop trigger zz_pgtap_lf_notice_abort on public.admin_notifications;

-- C6 a cron run under a session that carries a JWT subject: the audit trigger records the subject as changed_by, the link must still be written
select pg_temp.out_on_loan(17);
select pg_temp.loan(17, 17);
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select ok(public.cron_return_due_borrowed() >= 1, 'C6 the cron ran under a session that carries a JWT subject');
select set_config('request.jwt.claims', '', true);
select is((select a.changed_by::text from public.employees_status_audit a where a.id = pg_temp.link_of(17)), 'f1f1f1f1-0000-4000-8000-0000000000a1',
  'C6 the audit trigger recorded the subject as changed_by ...');
select ok(pg_temp.link_of(17) is not null, 'C6 ... and the link was still written (the actor rule judges session roles only)');
select is((select errors::text from public.cron_run_results where job_name = 'borrowed-auto-return'), '0', 'C6 the run result of a clean run overwrites the earlier errors (one row per job)');

-- ============================================================================================================
-- D. the history fill and the difference set
-- ============================================================================================================
-- the fill statement of 20261125120000 section 6 (pinned equal to the migration's by the parity test), as a function returning (linked, amb_loans, amb_audits)
create function pg_temp.run_fill() returns text language plpgsql as $f$
declare v_linked int; v_amb_loans int; v_amb_audits int;
begin
  WITH cand AS (
    SELECT l.id AS loan_id, a.id AS audit_id
      FROM public.guard_movement_reports l
      JOIN public.employees_status_audit a
        ON a.employee_id = l.guard_id AND a.old_status = 'borrowed' AND a.new_status = 'on_duty'
       AND a.changed_at = l.returned_at AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)
     WHERE l.movement_type = 'on_duty_borrowed' AND l.review_status = 'borrowed'
       AND l.returned_at IS NOT NULL AND l.return_status_audit_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports x WHERE x.return_status_audit_id = a.id)
  ), per_loan AS (
    SELECT loan_id, count(*) AS n FROM cand GROUP BY loan_id
  ), per_audit AS (
    SELECT audit_id, count(*) AS n FROM cand GROUP BY audit_id
  ), pairs AS (
    SELECT c.loan_id, c.audit_id
      FROM cand c
      JOIN per_loan pl ON pl.loan_id = c.loan_id
      JOIN per_audit pa ON pa.audit_id = c.audit_id
     WHERE pl.n = 1 AND pa.n = 1
  ), upd AS (
    UPDATE public.guard_movement_reports l
       SET return_status_audit_id = p.audit_id
      FROM pairs p
     WHERE l.id = p.loan_id
    RETURNING l.id
  )
  SELECT (SELECT count(*) FROM upd),
         (SELECT count(*) FROM per_loan WHERE n > 1),
         (SELECT count(*) FROM per_audit WHERE n > 1)
    INTO v_linked, v_amb_loans, v_amb_audits;
  return v_linked || '|' || v_amb_loans || '|' || v_amb_audits;
end $f$;
-- fixtures (all returns BEFORE this transaction: legacy returns the writers never linked)
--   guard 20: one clean pair (loan 20, flip F20)            -> linked
--   guard 21: one loan, TWO identical flips at one instant   -> ambiguous LOAN, stays unlinked
--   guard 22: two loans returned at one instant, ONE flip    -> ambiguous AUDIT row, both stay unlinked
--   guard 23: one clean pair, but its flip is already named by loan 24 of the same guard (already linked) -> the flip is not reused, loan 23 stays unlinked
--   guard 25: a loan whose review_status is cancelled        -> never linked (not a loan return)
select pg_temp.flip(20, 'borrowed', 'on_duty', null, '2026-09-01 03:00+00');
select pg_temp.loan(20, 20, '2026-09-01 03:00+00', '2026-08-30');
select pg_temp.flip(21, 'borrowed', 'on_duty', null, '2026-09-02 03:00+00');
select pg_temp.flip(21, 'borrowed', 'on_duty', null, '2026-09-02 03:00+00');
select pg_temp.loan(21, 21, '2026-09-02 03:00+00', '2026-08-30');
select pg_temp.flip(22, 'borrowed', 'on_duty', null, '2026-09-03 03:00+00');
select pg_temp.loan(22, 22, '2026-09-03 03:00+00', '2026-08-30');
select pg_temp.loan(23, 22, '2026-09-03 03:00+00', '2026-08-31');
select pg_temp.flip(23, 'borrowed', 'on_duty', null, '2026-09-04 03:00+00');
select pg_temp.loan(24, 23, '2026-09-04 03:00+00', '2026-08-30');
select pg_temp.loan(25, 23, '2026-09-04 03:00+00', '2026-08-31');
update public.guard_movement_reports set return_status_audit_id = pg_temp.aid(23, '2026-09-04 03:00+00') where id = pg_temp.m(24);   -- loan 24 already names it (privileged path)
select pg_temp.flip(25, 'borrowed', 'on_duty', null, '2026-09-05 03:00+00');
select pg_temp.loan(26, 25, '2026-09-05 03:00+00', '2026-08-30');
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.m(26);
select pg_temp.run_fill();
select ok(pg_temp.link_of(20) is not null and pg_temp.link_of(20) = pg_temp.aid(20, '2026-09-01 03:00+00'), 'D1 the clean pair is linked');
select is(pg_temp.link_of(21), null, 'D2 an ambiguous LOAN (two candidate flips) stays unlinked');
select is((pg_temp.link_of(22) is null)::text || '|' || (pg_temp.link_of(23) is null)::text, 'true|true', 'D3 an ambiguous AUDIT row (two candidate loans) leaves both loans unlinked');
select is((pg_temp.link_of(25) is null)::text || '|' || (pg_temp.link_of(24) is not null)::text, 'true|true', 'D4 an already-linked flip is not reused (loan 25 stays unlinked, loan 24 keeps it)');
select is(pg_temp.link_of(26), null, 'D5 a cancelled loan is never linked');
select is(pg_temp.run_fill(), '0|1|1', 'D6 a rerun links nothing new (and still reports the ambiguous loan and the ambiguous flip it leaves)');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.m(20), pg_temp.m(21), pg_temp.m(22), pg_temp.m(23), pg_temp.m(24), pg_temp.m(25), pg_temp.m(26)) and return_status_audit_id is not null), 2,
  'D6 exactly the two unambiguous links exist after two runs');

-- the classification difference set + the single-key recompute, for an ambiguous pair older than 120 days (the nightly compute never revisits it)
select pg_temp.flip(30, 'borrowed', 'on_duty', null, '2026-01-15 03:00+00');
select pg_temp.flip(30, 'borrowed', 'on_duty', null, '2026-01-15 03:00+00');
select pg_temp.loan(40, 30, '2026-01-15 03:00+00', '2026-01-10');
-- what the OLD rules stored for that day: both flips filed => status_change_unfiled total 0 (a stored figure the nightly job would never refresh)
insert into public.deployment_stat_daily (day, metric_key, dim, value, source) values ('2026-01-15', 'status_change_unfiled', 'total', 0, 'app'), ('2026-01-15', 'zz_marker', 'total', 7, 'app');
select is((select array_agg(x.d order by x.d)::text from (
             select (a.changed_at at time zone 'Asia/Manila')::date as d
               from public.employees_status_audit a
              where a.old_status = 'borrowed' and a.new_status = 'on_duty' and a.employee_id = pg_temp.g(30)
                and (exists (select 1 from public.guard_movement_reports l where l.guard_id = a.employee_id and l.movement_type = 'on_duty_borrowed' and l.returned_at = a.changed_at
                                and (a.changed_by is null or a.changed_by = l.returned_by))
                     is distinct from exists (select 1 from public.guard_movement_reports l where l.return_status_audit_id = a.id))) x),
          '{2026-01-15,2026-01-15}', 'D7 the difference set contains the ambiguous pair (old inference: filed; link: not)');
select is(public._recompute_status_change_unfiled('2026-01-15') >= 1, true, 'D8 the single-key recompute runs for that old day');
select is((select value::int from public.deployment_stat_daily where day = '2026-01-15' and metric_key = 'status_change_unfiled' and dim = 'total' and source = 'app'), 2,
  'D8 status_change_unfiled for the old day is now 2 (both flips unfiled under the link rule)');
select is((select value::int from public.deployment_stat_daily where day = '2026-01-15' and metric_key = 'zz_marker' and source = 'app'), 7, 'D8 no other key of that day was touched (compute was not called)');

-- ============================================================================================================
-- E. statistics
-- ============================================================================================================
-- E1 a linked flip is filed; an unrelated flip of the same actor at the same instant is NOT (it used to be hidden)
select pg_temp.flip(31, 'borrowed', 'on_duty', 'f1f1f1f1-0000-4000-8000-0000000000a1', '2026-10-02 03:00+00');
select pg_temp.loan(41, 31, '2026-10-02 03:00+00', '2026-09-30');
update public.guard_movement_reports set returned_by = 'f1f1f1f1-0000-4000-8000-0000000000a1', return_status_audit_id = pg_temp.aid(31, '2026-10-02 03:00+00') where id = pg_temp.m(41);
select pg_temp.flip(32, 'borrowed', 'on_duty', 'f1f1f1f1-0000-4000-8000-0000000000a1', '2026-10-02 03:00+00');            -- a manual flip ...
select pg_temp.loan(42, 32, '2026-10-02 03:00+00', '2026-09-30');                                                          -- ... and a stamp-only return of the same guard, same actor, same instant
update public.guard_movement_reports set returned_by = 'f1f1f1f1-0000-4000-8000-0000000000a1' where id = pg_temp.m(42);
select is(pg_temp.uf('2026-10-02'), 'on_duty=1 total=1', 'E1 the linked flip is filed; the unrelated same-actor same-instant flip is counted');

-- E2 loans by borrowing detachment on one day: started 3 (B, C, none), returned 1 (B, started earlier)
select pg_temp.loan(50, 33, null, '2026-10-03');
select pg_temp.loan(51, 34, null, '2026-10-03', 'f1f1f1f1-0000-4000-8000-0000000000b3');
select pg_temp.loan(52, 35, null, '2026-10-03');
update public.guard_movement_reports set borrowed_to_detachment_id = null where id = pg_temp.m(52);
select pg_temp.loan(53, 36, '2026-10-03 03:00+00', '2026-09-25');
select pg_temp.uf('2026-10-03');
select is((select max(value) filter (where dim = 'total' and metric_key = 'loans_started')::int || '|' || max(value) filter (where dim = 'total' and metric_key = 'loans_returned')::int
             from public.deployment_stat_daily where day = '2026-10-03' and source = 'app'), '3|1', 'E2 the total rows are unchanged: 3 started, 1 returned');
select is(pg_temp.det('2026-10-03', 'det:f1f1f1f1-0000-4000-8000-0000000000b2'), '1|1', 'E2 host B: 1 started, 1 returned');
select is(pg_temp.det('2026-10-03', 'det:f1f1f1f1-0000-4000-8000-0000000000b3'), '1|-', 'E2 host C: 1 started and NO zero row for returned');
select is(pg_temp.det('2026-10-03', 'det:none'), '1|-', 'E2 a loan with no destination lands in det:none');
select is((select sum(value)::int from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key = 'loans_started' and dim like 'det:%'), 3,
  'E2 the detachment rows of loans_started add up to the total');
select is((select sum(value)::int from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key = 'loans_returned' and dim like 'det:%'), 1,
  'E2 the detachment rows of loans_returned add up to the total');
select is((select count(*)::int from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key in ('loans_started', 'loans_returned') and value = 0 and dim <> 'total'), 0,
  'E2 no zero row per detachment');

-- E3 the backfill writes the dims
create temp table t_before as select metric_key, dim, value, estimated from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key in ('loans_started', 'loans_returned');
delete from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key in ('loans_started', 'loans_returned');
select is(public._backfill_loan_figures('2026-10-03', '2026-10-03'), 1, 'E3 the backfill wrote the day');
select is((select count(*)::int from ((select * from t_before except select metric_key, dim, value, estimated from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key in ('loans_started', 'loans_returned'))
                                      union all (select metric_key, dim, value, estimated from public.deployment_stat_daily where day = '2026-10-03' and source = 'app' and metric_key in ('loans_started', 'loans_returned') except select * from t_before)) x), 0,
  'E3 the backfill rewrote exactly the rows compute wrote (total + det:*)');

-- E4 PHT midnight: 15:59:59Z = 23:59:59 Manila (the 4th), 16:00:00Z = 00:00:00 Manila (the 5th)
select pg_temp.loan(60, 37, '2026-10-04 15:59:59+00', '2026-09-25');
select pg_temp.loan(61, 38, '2026-10-04 16:00:00+00', '2026-09-25');
select is((select count(*)::int || '|' || sum(value)::int from public._deployment_stat_loan_day_counts('2026-10-04') where metric_key = 'loans_returned' and dim = 'det:f1f1f1f1-0000-4000-8000-0000000000b2'), '1|1', 'E4 returned 23:59:59 Manila counts on the 4th');
select is((select count(*)::int || '|' || sum(value)::int from public._deployment_stat_loan_day_counts('2026-10-05') where metric_key = 'loans_returned' and dim = 'det:f1f1f1f1-0000-4000-8000-0000000000b2'), '1|1', 'E4 returned 00:00:00 Manila counts on the 5th');
-- E5 the zero floor: a quiet day after it carries the two zero totals and no detachment row; before it a quiet day carries nothing
select is((select string_agg(metric_key || ':' || dim || ':' || value::int, ',' order by metric_key) from public._deployment_stat_loan_day_counts('2026-12-30')), 'loans_returned:total:0,loans_started:total:0', 'E5 a quiet day after the floor: two zero totals, no detachment rows');
select is((select count(*)::int from public._deployment_stat_loan_day_counts('2001-01-01')), 0, 'E5 a quiet day before the floor: no rows');

-- ============================================================================================================
-- F. grants
-- ============================================================================================================
select is((select string_agg(fn || ':' || (has_function_privilege('service_role', fn::regprocedure, 'EXECUTE'))::text || (has_function_privilege('authenticated', fn::regprocedure, 'EXECUTE'))::text
                              || (has_function_privilege('anon', fn::regprocedure, 'EXECUTE'))::text, ' ' order by fn)
             from unnest(array['public._deployment_stat_loan_day_counts(date)', 'public._backfill_loan_figures(date,date)', 'public._recompute_status_change_unfiled(date)',
                               'public.compute_deployment_stats(date)', 'public.cron_return_due_borrowed()', 'public.guard_movement_reports_guard_return_audit_link()']) fn),
  'public._backfill_loan_figures(date,date):truefalsefalse public._deployment_stat_loan_day_counts(date):truefalsefalse public._recompute_status_change_unfiled(date):truefalsefalse public.compute_deployment_stats(date):truefalsefalse public.cron_return_due_borrowed():truefalsefalse public.guard_movement_reports_guard_return_audit_link():truefalsefalse',
  'F1 service_role only on the helpers, compute, the cron and the guard');
select is(has_function_privilege('authenticated', 'public.gm_return_borrowed(uuid,boolean,text)', 'EXECUTE')::text || has_function_privilege('anon', 'public.gm_return_borrowed(uuid,boolean,text)', 'EXECUTE')::text, 'truefalse',
  'F2 gm_return_borrowed: authenticated yes, anon no');
select is((select relrowsecurity from pg_class where oid = 'public.cron_run_results'::regclass)::text || '|' || (select count(*) from pg_policy where polrelid = 'public.cron_run_results'::regclass)::text, 'true|0', 'F3 cron_run_results: RLS on, no policy');
select is(has_table_privilege('authenticated', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')::text
          || has_table_privilege('anon', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')::text
          || has_table_privilege('service_role', 'public.cron_run_results', 'SELECT')::text
          || has_table_privilege('service_role', 'public.cron_run_results', 'INSERT')::text
          || has_table_privilege('service_role', 'public.cron_run_results', 'UPDATE')::text, 'falsefalsetruetruetrue',
  'F3 cron_run_results: no session privilege, service_role holds SELECT, INSERT and UPDATE (each checked on its own: a comma list is any-of)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('crr_read', pg_temp.try($$ select * from public.cron_run_results $$));
insert into t_res values ('crr_write', pg_temp.try($$ update public.cron_run_results set errors = 0 $$));
reset role;
select is((select left(v, 5) from t_res where k = 'crr_read'), '42501', 'F4 a real admin cannot read cron_run_results (no grant)');
select is((select left(v, 5) from t_res where k = 'crr_write'), '42501', 'F4 a real admin cannot overwrite the run result (no grant)');
select is((select (not p.prosecdef)::text || '|' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'public.guard_movement_reports_guard_return_audit_link()'::regprocedure),
          'true|search_path=public, pg_temp', 'F5 the link guard is SECURITY INVOKER with the pinned search_path');
select is((select count(*)::int from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_guard_movement_reports_guard_return_audit_link' and not t.tgisinternal), 1, 'F5 the guard trigger is installed');

-- ============================================================================================================
-- G. gm_file_movement: an Assignment Order for a guard still `borrowed` with ANOTHER open loan (the several_loans notice's Review placement)
-- ============================================================================================================
select pg_temp.out_on_loan(39);
select pg_temp.loan(70, 39, null, '2026-10-10');
select pg_temp.loan(71, 39, null, '2026-10-11');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('ao', pg_temp.try(format($q$ select public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', %L, 'movement_type', 'assignment_order',
                                                             'detachment_id', %L, 'effective_date', %L), 'expected_status', 'borrowed')) $q$,
                                                  pg_temp.g(39), 'f1f1f1f1-0000-4000-8000-0000000000b3', pg_temp.today())));
reset role;
select is((select v from t_res where k = 'ao'), 'ok', 'G1 filing an Assignment Order for a guard that is still borrowed with two open loans is ACCEPTED');
select is((select status || '|' || detachment_id::text from public.employees where id = pg_temp.g(39)), 'on_duty|f1f1f1f1-0000-4000-8000-0000000000b3', 'G1 the guard is now on duty at the chosen detachment');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(39) and movement_type = 'assignment_order' and review_status = 'deployed'), 1, 'G1 one deployed assignment_order row exists');

select * from finish();
rollback;
